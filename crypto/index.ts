// Required CONTRACT + PM integration exports
export {
  generateKey,
  seal,
  open,
  inspectWireHeader,
  AEAD_VERSION,
  AEAD_HEADER_LENGTH,
  AEAD_OVERHEAD,
  DEFAULT_KEY_EPOCH,
  DEFAULT_CONTENT_TYPE,
  type SealOptions,
  type OpenOptions,
  type WireHeader,
} from './aead'

export {
  generateIdentity,
  sign,
  verify,
  derivePublicKey,
  generateKeyExchangePair,
  deriveKeyExchangePublicKey,
  ED25519_SIGNATURE_LENGTH,
  type Identity,
  type KeyExchangePair,
} from './identity'

// Separable helpers: offline signed encrypted batches, scoped policy approval/rotation, and key grants
export {
  sealSignedBatch,
  openSignedBatch,
  BATCH_ENVELOPE_VERSION,
  type KeyRing,
  type SealSignedBatchParams,
  type OpenSignedBatchParams,
  type OpenedSignedBatch,
} from './batch'

export {
  POLICY_VERSION,
  hashPolicy,
  createSpacePolicy,
  verifySpacePolicy,
  verifyPolicyTransition,
  verifyPolicyChain,
  approveMember,
  revokeMember,
  rotateSpaceKey,
  updateStorageMode,
  getMember,
  getRevokedMember,
  canRead,
  canWrite,
  canPublishSnapshot,
  trustedWriterKeys,
  trustedSnapshotPublisherKeys,
  isAuthorizedForBatch,
  type MemberRole,
  type StorageMode,
  type BatchKind,
  type StorageLimits,
  type SpaceMember,
  type RevokedMember,
  type SpacePolicyBody,
  type SignedSpacePolicy,
  type PolicyValidationResult,
  type CreateSpacePolicyParams,
} from './policy'

export {
  KEY_GRANT_VERSION,
  createKeyGrant,
  openKeyGrant,
  distributeSpaceKey,
  type KeyGrantBody,
  type SignedKeyGrant,
  type CreateKeyGrantParams,
  type OpenKeyGrantParams,
} from './grants'

export {
  CryptoError,
  actorId,
  sha256,
  sha256Hex,
  deriveSubkey,
  constantTimeEqual,
  canonicalJson,
  encodeFrames,
} from './util'
