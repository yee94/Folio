import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import {
  CryptoError,
  assertUint8Array,
  encodeFrames,
  parseHex32,
  toBufferView,
  toOwnedUint8Array,
  validateContentType,
  validateEpoch,
  validateScope,
  wipe,
} from './util'

export const AEAD_VERSION = 1
export const AEAD_SALT_LENGTH = 16
export const AEAD_IV_LENGTH = 12
export const AEAD_TAG_LENGTH = 16
export const AEAD_HEADER_LENGTH = 1 + 4 + AEAD_SALT_LENGTH + AEAD_IV_LENGTH // 33 bytes
export const AEAD_OVERHEAD = AEAD_HEADER_LENGTH + AEAD_TAG_LENGTH // 49 bytes
export const DEFAULT_KEY_EPOCH = 1
export const DEFAULT_CONTENT_TYPE = 'block'

export type SealOptions = {
  epoch?: number
  contentType?: string
}

export type OpenOptions = {
  epoch?: number
  contentType?: string
}

export type WireHeader = {
  version: number
  epoch: number
}

/**
 * Generates a 32-byte random symmetric space key encoded as 64 lowercase hex characters.
 */
export function generateKey(): string {
  return randomBytes(32).toString('hex')
}

function buildKeyInfo(version: number, epoch: number, scope: string, contentType: string): Uint8Array {
  return encodeFrames(['folio:aead-key', String(version), String(epoch), scope, contentType])
}

function buildAad(header: Uint8Array, scope: string, contentType: string): Uint8Array {
  return encodeFrames(['folio:aead-aad', header, scope, contentType])
}

/**
 * Inspects the unauthenticated version and epoch header of a sealed wire block.
 * Callers MUST still authenticate the wire via open() before trusting the payload or epoch.
 */
export function inspectWireHeader(wire: Uint8Array): WireHeader {
  assertUint8Array(wire, 'invalid_ciphertext')
  if (wire.byteLength < AEAD_OVERHEAD) {
    throw new CryptoError('invalid_ciphertext', 'Ciphertext shorter than minimum AEAD overhead')
  }
  const version = wire[0]!
  if (version !== AEAD_VERSION) {
    throw new CryptoError('unsupported_cipher_version', `Unsupported cipher version: ${version}`)
  }
  const view = new DataView(wire.buffer, wire.byteOffset, AEAD_HEADER_LENGTH)
  const epoch = view.getUint32(1, false)
  if (epoch < 1) {
    throw new CryptoError('invalid_ciphertext', 'Invalid key epoch in wire header')
  }
  return { version, epoch }
}

/**
 * Authenticates and encrypts plaintext bound to (version, scope, epoch, contentType).
 * Uses HKDF-SHA256 per-message subkey derivation + AES-256-GCM.
 *
 * Wire format (49 bytes overhead):
 *   [version: 1B = 0x01][epoch: 4B uint32be][salt: 16B][iv: 12B][ciphertext: N][authTag: 16B]
 *
 * Scope and contentType are never written in plaintext; both are bound in HKDF info and GCM AAD.
 */
