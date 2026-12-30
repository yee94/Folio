import { createHash, hkdfSync, timingSafeEqual } from 'node:crypto'

const HEX_64_RE = /^[0-9a-fA-F]{64}$/
const HEX_128_RE = /^[0-9a-fA-F]{128}$/
const HEX_EVEN_RE = /^(?:[0-9a-fA-F]{2})+$/
const MAX_UINT32 = 0xffffffff
const MAX_CONTENT_TYPE_LENGTH = 256

export class CryptoError extends Error {
  readonly code: string

  constructor(code: string, message?: string) {
    super(message && message !== code ? `${code}: ${message}` : code)
    this.name = 'CryptoError'
    this.code = code
  }
}

export function assertUint8Array(value: unknown, code = 'invalid_bytes'): asserts value is Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new CryptoError(code, `Expected Uint8Array (${code})`)
  }
}

/** Zero-copy Buffer view over the exact byte slice of a Uint8Array. */
export function toBufferView(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** Returns a standalone Uint8Array with byteOffset === 0 and exact backing buffer size. */
export function toOwnedUint8Array(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.byteLength)
  out.set(bytes)
  return out
}

export function toHex(bytes: Uint8Array): string {
  return toBufferView(bytes).toString('hex')
}

export function parseHex32(hex: string, code = 'invalid_key'): Uint8Array {
  if (typeof hex !== 'string' || !HEX_64_RE.test(hex)) {
    throw new CryptoError(code, `Expected 32-byte hex string (${code})`)
  }
  const buf = Buffer.from(hex, 'hex')
  return toOwnedUint8Array(buf)
}

export function parseHex64(hex: string, code = 'invalid_signature'): Uint8Array {
  if (typeof hex !== 'string' || !HEX_128_RE.test(hex)) {
    throw new CryptoError(code, `Expected 64-byte hex string (${code})`)
  }
  const buf = Buffer.from(hex, 'hex')
  return toOwnedUint8Array(buf)
}

export function parseHexExact(hex: string, byteLength: number, code = 'invalid_hex'): Uint8Array {
  if (typeof hex !== 'string' || hex.length !== byteLength * 2 || !HEX_EVEN_RE.test(hex)) {
    throw new CryptoError(code, `Expected ${byteLength}-byte hex string (${code})`)
  }
  return toOwnedUint8Array(Buffer.from(hex, 'hex'))
}

export function parseHexVariable(hex: string, minBytes: number, code = 'invalid_hex'): Uint8Array {
  if (typeof hex !== 'string' || hex.length < minBytes * 2 || !HEX_EVEN_RE.test(hex)) {
    throw new CryptoError(code, `Expected hex string of at least ${minBytes} bytes (${code})`)
  }
  return toOwnedUint8Array(Buffer.from(hex, 'hex'))
}

export function normalizeHex32(hex: string, code = 'invalid_key'): string {
  if (typeof hex !== 'string' || !HEX_64_RE.test(hex)) {
    throw new CryptoError(code, `Expected 32-byte hex string (${code})`)
  }
  return hex.toLowerCase()
}

export function validateScope(scope: string): string {
  if (typeof scope !== 'string' || scope.length === 0) {
    throw new CryptoError('invalid_scope', 'Scope must be a non-empty string')
  }
  return scope
}

export function validateEpoch(epoch: number, code = 'invalid_epoch'): number {
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1 || epoch > MAX_UINT32) {
    throw new CryptoError(code, `Epoch must be an integer between 1 and ${MAX_UINT32}`)
  }
  return epoch
}

export function validateContentType(contentType: string): string {
  if (
    typeof contentType !== 'string' ||
    contentType.length === 0 ||
    contentType.length > MAX_CONTENT_TYPE_LENGTH
  ) {
    throw new CryptoError(
      'invalid_content_type',
      `Content type must be a non-empty string up to ${MAX_CONTENT_TYPE_LENGTH} characters`,
    )
  }
  return contentType
}

/**
 * Unambiguous length-prefixed framing for HKDF info, AEAD AAD, and signature inputs.
 * Each frame is encoded as [uint32be byteLength][bytes].
 */
