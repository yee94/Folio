import { createCipheriv, createDecipheriv, diffieHellman, hkdfSync, randomBytes } from 'node:crypto'
import {
  deriveKeyExchangePublicKey,
  derivePublicKey,
  generateKeyExchangePair,
  importX25519PrivateKey,
  importX25519PublicKey,
  sign,
  verify,
  type Identity,
} from './identity'
import { verifySpacePolicy, type SignedSpacePolicy } from './policy'
import {
  CryptoError,
  canonicalJson,
  encodeFrames,
  normalizeHex32,
  parseHex32,
  parseHex64,
  parseHexExact,
  toBufferView,
  toHex,
  validateEpoch,
  validateScope,
  wipe,
} from './util'

export const KEY_GRANT_VERSION = 1
const GRANT_SALT_LENGTH = 16
const GRANT_IV_LENGTH = 12
const GRANT_TAG_LENGTH = 16
const GRANT_CIPHERTEXT_LENGTH = 32 + GRANT_TAG_LENGTH // 48 bytes
const ALLOWED_GRANT_KEYS = new Set<string>([
  'version',
  'scope',
  'policyEpoch',
  'keyEpoch',
  'owner',
  'recipientIdentity',
  'recipientEncryptionKey',
  'ephemeralPublicKey',
  'salt',
  'iv',
  'ciphertext',
  'signature',
])

export type KeyGrantBody = {
  version: 1
  scope: string
  policyEpoch: number
  keyEpoch: number
  owner: string
  recipientIdentity: string
  recipientEncryptionKey: string
  ephemeralPublicKey: string
  salt: string
  iv: string
  ciphertext: string
}

export type SignedKeyGrant = KeyGrantBody & {
  signature: string
}

function grantWrapContext(params: {
  scope: string
  policyEpoch: number
  keyEpoch: number
  owner: string
  recipientIdentity: string
  recipientEncryptionKey: string
  ephemeralPublicKey: string
}): Uint8Array {
  return encodeFrames([
    'folio:key-grant-wrap:v1',
    params.scope,
    String(params.policyEpoch),
    String(params.keyEpoch),
    params.owner,
    params.recipientIdentity,
    params.recipientEncryptionKey,
    params.ephemeralPublicKey,
  ])
}

function grantSigningInput(body: KeyGrantBody): Uint8Array {
  return encodeFrames(['folio:key-grant:v1', canonicalJson(body)])
}

function assertNonZeroSharedSecret(secret: Uint8Array): void {
  let acc = 0
  for (let i = 0; i < secret.byteLength; i++) {
    acc |= secret[i]!
  }
  if (acc === 0) {
    throw new CryptoError('invalid_key_exchange', 'Low-order X25519 shared secret rejected')
  }
}

export type CreateKeyGrantParams = {
  scope: string
  policyEpoch: number
  keyEpoch: number
  spaceKey: string
  recipientIdentity: string
  recipientEncryptionKey: string
}

/**
 * Wraps a space symmetric key for one authorized device using ephemeral X25519 + HKDF-SHA256 + AES-256-GCM,
 * and signs the grant with the space owner's Ed25519 identity.
 */
