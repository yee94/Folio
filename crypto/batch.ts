import {
  DEFAULT_CONTENT_TYPE,
  DEFAULT_KEY_EPOCH,
  inspectWireHeader,
  open,
  seal,
} from './aead'
import { derivePublicKey, ED25519_SIGNATURE_LENGTH, sign, verify, type Identity } from './identity'
import {
  isAuthorizedForBatch,
  verifySpacePolicy,
  type BatchKind,
  type SignedSpacePolicy,
} from './policy'
import {
  CryptoError,
  actorId,
  assertUint8Array,
  encodeFrames,
  normalizeHex32,
  parseHex32,
  toHex,
  toOwnedUint8Array,
  validateContentType,
  validateEpoch,
  validateScope,
} from './util'

export const BATCH_ENVELOPE_VERSION = 1
const BATCH_HEADER_LENGTH = 1 + 32 + ED25519_SIGNATURE_LENGTH // 97 bytes

export type KeyRing = ReadonlyMap<number, string> | Readonly<Record<number, string>>

export type SealSignedBatchParams = {
  key: string
  scope: string
  identity: Identity
  payload: Uint8Array
  epoch?: number
  contentType?: BatchKind | string
}

export type OpenSignedBatchParams = {
  wire: Uint8Array
  scope: string
  key?: string
  keys?: KeyRing
  epoch?: number
  minEpoch?: number
  contentType?: BatchKind | string
  trustedWriters?: readonly string[]
  policy?: SignedSpacePolicy
  expectedOwner?: string
  maxBatchSeq?: number
}

export type OpenedSignedBatch = {
  payload: Uint8Array
  writerPublicKey: string
  actorId: string
  epoch: number
  contentType: string
}

function batchSigningInput(
  scope: string,
  epoch: number,
  contentType: string,
  writerPublicKey: string,
  payload: Uint8Array,
): Uint8Array {
  return encodeFrames([
    'folio:batch:v1',
    scope,
    String(epoch),
    contentType,
    writerPublicKey,
    payload,
  ])
}

function lookupEpochKey(
  wireEpoch: number,
  singleKey?: string,
  keys?: KeyRing,
  explicitEpoch?: number,
): string | undefined {
  if (keys !== undefined) {
    if (keys instanceof Map) {
      return keys.get(wireEpoch)
    }
    const record = keys as Readonly<Record<number, string>>
    if (Object.prototype.hasOwnProperty.call(record, String(wireEpoch))) {
      return record[wireEpoch]
    }
    return undefined
  }
  if (singleKey !== undefined) {
    const allowedEpoch = explicitEpoch ?? DEFAULT_KEY_EPOCH
    return wireEpoch === allowedEpoch ? singleKey : undefined
  }
  return undefined
}

function toBatchKind(contentType: string): BatchKind {
  if (contentType === 'snapshot') return 'snapshot'
  if (contentType === 'blob') return 'blob'
  return 'journal'
}

/**
 * Signs an offline batch payload with the writer's Ed25519 key (binding scope, epoch, contentType, and writer)
 * and encrypts the signed envelope with AEAD so writer identity is never exposed on the wire.
 *
 * Inner envelope (encrypted inside AEAD):
 *   [version: 1B = 0x01][writerPublicKey: 32B][signature: 64B][payload: N bytes]
 */
export function sealSignedBatch(params: SealSignedBatchParams): Uint8Array {
  const scope = validateScope(params.scope)
  assertUint8Array(params.payload, 'invalid_payload')
  const epoch = validateEpoch(params.epoch ?? DEFAULT_KEY_EPOCH)
  const contentType = validateContentType(params.contentType ?? DEFAULT_CONTENT_TYPE)
  const writerPub = normalizeHex32(params.identity.publicKey, 'invalid_public_key')
  if (derivePublicKey(params.identity.privateKey) !== writerPub) {
    throw new CryptoError('identity_key_mismatch', 'Identity privateKey does not match publicKey')
  }

  const writerPubBytes = parseHex32(writerPub, 'invalid_public_key')
  const sig = sign(
    params.identity.privateKey,
    batchSigningInput(scope, epoch, contentType, writerPub, params.payload),
  )

  const inner = new Uint8Array(BATCH_HEADER_LENGTH + params.payload.byteLength)
  inner[0] = BATCH_ENVELOPE_VERSION
  inner.set(writerPubBytes, 1)
  inner.set(sig, 1 + 32)
  inner.set(params.payload, BATCH_HEADER_LENGTH)

  return seal(params.key, scope, inner, { epoch, contentType })
}