export function seal(
  key: string,
  scope: string,
  plain: Uint8Array,
  options?: SealOptions,
): Uint8Array {
  validateScope(scope)
  assertUint8Array(plain, 'invalid_plaintext')
  const epoch = validateEpoch(options?.epoch ?? DEFAULT_KEY_EPOCH)
  const contentType = validateContentType(options?.contentType ?? DEFAULT_CONTENT_TYPE)
  const masterKey = parseHex32(key, 'invalid_key')

  const salt = randomBytes(AEAD_SALT_LENGTH)
  const iv = randomBytes(AEAD_IV_LENGTH)
  const header = new Uint8Array(AEAD_HEADER_LENGTH)
  header[0] = AEAD_VERSION
  new DataView(header.buffer).setUint32(1, epoch, false)
  header.set(salt, 5)
  header.set(iv, 5 + AEAD_SALT_LENGTH)

  const info = buildKeyInfo(AEAD_VERSION, epoch, scope, contentType)
  const aad = buildAad(header, scope, contentType)
  let derivedKey: Uint8Array | null = null

  try {
    const rawDerived = hkdfSync('sha256', toBufferView(masterKey), salt, toBufferView(info), 32)
    derivedKey = new Uint8Array(rawDerived)

    const cipher = createCipheriv('aes-256-gcm', toBufferView(derivedKey), iv, {
      authTagLength: AEAD_TAG_LENGTH,
    })
    cipher.setAAD(toBufferView(aad))
    const part1 = cipher.update(toBufferView(plain))
    const part2 = cipher.final()
    const tag = cipher.getAuthTag()

    const out = new Uint8Array(AEAD_HEADER_LENGTH + part1.byteLength + part2.byteLength + AEAD_TAG_LENGTH)
    out.set(header, 0)
    out.set(part1, AEAD_HEADER_LENGTH)
    out.set(part2, AEAD_HEADER_LENGTH + part1.byteLength)
    out.set(tag, AEAD_HEADER_LENGTH + part1.byteLength + part2.byteLength)
    return out
  } finally {
    wipe(masterKey)
    if (derivedKey) wipe(derivedKey)
  }
}

/**
 * Verifies authentication and decrypts a wire block produced by seal().
 * Fails closed on wrong key, wrong scope, wrong epoch, wrong contentType, or any bit modification.
 */
export function open(
  key: string,
  scope: string,
  wire: Uint8Array,
  options?: OpenOptions,
): Uint8Array {
  validateScope(scope)
  const expectedEpoch = validateEpoch(options?.epoch ?? DEFAULT_KEY_EPOCH)
  const contentType = validateContentType(options?.contentType ?? DEFAULT_CONTENT_TYPE)
  const masterKey = parseHex32(key, 'invalid_key')

  let derivedKey: Uint8Array | null = null
  try {
    const { version, epoch } = inspectWireHeader(wire)
    if (epoch !== expectedEpoch) {
      throw new CryptoError('epoch_mismatch', 'Wire key epoch does not match expected epoch')
    }

    const header = wire.subarray(0, AEAD_HEADER_LENGTH)
    const salt = wire.subarray(5, 5 + AEAD_SALT_LENGTH)
    const iv = wire.subarray(5 + AEAD_SALT_LENGTH, AEAD_HEADER_LENGTH)
    const ciphertext = wire.subarray(AEAD_HEADER_LENGTH, wire.byteLength - AEAD_TAG_LENGTH)
    const authTag = wire.subarray(wire.byteLength - AEAD_TAG_LENGTH)

    const info = buildKeyInfo(version, epoch, scope, contentType)
    const aad = buildAad(header, scope, contentType)

    const rawDerived = hkdfSync(
      'sha256',
      toBufferView(masterKey),
      toBufferView(salt),
      toBufferView(info),
      32,
    )
    derivedKey = new Uint8Array(rawDerived)

    const decipher = createDecipheriv('aes-256-gcm', toBufferView(derivedKey), toBufferView(iv), {
      authTagLength: AEAD_TAG_LENGTH,
    })
    decipher.setAAD(toBufferView(aad))
    decipher.setAuthTag(toBufferView(authTag))

    try {
      const part1 = decipher.update(toBufferView(ciphertext))
      const part2 = decipher.final()
      if (part2.byteLength === 0) {
        return toOwnedUint8Array(part1)
      }
      const out = new Uint8Array(part1.byteLength + part2.byteLength)
      out.set(part1, 0)
      out.set(part2, part1.byteLength)
      return out
    } catch {
      throw new CryptoError('authentication_failed', 'AEAD authentication failed')
    }
  } finally {
    wipe(masterKey)
    if (derivedKey) wipe(derivedKey)
  }
}