export function encodeFrames(parts: readonly (string | Uint8Array)[]): Uint8Array {
  const encoded: Uint8Array[] = []
  let total = 0
  for (const part of parts) {
    const bytes = typeof part === 'string' ? Buffer.from(part, 'utf8') : part
    if (bytes.byteLength > MAX_UINT32) {
      throw new CryptoError('frame_too_large', 'Frame exceeds uint32 length limit')
    }
    encoded.push(bytes)
    total += 4 + bytes.byteLength
  }

  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  let offset = 0
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.byteLength, false)
    offset += 4
    out.set(bytes, offset)
    offset += bytes.byteLength
  }
  return out
}

export function sha256(data: string | Uint8Array): Uint8Array {
  const hash = createHash('sha256')
  if (typeof data === 'string') {
    hash.update(data, 'utf8')
  } else {
    assertUint8Array(data, 'invalid_data')
    hash.update(toBufferView(data))
  }
  return toOwnedUint8Array(hash.digest())
}

export function sha256Hex(data: string | Uint8Array): string {
  const hash = createHash('sha256')
  if (typeof data === 'string') {
    hash.update(data, 'utf8')
  } else {
    assertUint8Array(data, 'invalid_data')
    hash.update(toBufferView(data))
  }
  return hash.digest('hex')
}

/**
 * Canonical actor ID derived from an Ed25519 public key.
 * Matches sdk/wire.ts: sha256(publicKey) as lowercase hex.
 */
export function actorId(publicKey: string): string {
  return sha256Hex(normalizeHex32(publicKey, 'invalid_public_key'))
}

export function constantTimeEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const bufA = typeof a === 'string' ? Buffer.from(a, 'utf8') : toBufferView(a)
  const bufB = typeof b === 'string' ? Buffer.from(b, 'utf8') : toBufferView(b)
  if (bufA.byteLength !== bufB.byteLength) return false
  if (bufA.byteLength === 0) return true
  return timingSafeEqual(bufA, bufB)
}

/**
 * HKDF-SHA256 purpose-specific subkey derivation from a 32-byte hex master key.
 */
export function deriveSubkey(
  key: string,
  info: string | Uint8Array,
  length = 32,
  salt: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (!Number.isInteger(length) || length < 1 || length > 255 * 32) {
    throw new CryptoError('invalid_subkey_length', 'Subkey length must be between 1 and 8160 bytes')
  }
  assertUint8Array(salt, 'invalid_salt')
  const master = parseHex32(key, 'invalid_key')
  try {
    const infoBytes = typeof info === 'string' ? Buffer.from(info, 'utf8') : toBufferView(info)
    const derived = hkdfSync('sha256', toBufferView(master), toBufferView(salt), infoBytes, length)
    return toOwnedUint8Array(new Uint8Array(derived))
  } finally {
    master.fill(0)
  }
}

/**
 * Deterministic canonical JSON serialization with lexicographically sorted object keys.
 * Rejects non-finite numbers and non-JSON types.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) {
        throw new CryptoError('invalid_canonical_json', 'Non-finite number in canonical JSON')
      }
      return Object.is(value, -0) ? '0' : JSON.stringify(value)
    case 'string':
      return JSON.stringify(value)
    case 'object': {
      if (Array.isArray(value)) {
        const items: string[] = []
        for (let i = 0; i < value.length; i++) {
          if (value[i] === undefined) {
            throw new CryptoError('invalid_canonical_json', 'Undefined element in canonical JSON array')
          }
          items.push(canonicalJson(value[i]))
        }
        return `[${items.join(',')}]`
      }
      const record = value as Record<string, unknown>
      const keys = Object.keys(record).sort()
      const entries: string[] = []
      for (const k of keys) {
        const v = record[k]
        if (v === undefined) continue
        entries.push(`${JSON.stringify(k)}:${canonicalJson(v)}`)
      }
      return `{${entries.join(',')}}`
    }
    default:
      throw new CryptoError('invalid_canonical_json', `Unsupported type in canonical JSON: ${typeof value}`)
  }
}

export function wipe(bytes: Uint8Array): void {
  bytes.fill(0)
}