/**
 * Decrypts an offline encrypted batch, validates key epoch / scope / contentType, checks trusted writer
 * authorization (against policy and/or explicit trustedWriters allowlist), and verifies the Ed25519 signature
 * BEFORE returning the payload.
 */
export function openSignedBatch(params: OpenSignedBatchParams): OpenedSignedBatch {
  const scope = validateScope(params.scope)
  const contentType = validateContentType(params.contentType ?? DEFAULT_CONTENT_TYPE)

  if (params.policy === undefined && params.trustedWriters === undefined) {
    throw new CryptoError(
      'missing_trust_source',
      'openSignedBatch requires policy and/or trustedWriters',
    )
  }

  const header = inspectWireHeader(params.wire)
  if (params.epoch !== undefined) {
    validateEpoch(params.epoch)
    if (header.epoch !== params.epoch) {
      throw new CryptoError('epoch_mismatch', 'Wire key epoch does not match expected epoch')
    }
  }
  if (params.minEpoch !== undefined) {
    validateEpoch(params.minEpoch, 'invalid_min_epoch')
    if (header.epoch < params.minEpoch) {
      throw new CryptoError('stale_key_epoch', 'Wire key epoch is older than minEpoch')
    }
  }

  const resolvedKey = lookupEpochKey(header.epoch, params.key, params.keys, params.epoch)
  if (resolvedKey === undefined) {
    throw new CryptoError('missing_epoch_key', `No space key available for epoch ${header.epoch}`)
  }

  const inner = open(resolvedKey, scope, params.wire, { epoch: header.epoch, contentType })
  if (inner.byteLength < BATCH_HEADER_LENGTH) {
    throw new CryptoError('invalid_batch_envelope', 'Decrypted batch envelope is too short')
  }
  if (inner[0] !== BATCH_ENVELOPE_VERSION) {
    throw new CryptoError(
      'unsupported_batch_version',
      `Unsupported batch envelope version: ${inner[0]}`,
    )
  }

  const writerPublicKey = toHex(inner.subarray(1, 33))
  const signature = inner.subarray(33, 33 + ED25519_SIGNATURE_LENGTH)
  const payloadView = inner.subarray(BATCH_HEADER_LENGTH)

  if (params.policy !== undefined) {
    const policyCheck = verifySpacePolicy(params.policy, scope, params.expectedOwner)
    if (!policyCheck.ok) {
      throw new CryptoError(policyCheck.code, policyCheck.reason)
    }
    const authCheck = isAuthorizedForBatch(params.policy, writerPublicKey, {
      kind: toBatchKind(contentType),
      keyEpoch: header.epoch,
      maxBatchSeq: params.maxBatchSeq,
    })
    if (!authCheck.ok) {
      throw new CryptoError(authCheck.code, authCheck.reason)
    }
  }

  if (params.trustedWriters !== undefined) {
    const allow = new Set<string>()
    for (const w of params.trustedWriters) {
      allow.add(normalizeHex32(w, 'invalid_public_key'))
    }
    if (!allow.has(writerPublicKey)) {
      throw new CryptoError('untrusted_writer', 'Batch writer is not in trustedWriters')
    }
  }

  const signingInput = batchSigningInput(
    scope,
    header.epoch,
    contentType,
    writerPublicKey,
    payloadView,
  )
  if (!verify(writerPublicKey, signingInput, signature)) {
    throw new CryptoError('invalid_signature', 'Batch writer signature verification failed')
  }

  return {
    payload: toOwnedUint8Array(payloadView),
    writerPublicKey,
    actorId: actorId(writerPublicKey),
    epoch: header.epoch,
    contentType,
  }
}
