import { generateKey } from './aead'
import { derivePublicKey, sign, verify, type Identity } from './identity'
import {
  CryptoError,
  canonicalJson,
  encodeFrames,
  normalizeHex32,
  parseHex64,
  sha256Hex,
  toHex,
  validateEpoch,
  validateScope,
} from './util'

export const POLICY_VERSION = 1

export type MemberRole = 'owner' | 'writer' | 'reader'
export type StorageMode = 'hosted' | 'journal' | 'peer'
export type BatchKind = 'journal' | 'snapshot' | 'blob'

export type StorageLimits = {
  maxBytes?: number
  maxBatchBytes?: number
  maxRetentionMs?: number
}

export type SpaceMember = {
  publicKey: string
  role: MemberRole
  canPublishSnapshot?: boolean
  encryptionPublicKey?: string
  label?: string
}

export type RevokedMember = {
  publicKey: string
  revokedAtPolicyEpoch: number
  revokedAtKeyEpoch: number
  maxSeq?: number
}

export type SpacePolicyBody = {
  version: 1
  scope: string
  owner: string
  policyEpoch: number
  keyEpoch: number
  storageMode: StorageMode
  limits?: StorageLimits
  members: SpaceMember[]
  revoked: RevokedMember[]
  prevPolicyHash: string | null
  issuedAt: number
}

export type SignedSpacePolicy = SpacePolicyBody & {
  signature: string
}

export type PolicyValidationResult =
  | { ok: true }
  | { ok: false; code: string; reason: string }

const VALID_ROLES = new Set<string>(['owner', 'writer', 'reader'])
const VALID_STORAGE_MODES = new Set<string>(['hosted', 'journal', 'peer'])
const ALLOWED_POLICY_KEYS = new Set<string>([
  'version',
  'scope',
  'owner',
  'policyEpoch',
  'keyEpoch',
  'storageMode',
  'limits',
  'members',
  'revoked',
  'prevPolicyHash',
  'issuedAt',
  'signature',
])
const ALLOWED_MEMBER_KEYS = new Set<string>([
  'publicKey',
  'role',
  'canPublishSnapshot',
  'encryptionPublicKey',
  'label',
])
const ALLOWED_REVOKED_KEYS = new Set<string>([
  'publicKey',
  'revokedAtPolicyEpoch',
  'revokedAtKeyEpoch',
  'maxSeq',
])
const LOWER_HEX_64_RE = /^[0-9a-f]{64}$/
const LOWER_HEX_128_RE = /^[0-9a-f]{128}$/

function policySigningInput(body: SpacePolicyBody): Uint8Array {
  return encodeFrames(['folio:policy:v1', canonicalJson(body)])
}

function stripSignature(policy: SignedSpacePolicy): SpacePolicyBody {
  const body: SpacePolicyBody = {
    version: policy.version,
    scope: policy.scope,
    owner: policy.owner,
    policyEpoch: policy.policyEpoch,
    keyEpoch: policy.keyEpoch,
    storageMode: policy.storageMode,
    members: policy.members,
    revoked: policy.revoked,
    prevPolicyHash: policy.prevPolicyHash,
    issuedAt: policy.issuedAt,
  }
  if (policy.limits !== undefined) {
    body.limits = policy.limits
  }
  return body
}