export function createKeyGrant(owner: Identity, params: CreateKeyGrantParams): SignedKeyGrant {
  const ownerPub = normalizeHex32(owner.publicKey, 'invalid_owner_public_key')
  if (derivePublicKey(owner.privateKey) !== ownerPub) {
    throw new CryptoError('owner_key_mismatch', 'Owner privateKey does not match publicKey')
  }
  const scope = validateScope(params.scope)
  const policyEpoch = validateEpoch(params.policyEpoch, 'invalid_policy_epoch')
  const keyEpoch = validateEpoch(params.keyEpoch, 'invalid_key_epoch')
  const recipientIdentity = normalizeHex32(params.recipientIdentity, 'invalid_recipient_identity')
  const recipientEncryptionKey = normalizeHex32(
    params.recipientEncryptionKey,
    'invalid_recipient_encryption_key',
  )
  const rawSpaceKey = parseHex32(params.spaceKey, 'invalid_key')
  const ephemeral = generateKeyExchangePair()
  const salt = randomBytes(GRANT_SALT_LENGTH)
  const iv = randomBytes(GRANT_IV_LENGTH)

  let sharedSecret: Buffer | null = null
  let wrapKey: Uint8Array | null = null

  try {
    const ephPrivObj = importX25519PrivateKey(ephemeral.privateKey)
    const recipientPubObj = importX25519PublicKey(recipientEncryptionKey)
    try {
      sharedSecret = diffieHellman({ privateKey: ephPrivObj, publicKey: recipientPubObj })
    } catch {
      throw new CryptoError('invalid_key_exchange', 'X25519 key agreement failed')
    }
    assertNonZeroSharedSecret(sharedSecret)

    const context = grantWrapContext({
      scope,
      policyEpoch,
      keyEpoch,
      owner: ownerPub,
      recipientIdentity,
      recipientEncryptionKey,
      ephemeralPublicKey: ephemeral.publicKey,
    })
    wrapKey = new Uint8Array(
      hkdfSync('sha256', sharedSecret, salt, toBufferView(context), 32),
    )

    const cipher = createCipheriv('aes-256-gcm', toBufferView(wrapKey), iv, {
      authTagLength: GRANT_TAG_LENGTH,
    })
    cipher.setAAD(toBufferView(context))
    const ct = Buffer.concat([cipher.update(toBufferView(rawSpaceKey)), cipher.final()])
    const tag = cipher.getAuthTag()
    const combined = Buffer.concat([ct, tag])

    const body: KeyGrantBody = {
      version: KEY_GRANT_VERSION,
      scope,
      policyEpoch,
      keyEpoch,
      owner: ownerPub,
      recipientIdentity,
      recipientEncryptionKey,
      ephemeralPublicKey: ephemeral.publicKey,
      salt: salt.toString('hex'),
      iv: iv.toString('hex'),
      ciphertext: combined.toString('hex'),
    }
    const sig = sign(owner.privateKey, grantSigningInput(body))
    return {
      ...body,
      signature: toHex(sig),
    }
  } finally {
    wipe(rawSpaceKey)
    if (sharedSecret) sharedSecret.fill(0)
    if (wrapKey) wipe(wrapKey)
  }
}

export type OpenKeyGrantParams = {
  expectedScope: string
  expectedOwner: string
  recipientIdentity: string
  recipientEncryptionPrivateKey: string
  minKeyEpoch?: number
  minPolicyEpoch?: number
}

/**
 * Verifies the owner's signature, scope/recipient/epoch bindings, and unwraps the 32-byte hex space key.
 */
