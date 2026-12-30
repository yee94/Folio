export type SpaceMode = 'hosted' | 'journal' | 'peer'
export type BlockKind = 'journal' | 'snapshot' | 'blob'
export type SpaceStatus = 'active' | 'suspended'
export type CleanupMode = 'all' | 'disallowed' | null

export const PROTOCOL_VERSION = 1
export const SUPPORTED_PROTOCOL_VERSIONS = [1] as const
export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 8080
export const DEFAULT_JOURNAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_HARD_BLOCK_BYTES = 65 * 1024 * 1024
export const DEFAULT_ADMIN_SESSION_TTL_MS = 30 * 60 * 1000
export const MAX_ADMIN_SESSION_TTL_MS = 30 * 60 * 1000

export interface ServerOptions {
  dir: string
  port: number
  host?: string
  adminToken?: string
  adminPort?: number
  adminHost?: string
  now?: () => number
  sweepIntervalMs?: number
  requireExistingIdentity?: boolean
}

export interface ServerHandle {
  url: string
  adminUrl?: string
  instanceFingerprint: string
  stop(): void
}

export interface CreateSpaceInput {
  space: string
  tokenHash: string
  mode: SpaceMode
  maxBytes: number
  retentionMs?: number
  maxBatchBytes?: number
  tenant?: string
}

export interface UpdateSpaceInput {
  mode?: SpaceMode
  maxBytes?: number
  retentionMs?: number
  maxBatchBytes?: number
  status?: SpaceStatus
  tokenHash?: string
  expectedPolicyVersion?: number
  purge?: boolean
}

export interface SpaceRecord {
  space: string
  internalId: string
  tenant: string
  tokenHash: string
  mode: SpaceMode
  maxBytes: number
  maxBatchBytes: number
  retentionMs: number | null
  policyVersion: number
  status: SpaceStatus
  usedBytes: number
  blockCount: number
  evictedCount: number
  evictedBytes: number
  evictedThroughSeq: number
  lastCleanupAt: number | null
  cleanupPending: CleanupMode
  createdAt: number
  updatedAt: number
}

export interface SpacePublicView {
  space: string
  tenant: string
  mode: SpaceMode
  maxBytes: number
  maxBatchBytes: number
  retentionMs: number | null
  policyVersion: number
  status: SpaceStatus
  usedBytes: number
  blockCount: number
  overQuota: boolean
  evictedCount: number
  evictedBytes: number
  evictedThroughSeq: number
  lastCleanupAt: number | null
  cleanupPending: CleanupMode
  createdAt: number
  updatedAt: number
}

export interface BlockSummary {
  id: string
  kind: BlockKind
  size: number
}

export interface BlockRecord extends BlockSummary {
  space: string
  seq: number
  createdAt: number
  expiresAt: number | null
}

export interface AuditRecord {
  id: number
  timestamp: number
  requestId: string
  actor: string
  action: string
  space: string | null
  outcome: 'ok' | 'denied' | 'error'
  detail: string
}

export interface AdminSessionView {
  id: string
  createdAt: number
  expiresAt: number
  revokedAt: number | null
}

export interface ServerOverview {
  instanceId: string
  instanceFingerprint: string
  version: string
  protocolVersion: number
  supportedProtocols: readonly number[]
  ready: boolean
  spaceCount: number
  totalUsedBytes: number
  spacesByMode: Record<SpaceMode, number>
  startedAt: number
}