function sanitizeLimits(limits?: StorageLimits): StorageLimits | undefined {
  if (limits === undefined) return undefined
  if (typeof limits !== 'object' || limits === null || Array.isArray(limits)) {
    throw new CryptoError('invalid_limits', 'Storage limits must be an object')
  }
  const out: StorageLimits = {}
  const allowed = new Set(['maxBytes', 'maxBatchBytes', 'maxRetentionMs'])
  for (const key of Object.keys(limits)) {
    if (!allowed.has(key)) {
      throw new CryptoError('invalid_limits', `Unknown storage limit field: ${key}`)
    }
    const val = (limits as Record<string, unknown>)[key]
    if (val === undefined) continue
    if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
      throw new CryptoError('invalid_limits', `Limit ${key} must be a non-negative safe integer`)
    }
    ;(out as Record<string, number>)[key] = val
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeMember(member: SpaceMember): SpaceMember {
  const publicKey = normalizeHex32(member.publicKey, 'invalid_member_public_key')
  if (!VALID_ROLES.has(member.role)) {
    throw new CryptoError('invalid_role', `Invalid member role: ${String(member.role)}`)
  }
  const canPublishSnapshot =
    member.role === 'owner' ? true : member.canPublishSnapshot === true
  if (member.role === 'reader' && member.canPublishSnapshot === true) {
    throw new CryptoError('invalid_member_capabilities', 'Reader cannot publish snapshots')
  }
  const normalized: SpaceMember = {
    publicKey,
    role: member.role,
    canPublishSnapshot,
  }
  if (member.encryptionPublicKey !== undefined) {
    normalized.encryptionPublicKey = normalizeHex32(
      member.encryptionPublicKey,
      'invalid_encryption_public_key',
    )
  }
  if (member.label !== undefined) {
    if (typeof member.label !== 'string' || member.label.length > 128) {
      throw new CryptoError('invalid_member_label', 'Member label must be a string up to 128 chars')
    }
    normalized.label = member.label
  }
  return normalized
}

function sortMembers(members: SpaceMember[]): SpaceMember[] {
  return [...members].sort((a, b) => (a.publicKey < b.publicKey ? -1 : a.publicKey > b.publicKey ? 1 : 0))
}

function sortRevoked(revoked: RevokedMember[]): RevokedMember[] {
  return [...revoked].sort((a, b) => (a.publicKey < b.publicKey ? -1 : a.publicKey > b.publicKey ? 1 : 0))
}

function assertOwnerIdentity(owner: Identity): string {
  const pub = normalizeHex32(owner.publicKey, 'invalid_owner_public_key')
  const derived = derivePublicKey(owner.privateKey)
  if (derived !== pub) {
    throw new CryptoError('owner_key_mismatch', 'Owner privateKey does not match publicKey')
  }
  return pub
}

function signPolicyBody(ownerPrivateKey: string, body: SpacePolicyBody): SignedSpacePolicy {
  const sig = sign(ownerPrivateKey, policySigningInput(body))
  return {
    ...body,
    signature: toHex(sig),
  }
}

/**
 * Computes the deterministic SHA-256 hex digest of a signed policy for hash-chaining.
 */
export function hashPolicy(policy: SignedSpacePolicy): string {
  return sha256Hex(encodeFrames(['folio:policy-hash:v1', canonicalJson(policy)]))
}

export type CreateSpacePolicyParams = {
  scope: string
  storageMode: StorageMode
  limits?: StorageLimits
  members?: readonly SpaceMember[]
  ownerEncryptionPublicKey?: string
  ownerLabel?: string
  issuedAt?: number
}

/**
 * Creates and signs the initial epoch-1 scoped space policy.
 */
export function createSpacePolicy(
  owner: Identity,
  params: CreateSpacePolicyParams,
): SignedSpacePolicy {
  const ownerPub = assertOwnerIdentity(owner)
  const scope = validateScope(params.scope)
  if (!VALID_STORAGE_MODES.has(params.storageMode)) {
    throw new CryptoError('invalid_storage_mode', `Invalid storage mode: ${String(params.storageMode)}`)
  }
  const issuedAt = params.issuedAt ?? Date.now()
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) {
    throw new CryptoError('invalid_issued_at', 'issuedAt must be a non-negative safe integer')
  }
  const limits = sanitizeLimits(params.limits)

  const memberMap = new Map<string, SpaceMember>()
  const ownerMember: SpaceMember = normalizeMember({
    publicKey: ownerPub,
    role: 'owner',
    canPublishSnapshot: true,
    encryptionPublicKey: params.ownerEncryptionPublicKey,
    label: params.ownerLabel,
  })
  memberMap.set(ownerPub, ownerMember)

  for (const raw of params.members ?? []) {
    const normalized = normalizeMember(raw)
    if (normalized.publicKey === ownerPub) {
      if (normalized.role !== 'owner') {
        throw new CryptoError('invalid_owner_role', 'Owner must retain role "owner"')
      }
      memberMap.set(ownerPub, {
        ...ownerMember,
        ...normalized,
        role: 'owner',
        canPublishSnapshot: true,
      })
      continue
    }
    if (normalized.role === 'owner') {
      throw new CryptoError('multiple_owners_unsupported', 'Only the space owner key may hold role "owner"')
    }
    if (memberMap.has(normalized.publicKey)) {
      throw new CryptoError('duplicate_member', 'Duplicate member public key in policy')
    }
    memberMap.set(normalized.publicKey, normalized)
  }

  const body: SpacePolicyBody = {
    version: POLICY_VERSION,
    scope,
    owner: ownerPub,
    policyEpoch: 1,
    keyEpoch: 1,
    storageMode: params.storageMode,
    ...(limits ? { limits } : {}),
    members: sortMembers(Array.from(memberMap.values())),
    revoked: [],
    prevPolicyHash: null,
    issuedAt,
  }

  return signPolicyBody(owner.privateKey, body)
}