export function openKeyGrant(grant: SignedKeyGrant, params: OpenKeyGrantParams): string {
  if (typeof grant !== 'object' || grant === null || Array.isArray(grant)) {
    throw new CryptoError('invalid_key_grant', 'Key grant must be an object')
  }
  for (const k of Object.keys(grant)) {
    if (!ALLOWED_GRANT_KEYS.has(k)) {
      throw new CryptoError('unexpected_grant_field', `Unexpected field in key grant: ${k}`)
    }
  }
  if (grant.version !== KEY_GRANT_VERSION) {
    throw new CryptoError('unsupported_key_grant_version', 'Unsupported key grant version')
  }
  const expectedScope = validateScope(params.expectedScope)
  if (grant.scope !== expectedScope) {
    throw new CryptoError('scope_mismatch', 'Key grant scope mismatch')
  }
  const expectedOwner = normalizeHex32(params.expectedOwner, 'invalid_owner_public_key')
  const grantOwner = normalizeHex32(grant.owner, 'invalid_key_grant')
  if (grantOwner !== expectedOwner) {
    throw new CryptoError('owner_mismatch', 'Key grant owner mismatch')
  }
  const expectedRecipient = normalizeHex32(params.recipientIdentity, 'invalid_recipient_identity')
  const grantRecipient = normalizeHex32(grant.recipientIdentity, 'invalid_key_grant')
  if (grantRecipient !== expectedRecipient) {
    throw new CryptoError('recipient_mismatch', 'Key grant is bound to a different recipient')
  }
  const derivedEncPub = deriveKeyExchangePublicKey(params.recipientEncryptionPrivateKey)
  const grantEncPub = normalizeHex32(grant.recipientEncryptionKey, 'invalid_key_grant')
  if (grantEncPub !== derivedEncPub) {
    throw new CryptoError('recipient_key_mismatch', 'Recipient encryption key does not match grant')
  }

  const policyEpoch = validateEpoch(grant.policyEpoch, 'invalid_policy_epoch')
  const keyEpoch = validateEpoch(grant.keyEpoch, 'invalid_key_epoch')
  if (params.minPolicyEpoch !== undefined) {
    validateEpoch(params.minPolicyEpoch, 'invalid_min_policy_epoch')
    if (policyEpoch < params.minPolicyEpoch) {
      throw new CryptoError('stale_policy_epoch', 'Key grant policyEpoch is older than minimum allowed')
    }
  }
  if (params.minKeyEpoch !== undefined) {
    validateEpoch(params.minKeyEpoch, 'invalid_min_key_epoch')
    if (keyEpoch < params.minKeyEpoch) {
      throw new CryptoError('stale_key_epoch', 'Key grant keyEpoch is older than minimum allowed')
    }
  }

  const ephPub = normalizeHex32(grant.ephemeralPublicKey, 'invalid_key_grant')
  const salt = parseHexExact(grant.salt, GRANT_SALT_LENGTH, 'invalid_key_grant')
  const iv = parseHexExact(grant.iv, GRANT_IV_LENGTH, 'invalid_key_grant')
  const combined = parseHexExact(grant.ciphertext, GRANT_CIPHERTEXT_LENGTH, 'invalid_key_grant')
  const sigBytes = parseHex64(grant.signature, 'invalid_signature')

  const body: KeyGrantBody = {
    version: KEY_GRANT_VERSION,
    scope: grant.scope,
    policyEpoch,
    keyEpoch,
    owner: grant.owner,
    recipientIdentity: grant.recipientIdentity,
    recipientEncryptionKey: grant.recipientEncryptionKey,
    ephemeralPublicKey: grant.ephemeralPublicKey,
    salt: grant.salt,
    iv: grant.iv,
    ciphertext: grant.ciphertext,
  }

  if (!verify(expectedOwner, grantSigningInput(body), sigBytes)) {
    throw new CryptoError('invalid_signature', 'Key grant owner signature verification failed')
  }

  let sharedSecret: Buffer | null = null
  let wrapKey: Uint8Array | null = null
  let rawSpaceKey: Uint8Array | null = null

  try {
    const recipientPrivObj = importX25519PrivateKey(params.recipientEncryptionPrivateKey)
    const ephPubObj = importX25519PublicKey(ephPub)
    try {
      sharedSecret = diffieHellman({ privateKey: recipientPrivObj, publicKey: ephPubObj })
    } catch {
      throw new CryptoError('invalid_key_exchange', 'X25519 key agreement failed')
    }
    assertNonZeroSharedSecret(sharedSecret)

    const context = grantWrapContext({
      scope: expectedScope,
      policyEpoch,
      keyEpoch,
      owner: expectedOwner,
      recipientIdentity: expectedRecipient,
      recipientEncryptionKey: derivedEncPub,
      ephemeralPublicKey: ephPub,
    })
    wrapKey = new Uint8Array(
      hkdfSync('sha256', sharedSecret, toBufferView(salt), toBufferView(context), 32),
    )

    const ct = combined.subarray(0, 32)
    const tag = combined.subarray(32)
    const decipher = createDecipheriv('aes-256-gcm', toBufferView(wrapKey), toBufferView(iv), {
      authTagLength: GRANT_TAG_LENGTH,
    })
    decipher.setAAD(toBufferView(context))
    decipher.setAuthTag(toBufferView(tag))

    try {
      const pt = Buffer.concat([decipher.update(toBufferView(ct)), decipher.final()])
      if (pt.byteLength !== 32) {
        throw new CryptoError('authentication_failed', 'Unexpected unwrapped space key length')
      }
      rawSpaceKey = new Uint8Array(pt)
      return toHex(rawSpaceKey)
    } catch (err) {
      if (err instanceof CryptoError) throw err
      throw new CryptoError('authentication_failed', 'Key grant decryption failed')
    }
  } finally {
    if (sharedSecret) sharedSecret.fill(0)
    if (wrapKey) wipe(wrapKey)
    if (rawSpaceKey) wipe(rawSpaceKey)
  }
}

/**
 * Distributes a space key (e.g. after key rotation or member revocation) ONLY to currently active
 * policy members that have an encryptionPublicKey configured. Revoked members never receive grants.
 */
export function distributeSpaceKey(
  owner: Identity,
  policy: SignedSpacePolicy,
  spaceKey: string,
): SignedKeyGrant[] {
  const ownerPub = normalizeHex32(owner.publicKey, 'invalid_owner_public_key')
  const check = verifySpacePolicy(policy, policy?.scope, ownerPub)
  if (!check.ok) {
    throw new CryptoError(check.code, check.reason)
  }

  const grants: SignedKeyGrant[] = []
  for (const member of policy.members) {
    if (!member.encryptionPublicKey) continue
    grants.push(
      createKeyGrant(owner, {
        scope: policy.scope,
        policyEpoch: policy.policyEpoch,
        keyEpoch: policy.keyEpoch,
        spaceKey,
        recipientIdentity: member.publicKey,
        recipientEncryptionKey: member.encryptionPublicKey,
      }),
    )
  }
  return grants
}
