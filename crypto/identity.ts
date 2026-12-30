import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto'
import {
  CryptoError,
  assertUint8Array,
  parseHex32,
  toBufferView,
  toHex,
  toOwnedUint8Array,
  wipe,
} from './util'

// RFC 8410 DER prefixes for raw 32-byte Ed25519 and X25519 keys.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

export const ED25519_SIGNATURE_LENGTH = 64

export type Identity = {
  publicKey: string
  privateKey: string
}

export type KeyExchangePair = {
  publicKey: string
  privateKey: string
}

function importEd25519PrivateKey(privateKeyHex: string) {
  const raw = parseHex32(privateKeyHex, 'invalid_private_key')
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, toBufferView(raw)])
  try {
    return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  } catch {
    throw new CryptoError('invalid_private_key', 'Invalid Ed25519 private key')
  } finally {
    wipe(raw)
    der.fill(0)
  }
}

function importEd25519PublicKey(publicKeyHex: string) {
  const raw = parseHex32(publicKeyHex, 'invalid_public_key')
  const der = Buffer.concat([ED25519_SPKI_PREFIX, toBufferView(raw)])
  try {
    return createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    throw new CryptoError('invalid_public_key', 'Invalid Ed25519 public key')
  } finally {
    wipe(raw)
  }
}

export function importX25519PrivateKey(privateKeyHex: string) {
  const raw = parseHex32(privateKeyHex, 'invalid_x25519_private_key')
  const der = Buffer.concat([X25519_PKCS8_PREFIX, toBufferView(raw)])
  try {
    return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  } catch {
    throw new CryptoError('invalid_x25519_private_key', 'Invalid X25519 private key')
  } finally {
    wipe(raw)
    der.fill(0)
  }
}

export function importX25519PublicKey(publicKeyHex: string) {
  const raw = parseHex32(publicKeyHex, 'invalid_x25519_public_key')
  const der = Buffer.concat([X25519_SPKI_PREFIX, toBufferView(raw)])
  try {
    return createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    throw new CryptoError('invalid_x25519_public_key', 'Invalid X25519 public key')
  } finally {
    wipe(raw)
  }
}

/**
 * Generates an Ed25519 writer/device identity keypair.
 * Both publicKey and privateKey are 32-byte raw keys encoded as 64 lowercase hex characters.
 */
export function generateIdentity(): Identity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' })
  try {
    if (
      spki.byteLength !== ED25519_SPKI_PREFIX.byteLength + 32 ||
      !spki.subarray(0, ED25519_SPKI_PREFIX.byteLength).equals(ED25519_SPKI_PREFIX)
    ) {
      throw new CryptoError('keygen_failed', 'Unexpected Ed25519 SPKI encoding')
    }
    if (
      pkcs8.byteLength !== ED25519_PKCS8_PREFIX.byteLength + 32 ||
      !pkcs8.subarray(0, ED25519_PKCS8_PREFIX.byteLength).equals(ED25519_PKCS8_PREFIX)
    ) {
      throw new CryptoError('keygen_failed', 'Unexpected Ed25519 PKCS8 encoding')
    }
    return {
      publicKey: toHex(spki.subarray(ED25519_SPKI_PREFIX.byteLength)),
      privateKey: toHex(pkcs8.subarray(ED25519_PKCS8_PREFIX.byteLength)),
    }
  } finally {
    pkcs8.fill(0)
  }
}

/**
 * Derives the lowercase 64-char hex Ed25519 public key from a 64-char hex private key.
 */
export function derivePublicKey(privateKey: string): string {
  const privObj = importEd25519PrivateKey(privateKey)
  const spki = createPublicKey(privObj).export({ format: 'der', type: 'spki' })
  return toHex(spki.subarray(ED25519_SPKI_PREFIX.byteLength))
}

/**
 * Produces a 64-byte RFC 8032 Ed25519 signature over data.
 */
export function sign(privateKey: string, data: Uint8Array): Uint8Array {
  assertUint8Array(data, 'invalid_data')
  const privObj = importEd25519PrivateKey(privateKey)
  const sig = cryptoSign(null, toBufferView(data), privObj)
  if (sig.byteLength !== ED25519_SIGNATURE_LENGTH) {
    throw new CryptoError('invalid_signature_size', 'Unexpected Ed25519 signature length')
  }
  return toOwnedUint8Array(sig)
}

/**
 * Verifies a 64-byte RFC 8032 Ed25519 signature over data.
 * Fails closed (returns false) on malformed keys, invalid signature length, or bad signature.
 */
export function verify(publicKey: string, data: Uint8Array, signature: Uint8Array): boolean {
  if (!(data instanceof Uint8Array) || !(signature instanceof Uint8Array)) {
    return false
  }
  if (signature.byteLength !== ED25519_SIGNATURE_LENGTH) {
    return false
  }
  try {
    const pubObj = importEd25519PublicKey(publicKey)
    return cryptoVerify(null, toBufferView(data), pubObj, toBufferView(signature))
  } catch {
    return false
  }
}

/**
 * Generates an X25519 key-agreement pair for scoped space key distribution.
 * Both publicKey and privateKey are 32-byte raw keys encoded as 64 lowercase hex characters.
 */
export function generateKeyExchangePair(): KeyExchangePair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' })
  try {
    if (
      spki.byteLength !== X25519_SPKI_PREFIX.byteLength + 32 ||
      !spki.subarray(0, X25519_SPKI_PREFIX.byteLength).equals(X25519_SPKI_PREFIX)
    ) {
      throw new CryptoError('keygen_failed', 'Unexpected X25519 SPKI encoding')
    }
    if (
      pkcs8.byteLength !== X25519_PKCS8_PREFIX.byteLength + 32 ||
      !pkcs8.subarray(0, X25519_PKCS8_PREFIX.byteLength).equals(X25519_PKCS8_PREFIX)
    ) {
      throw new CryptoError('keygen_failed', 'Unexpected X25519 PKCS8 encoding')
    }
    return {
      publicKey: toHex(spki.subarray(X25519_SPKI_PREFIX.byteLength)),
      privateKey: toHex(pkcs8.subarray(X25519_PKCS8_PREFIX.byteLength)),
    }
  } finally {
    pkcs8.fill(0)
  }
}

/**
 * Derives the lowercase 64-char hex X25519 public key from a 64-char hex private key.
 */
export function deriveKeyExchangePublicKey(privateKey: string): string {
  const privObj = importX25519PrivateKey(privateKey)
  const spki = createPublicKey(privObj).export({ format: 'der', type: 'spki' })
  return toHex(spki.subarray(X25519_SPKI_PREFIX.byteLength))
}