/**
 * Verifies a signed space policy's structure, invariants, scope/owner bindings, and Ed25519 signature.
 */
export function verifySpacePolicy(
  policy: SignedSpacePolicy,
  expectedScope: string,
  expectedOwner?: string,
): PolicyValidationResult {
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) {
    return { ok: false, code: 'invalid_policy', reason: 'Policy must be an object' }
  }
  for (const k of Object.keys(policy)) {
    if (!ALLOWED_POLICY_KEYS.has(k)) {
      return { ok: false, code: 'unexpected_policy_field', reason: `Unexpected field in policy: ${k}` }
    }
  }
  if (policy.version !== POLICY_VERSION) {
    return { ok: false, code: 'unsupported_policy_version', reason: 'Unsupported policy version' }
  }
  if (typeof expectedScope !== 'string' || expectedScope.length === 0 || policy.scope !== expectedScope) {
    return { ok: false, code: 'scope_mismatch', reason: 'Policy scope does not match expected scope' }
  }
  if (typeof policy.owner !== 'string' || !LOWER_HEX_64_RE.test(policy.owner)) {
    return { ok: false, code: 'invalid_owner', reason: 'Policy owner must be 64 lowercase hex chars' }
  }
  if (expectedOwner !== undefined) {
    let normExpected: string
    try {
      normExpected = normalizeHex32(expectedOwner, 'invalid_owner')
    } catch {
      return { ok: false, code: 'invalid_owner', reason: 'Expected owner is not a valid 32-byte hex key' }
    }
    if (policy.owner !== normExpected) {
      return { ok: false, code: 'owner_mismatch', reason: 'Policy owner does not match expected owner' }
    }
  }
  if (
    !Number.isInteger(policy.policyEpoch) ||
    policy.policyEpoch < 1 ||
    policy.policyEpoch > 0xffffffff
  ) {
    return { ok: false, code: 'invalid_policy_epoch', reason: 'Invalid policyEpoch' }
  }
  if (!Number.isInteger(policy.keyEpoch) || policy.keyEpoch < 1 || policy.keyEpoch > 0xffffffff) {
    return { ok: false, code: 'invalid_key_epoch', reason: 'Invalid keyEpoch' }
  }
  if (!VALID_STORAGE_MODES.has(policy.storageMode)) {
    return { ok: false, code: 'invalid_storage_mode', reason: 'Invalid storageMode' }
  }
  if (!Number.isSafeInteger(policy.issuedAt) || policy.issuedAt < 0) {
    return { ok: false, code: 'invalid_issued_at', reason: 'Invalid issuedAt' }
  }
  if (policy.policyEpoch === 1) {
    if (policy.prevPolicyHash !== null) {
      return { ok: false, code: 'invalid_prev_hash', reason: 'Epoch 1 policy must have prevPolicyHash === null' }
    }
  } else {
    if (typeof policy.prevPolicyHash !== 'string' || !LOWER_HEX_64_RE.test(policy.prevPolicyHash)) {
      return { ok: false, code: 'invalid_prev_hash', reason: 'Epoch > 1 policy must have valid prevPolicyHash' }
    }
  }
  if (policy.limits !== undefined) {
    try {
      sanitizeLimits(policy.limits)
    } catch (err) {
      return {
        ok: false,
        code: 'invalid_limits',
        reason: err instanceof Error ? err.message : 'Invalid limits',
      }
    }
  }

  if (!Array.isArray(policy.members) || policy.members.length === 0) {
    return { ok: false, code: 'invalid_members', reason: 'Policy must contain at least the owner member' }
  }
  const activeKeys = new Set<string>()
  let prevKey = ''
  let sawOwner = false
  for (const m of policy.members) {
    if (typeof m !== 'object' || m === null || Array.isArray(m)) {
      return { ok: false, code: 'invalid_members', reason: 'Invalid member entry' }
    }
    for (const mk of Object.keys(m)) {
      if (!ALLOWED_MEMBER_KEYS.has(mk)) {
        return { ok: false, code: 'unexpected_member_field', reason: `Unexpected field in member: ${mk}` }
      }
    }
    if (typeof m.publicKey !== 'string' || !LOWER_HEX_64_RE.test(m.publicKey)) {
      return { ok: false, code: 'invalid_members', reason: 'Invalid member publicKey' }
    }
    if (prevKey !== '' && m.publicKey <= prevKey) {
      return { ok: false, code: 'invalid_members', reason: 'Members must be strictly sorted and unique' }
    }
    prevKey = m.publicKey
    if (!VALID_ROLES.has(m.role)) {
      return { ok: false, code: 'invalid_role', reason: 'Invalid member role' }
    }
    if (m.publicKey === policy.owner) {
      if (m.role !== 'owner' || m.canPublishSnapshot !== true) {
        return { ok: false, code: 'invalid_owner_member', reason: 'Owner member must have owner role and snapshot permission' }
      }
      sawOwner = true
    } else if (m.role === 'owner') {
      return { ok: false, code: 'multiple_owners_unsupported', reason: 'Only policy.owner may have owner role' }
    }
    if (m.role === 'reader' && m.canPublishSnapshot === true) {
      return { ok: false, code: 'invalid_member_capabilities', reason: 'Reader cannot publish snapshots' }
    }
    if (m.encryptionPublicKey !== undefined && (typeof m.encryptionPublicKey !== 'string' || !LOWER_HEX_64_RE.test(m.encryptionPublicKey))) {
      return { ok: false, code: 'invalid_encryption_public_key', reason: 'Invalid encryptionPublicKey' }
    }
    if (m.label !== undefined && (typeof m.label !== 'string' || m.label.length > 128)) {
      return { ok: false, code: 'invalid_member_label', reason: 'Invalid member label' }
    }
    if (m.canPublishSnapshot !== undefined && typeof m.canPublishSnapshot !== 'boolean') {
      return { ok: false, code: 'invalid_member_capabilities', reason: 'canPublishSnapshot must be boolean' }
    }
    activeKeys.add(m.publicKey)
  }
  if (!sawOwner) {
    return { ok: false, code: 'missing_owner_member', reason: 'Owner must be present in members' }
  }

  if (!Array.isArray(policy.revoked)) {
    return { ok: false, code: 'invalid_revoked', reason: 'Revoked list must be an array' }
  }
  let prevRevKey = ''
  for (const r of policy.revoked) {
    if (typeof r !== 'object' || r === null || Array.isArray(r)) {
      return { ok: false, code: 'invalid_revoked', reason: 'Invalid revoked entry' }
    }
    for (const rk of Object.keys(r)) {
      if (!ALLOWED_REVOKED_KEYS.has(rk)) {
        return { ok: false, code: 'unexpected_revoked_field', reason: `Unexpected field in revoked entry: ${rk}` }
      }
    }
    if (typeof r.publicKey !== 'string' || !LOWER_HEX_64_RE.test(r.publicKey)) {
      return { ok: false, code: 'invalid_revoked', reason: 'Invalid revoked publicKey' }
    }
    if (prevRevKey !== '' && r.publicKey <= prevRevKey) {
      return { ok: false, code: 'invalid_revoked', reason: 'Revoked entries must be strictly sorted and unique' }
    }
    prevRevKey = r.publicKey
    if (r.publicKey === policy.owner || activeKeys.has(r.publicKey)) {
      return { ok: false, code: 'revoked_member_overlap', reason: 'Revoked key cannot also be an active member' }
    }
    if (
      !Number.isInteger(r.revokedAtPolicyEpoch) ||
      r.revokedAtPolicyEpoch < 1 ||
      r.revokedAtPolicyEpoch > policy.policyEpoch
    ) {
      return { ok: false, code: 'invalid_revoked', reason: 'Invalid revokedAtPolicyEpoch' }
    }
    if (
      !Number.isInteger(r.revokedAtKeyEpoch) ||
      r.revokedAtKeyEpoch < 1 ||
      r.revokedAtKeyEpoch > policy.keyEpoch
    ) {
      return { ok: false, code: 'invalid_revoked', reason: 'Invalid revokedAtKeyEpoch' }
    }
    if (r.maxSeq !== undefined && (!Number.isSafeInteger(r.maxSeq) || r.maxSeq < 0)) {
      return { ok: false, code: 'invalid_revoked', reason: 'Invalid revoked maxSeq boundary' }
    }
  }

  if (typeof policy.signature !== 'string' || !LOWER_HEX_128_RE.test(policy.signature)) {
    return { ok: false, code: 'invalid_signature', reason: 'Policy signature must be 128 lowercase hex chars' }
  }

  try {
    const body = stripSignature(policy)
    const sigBytes = parseHex64(policy.signature, 'invalid_signature')
    const valid = verify(policy.owner, policySigningInput(body), sigBytes)
    if (!valid) {
      return { ok: false, code: 'invalid_signature', reason: 'Policy signature verification failed' }
    }
  } catch {
    return { ok: false, code: 'invalid_signature', reason: 'Policy signature verification threw' }
  }

  return { ok: true }
}

/**
 * Verifies a single-step policy transition from prev to next.
 * Enforces monotonic policyEpoch, hash chaining, monotonic keyEpoch, mandatory key rotation on member removal,
 * and preservation of revocation records unless explicitly re-approved.
 */
export function verifyPolicyTransition(
  prev: SignedSpacePolicy,
  next: SignedSpacePolicy,
): PolicyValidationResult {
  const prevCheck = verifySpacePolicy(prev, prev?.scope)
  if (!prevCheck.ok) return prevCheck
  const nextCheck = verifySpacePolicy(next, prev.scope, prev.owner)
  if (!nextCheck.ok) return nextCheck

  if (next.policyEpoch !== prev.policyEpoch + 1) {
    return {
      ok: false,
      code: 'non_monotonic_policy_epoch',
      reason: `Expected policyEpoch ${prev.policyEpoch + 1}, got ${next.policyEpoch}`,
    }
  }
  if (next.prevPolicyHash !== hashPolicy(prev)) {
    return {
      ok: false,
      code: 'broken_policy_chain',
      reason: 'prevPolicyHash does not match previous policy digest',
    }
  }
  if (next.keyEpoch < prev.keyEpoch) {
    return {
      ok: false,
      code: 'key_epoch_rollback',
      reason: 'keyEpoch must not decrease',
    }
  }

  const nextMemberKeys = new Set(next.members.map((m) => m.publicKey))
  const nextRevokedKeys = new Set(next.revoked.map((r) => r.publicKey))

  for (const prevMember of prev.members) {
    if (!nextMemberKeys.has(prevMember.publicKey)) {
      if (next.keyEpoch <= prev.keyEpoch) {
        return {
          ok: false,
          code: 'missing_key_rotation_on_revocation',
          reason: 'Removing or revoking a member requires incrementing keyEpoch',
        }
      }
      if (!nextRevokedKeys.has(prevMember.publicKey)) {
        return {
          ok: false,
          code: 'missing_revocation_record',
          reason: 'Removed member must be recorded in revoked list',
        }
      }
    }
  }

  for (const prevRev of prev.revoked) {
    if (!nextMemberKeys.has(prevRev.publicKey) && !nextRevokedKeys.has(prevRev.publicKey)) {
      return {
        ok: false,
        code: 'revocation_history_dropped',
        reason: 'Previously revoked member cannot be silently dropped without explicit re-approval',
      }
    }
  }

  return { ok: true }
}

/**
 * Verifies an ordered chain of consecutive signed space policies.
 */
export function verifyPolicyChain(
  policies: readonly SignedSpacePolicy[],
  expectedScope: string,
  expectedOwner?: string,
): PolicyValidationResult {
  if (!Array.isArray(policies) || policies.length === 0) {
    return { ok: false, code: 'empty_policy_chain', reason: 'Policy chain must be non-empty' }
  }
  const firstCheck = verifySpacePolicy(policies[0]!, expectedScope, expectedOwner)
  if (!firstCheck.ok) return firstCheck

  for (let i = 1; i < policies.length; i++) {
    const step = verifyPolicyTransition(policies[i - 1]!, policies[i]!)
    if (!step.ok) return step
  }
  return { ok: true }
}

function assertValidCurrentPolicy(owner: Identity, current: SignedSpacePolicy): string {
  const ownerPub = assertOwnerIdentity(owner)
  const check = verifySpacePolicy(current, current?.scope, ownerPub)
  if (!check.ok) {
    throw new CryptoError(check.code, check.reason)
  }
  return ownerPub
}

/**
 * Approves a new member or updates an existing member's role/capabilities/encryption key.
 * If the member was previously revoked, explicit owner approval moves them back to active members.
 */
export function approveMember(
  owner: Identity,
  current: SignedSpacePolicy,
  member: SpaceMember,
  options?: { issuedAt?: number },
): SignedSpacePolicy {
  const ownerPub = assertValidCurrentPolicy(owner, current)
  const normalized = normalizeMember(member)
  if (normalized.publicKey === ownerPub && normalized.role !== 'owner') {
    throw new CryptoError('invalid_owner_role', 'Cannot downgrade space owner role')
  }
  if (normalized.publicKey !== ownerPub && normalized.role === 'owner') {
    throw new CryptoError('multiple_owners_unsupported', 'Only the space owner key may hold role "owner"')
  }

  const nextMembers = new Map<string, SpaceMember>(current.members.map((m) => [m.publicKey, m]))
  nextMembers.set(normalized.publicKey, normalized)
  const nextRevoked = current.revoked.filter((r) => r.publicKey !== normalized.publicKey)

  const issuedAt = options?.issuedAt ?? Date.now()
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) {
    throw new CryptoError('invalid_issued_at', 'issuedAt must be a non-negative safe integer')
  }

  const body: SpacePolicyBody = {
    version: POLICY_VERSION,
    scope: current.scope,
    owner: ownerPub,
    policyEpoch: validateEpoch(current.policyEpoch + 1, 'policy_epoch_overflow'),
    keyEpoch: current.keyEpoch,
    storageMode: current.storageMode,
    ...(current.limits ? { limits: current.limits } : {}),
    members: sortMembers(Array.from(nextMembers.values())),
    revoked: sortRevoked(nextRevoked),
    prevPolicyHash: hashPolicy(current),
    issuedAt,
  }
  return signPolicyBody(owner.privateKey, body)
}

/**
 * Revokes an active member, records their accepted operation boundary (maxSeq),
 * increments both policyEpoch and keyEpoch, and generates a fresh rotated space key.
 */
export function revokeMember(
  owner: Identity,
  current: SignedSpacePolicy,
  targetPublicKey: string,
  options?: { maxSeq?: number; newKey?: string; issuedAt?: number },
): { policy: SignedSpacePolicy; key: string } {
  const ownerPub = assertValidCurrentPolicy(owner, current)
  const targetPub = normalizeHex32(targetPublicKey, 'invalid_member_public_key')
  if (targetPub === ownerPub) {
    throw new CryptoError('cannot_revoke_owner', 'Space owner cannot revoke themselves')
  }
  if (!current.members.some((m) => m.publicKey === targetPub)) {
    throw new CryptoError('member_not_found', 'Target member is not currently active in policy')
  }
  if (options?.maxSeq !== undefined && (!Number.isSafeInteger(options.maxSeq) || options.maxSeq < 0)) {
    throw new CryptoError('invalid_max_seq', 'maxSeq must be a non-negative safe integer')
  }
  const key = options?.newKey !== undefined ? normalizeHex32(options.newKey, 'invalid_key') : generateKey()
  const issuedAt = options?.issuedAt ?? Date.now()
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) {
    throw new CryptoError('invalid_issued_at', 'issuedAt must be a non-negative safe integer')
  }

  const nextPolicyEpoch = validateEpoch(current.policyEpoch + 1, 'policy_epoch_overflow')
  const nextKeyEpoch = validateEpoch(current.keyEpoch + 1, 'key_epoch_overflow')

  const nextMembers = current.members.filter((m) => m.publicKey !== targetPub)
  const revRecord: RevokedMember = {
    publicKey: targetPub,
    revokedAtPolicyEpoch: nextPolicyEpoch,
    revokedAtKeyEpoch: nextKeyEpoch,
    ...(options?.maxSeq !== undefined ? { maxSeq: options.maxSeq } : {}),
  }
  const nextRevoked = sortRevoked([
    ...current.revoked.filter((r) => r.publicKey !== targetPub),
    revRecord,
  ])

  const body: SpacePolicyBody = {
    version: POLICY_VERSION,
    scope: current.scope,
    owner: ownerPub,
    policyEpoch: nextPolicyEpoch,
    keyEpoch: nextKeyEpoch,
    storageMode: current.storageMode,
    ...(current.limits ? { limits: current.limits } : {}),
    members: sortMembers(nextMembers),
    revoked: nextRevoked,
    prevPolicyHash: hashPolicy(current),
    issuedAt,
  }
  return {
    policy: signPolicyBody(owner.privateKey, body),
    key,
  }
}

/**
 * Rotates the space encryption key epoch without changing membership.
 */
export function rotateSpaceKey(
  owner: Identity,
  current: SignedSpacePolicy,
  options?: { newKey?: string; issuedAt?: number },
): { policy: SignedSpacePolicy; key: string } {
  const ownerPub = assertValidCurrentPolicy(owner, current)
  const key = options?.newKey !== undefined ? normalizeHex32(options.newKey, 'invalid_key') : generateKey()
  const issuedAt = options?.issuedAt ?? Date.now()
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) {
    throw new CryptoError('invalid_issued_at', 'issuedAt must be a non-negative safe integer')
  }

  const body: SpacePolicyBody = {
    version: POLICY_VERSION,
    scope: current.scope,
    owner: ownerPub,
    policyEpoch: validateEpoch(current.policyEpoch + 1, 'policy_epoch_overflow'),
    keyEpoch: validateEpoch(current.keyEpoch + 1, 'key_epoch_overflow'),
    storageMode: current.storageMode,
    ...(current.limits ? { limits: current.limits } : {}),
    members: current.members,
    revoked: current.revoked,
    prevPolicyHash: hashPolicy(current),
    issuedAt,
  }
  return {
    policy: signPolicyBody(owner.privateKey, body),
    key,
  }
}

/**
 * Updates the versioned storage mode and limits (Spec 003 D1/D4).
 * Optionally rotates the space key (recommended when downgrading Hosted -> Journal/Peer).
 */
export function updateStorageMode(
  owner: Identity,
  current: SignedSpacePolicy,
  storageMode: StorageMode,
  options?: { limits?: StorageLimits; rotateKey?: boolean; newKey?: string; issuedAt?: number },
): { policy: SignedSpacePolicy; key?: string } {
  const ownerPub = assertValidCurrentPolicy(owner, current)
  if (!VALID_STORAGE_MODES.has(storageMode)) {
    throw new CryptoError('invalid_storage_mode', `Invalid storage mode: ${String(storageMode)}`)
  }
  const limits = sanitizeLimits(options?.limits)
  const issuedAt = options?.issuedAt ?? Date.now()
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) {
    throw new CryptoError('invalid_issued_at', 'issuedAt must be a non-negative safe integer')
  }

  const shouldRotate = options?.rotateKey === true || options?.newKey !== undefined
  const key = shouldRotate
    ? options?.newKey !== undefined
      ? normalizeHex32(options.newKey, 'invalid_key')
      : generateKey()
    : undefined
  const nextKeyEpoch = shouldRotate
    ? validateEpoch(current.keyEpoch + 1, 'key_epoch_overflow')
    : current.keyEpoch

  const body: SpacePolicyBody = {
    version: POLICY_VERSION,
    scope: current.scope,
    owner: ownerPub,
    policyEpoch: validateEpoch(current.policyEpoch + 1, 'policy_epoch_overflow'),
    keyEpoch: nextKeyEpoch,
    storageMode,
    ...(limits ? { limits } : {}),
    members: current.members,
    revoked: current.revoked,
    prevPolicyHash: hashPolicy(current),
    issuedAt,
  }
  const policy = signPolicyBody(owner.privateKey, body)
  return key !== undefined ? { policy, key } : { policy }
}

export function getMember(policy: SignedSpacePolicy, publicKey: string): SpaceMember | undefined {
  let norm: string
  try {
    norm = normalizeHex32(publicKey, 'invalid_public_key')
  } catch {
    return undefined
  }
  return policy.members.find((m) => m.publicKey === norm)
}

export function getRevokedMember(
  policy: SignedSpacePolicy,
  publicKey: string,
): RevokedMember | undefined {
  let norm: string
  try {
    norm = normalizeHex32(publicKey, 'invalid_public_key')
  } catch {
    return undefined
  }
  return policy.revoked.find((r) => r.publicKey === norm)
}

export function canRead(policy: SignedSpacePolicy, publicKey: string): boolean {
  return getMember(policy, publicKey) !== undefined
}

export function canWrite(policy: SignedSpacePolicy, publicKey: string): boolean {
  const m = getMember(policy, publicKey)
  return m !== undefined && (m.role === 'owner' || m.role === 'writer')
}

export function canPublishSnapshot(policy: SignedSpacePolicy, publicKey: string): boolean {
  const m = getMember(policy, publicKey)
  return m !== undefined && (m.role === 'owner' || (m.role === 'writer' && m.canPublishSnapshot === true))
}

/**
 * Returns all currently authorized writer Ed25519 public keys (owner + writers).
 * Suitable for populating sdk/wire.ts Credentials.writers.
 */
export function trustedWriterKeys(policy: SignedSpacePolicy): string[] {
  return policy.members
    .filter((m) => m.role === 'owner' || m.role === 'writer')
    .map((m) => m.publicKey)
}

/**
 * Returns all currently authorized snapshot publisher Ed25519 public keys.
 */
export function trustedSnapshotPublisherKeys(policy: SignedSpacePolicy): string[] {
  return policy.members
    .filter((m) => m.role === 'owner' || (m.role === 'writer' && m.canPublishSnapshot === true))
    .map((m) => m.publicKey)
}

/**
 * Evaluates whether a writer is authorized under a verified policy for a batch of given kind and keyEpoch.
 * Enforces:
 * - Readers cannot write or publish snapshots (read key never proves write authority).
 * - Writers need explicit canPublishSnapshot permission to publish snapshots.
 * - Unknown future key epochs are rejected.
 * - Revoked writers are rejected at/after revokedAtKeyEpoch, and pre-revocation data is bounded by maxSeq.
 */
export function isAuthorizedForBatch(
  policy: SignedSpacePolicy,
  writerPublicKey: string,
  params: { kind: BatchKind; keyEpoch: number; maxBatchSeq?: number },
): PolicyValidationResult {
  let normWriter: string
  try {
    normWriter = normalizeHex32(writerPublicKey, 'invalid_public_key')
  } catch {
    return { ok: false, code: 'invalid_public_key', reason: 'Malformed writer public key' }
  }
  if (!Number.isInteger(params.keyEpoch) || params.keyEpoch < 1) {
    return { ok: false, code: 'invalid_epoch', reason: 'Invalid batch keyEpoch' }
  }
  if (params.keyEpoch > policy.keyEpoch) {
    return {
      ok: false,
      code: 'unknown_key_epoch',
      reason: 'Batch keyEpoch exceeds verified policy keyEpoch',
    }
  }

  const member = policy.members.find((m) => m.publicKey === normWriter)
  if (member) {
    if (member.role === 'reader') {
      return {
        ok: false,
        code: 'writer_not_authorized',
        reason: 'Reader role is not permitted to write batches',
      }
    }
    if (params.kind === 'snapshot' && member.role !== 'owner' && member.canPublishSnapshot !== true) {
      return {
        ok: false,
        code: 'snapshot_publish_not_authorized',
        reason: 'Writer lacks snapshot publishing permission',
      }
    }
    return { ok: true }
  }

  const revoked = policy.revoked.find((r) => r.publicKey === normWriter)
  if (revoked) {
    if (params.keyEpoch >= revoked.revokedAtKeyEpoch) {
      return {
        ok: false,
        code: 'writer_revoked',
        reason: 'Writer was revoked at or before this keyEpoch',
      }
    }
    if (params.kind === 'snapshot') {
      return {
        ok: false,
        code: 'writer_revoked',
        reason: 'Revoked writer cannot publish snapshots',
      }
    }
    if (revoked.maxSeq === undefined) {
      return {
        ok: false,
        code: 'writer_revoked',
        reason: 'Revoked writer has no accepted historical sequence boundary',
      }
    }
    if (
      params.maxBatchSeq === undefined ||
      !Number.isSafeInteger(params.maxBatchSeq) ||
      params.maxBatchSeq < 0 ||
      params.maxBatchSeq > revoked.maxSeq
    ) {
      return {
        ok: false,
        code: 'exceeds_revocation_boundary',
        reason: 'Historical batch exceeds revoked writer accepted sequence boundary',
      }
    }
    return { ok: true }
  }

  return { ok: false, code: 'untrusted_writer', reason: 'Writer is not a member of this space policy' }
}
