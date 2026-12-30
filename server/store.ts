import { Database } from 'bun:sqlite'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_ADMIN_SESSION_TTL_MS,
  DEFAULT_JOURNAL_RETENTION_MS,
  MAX_ADMIN_SESSION_TTL_MS,
  MAX_HARD_BLOCK_BYTES,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type AdminSessionView,
  type AuditRecord,
  type BlockKind,
  type BlockSummary,
  type CleanupMode,
  type CreateSpaceInput,
  type ServerOverview,
  type SpaceMode,
  type SpacePublicView,
  type SpaceRecord,
  type SpaceStatus,
  type UpdateSpaceInput,
} from './types'
import {
  isModeKindAllowed,
  isSafeNonNegInt,
  isSafePosInt,
  isValidHex64,
  isValidKind,
  isValidMode,
  isValidSpaceId,
  isValidStatus,
  isValidTenantId,
  sha256Hex,
  timingSafeHexEqual,
} from './validation'

export const SERVER_VERSION = '0.1.0-rc.2'
const DUMMY_HASH = '0'.repeat(64)

export class StoreError extends Error {
  readonly status: number
  readonly code: string
  readonly extra?: Record<string, unknown>
  constructor(status: number, code: string, message?: string, extra?: Record<string, unknown>) {
    super(message ?? code)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

interface RawSpaceRow {
  space: string
  internal_id: string
  tenant: string
  token_hash: string
  mode: SpaceMode
  max_bytes: number
  max_batch_bytes: number
  retention_ms: number | null
  policy_version: number
  status: SpaceStatus
  used_bytes: number
  block_count: number
  evicted_count: number
  evicted_bytes: number
  evicted_through_seq: number
  last_cleanup_at: number | null
  cleanup_pending: CleanupMode
  created_at: number
  updated_at: number
}

interface RawBlockRow {
  seq: number
  space: string
  id: string
  kind: BlockKind
  size: number
  created_at: number
  expires_at: number | null
}

function mapSpaceRow(row: RawSpaceRow): SpaceRecord {
  return {
    space: row.space,
    internalId: row.internal_id,
    tenant: row.tenant,
    tokenHash: row.token_hash,
    mode: row.mode,
    maxBytes: row.max_bytes,
    maxBatchBytes: row.max_batch_bytes,
    retentionMs: row.retention_ms,
    policyVersion: row.policy_version,
    status: row.status,
    usedBytes: row.used_bytes,
    blockCount: row.block_count,
    evictedCount: row.evicted_count,
    evictedBytes: row.evicted_bytes,
    evictedThroughSeq: row.evicted_through_seq,
    lastCleanupAt: row.last_cleanup_at,
    cleanupPending: row.cleanup_pending,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function toPublicSpaceView(record: SpaceRecord): SpacePublicView {
  return {
    space: record.space,
    tenant: record.tenant,
    mode: record.mode,
    maxBytes: record.maxBytes,
    maxBatchBytes: record.maxBatchBytes,
    retentionMs: record.retentionMs,
    policyVersion: record.policyVersion,
    status: record.status,
    usedBytes: record.usedBytes,
    blockCount: record.blockCount,
    overQuota: record.usedBytes > record.maxBytes,
    evictedCount: record.evictedCount,
    evictedBytes: record.evictedBytes,
    evictedThroughSeq: record.evictedThroughSeq,
    lastCleanupAt: record.lastCleanupAt,
    cleanupPending: record.cleanupPending,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dirPath, 0o700)
  } catch {
    // Best-effort on filesystems that ignore POSIX chmod.
  }
}

function computeEffectiveBatchLimit(mode: SpaceMode, maxBytes: number, requested?: number): number {
  if (mode === 'peer') return 0
  if (mode === 'hosted') {
    if (requested === undefined) return MAX_HARD_BLOCK_BYTES
    if (!isSafePosInt(requested)) {
      throw new StoreError(400, 'invalid_max_batch_bytes', 'maxBatchBytes must be a positive safe integer')
    }
    return Math.min(requested, MAX_HARD_BLOCK_BYTES)
  }
  // journal mode: single batch must fit within both maxBytes and hard ceiling
  const cap = Math.min(maxBytes, MAX_HARD_BLOCK_BYTES)
  if (requested === undefined) return cap
  if (!isSafePosInt(requested)) {
    throw new StoreError(400, 'invalid_max_batch_bytes', 'maxBatchBytes must be a positive safe integer')
  }
  return Math.min(requested, cap)
}

function computeEffectiveRetentionMs(mode: SpaceMode, requested?: number): number | null {
  if (mode !== 'journal') {
    if (requested !== undefined) {
      throw new StoreError(400, 'invalid_retention', 'retentionMs is only valid for journal mode')
    }
    return null
  }
  if (requested === undefined) return DEFAULT_JOURNAL_RETENTION_MS
  if (!isSafePosInt(requested)) {
    throw new StoreError(400, 'invalid_retention', 'retentionMs must be a positive safe integer')
  }
  return requested
}

export class FolioStore {
  readonly dir: string
  readonly dbPath: string
  readonly spacesDir: string
  readonly instanceId: string
  readonly instanceFingerprint: string
  readonly startedAt: number
  private readonly nowFn: () => number
  private readonly db: Database
  private readonly inFlightBySpace = new Map<string, number>()
  private closed = false

  constructor(dir: string, options?: { now?: () => number; requireExistingIdentity?: boolean }) {
    if (!dir || typeof dir !== 'string') {
      throw new Error('FOLIO_DIR must be a non-empty directory path')
    }
    this.dir = dir
    this.spacesDir = join(dir, 'spaces')
    this.dbPath = join(dir, 'meta.sqlite')
    this.nowFn = options?.now ?? (() => Date.now())
    this.startedAt = this.nowFn()

    if (options?.requireExistingIdentity && !existsSync(this.dbPath)) {
      throw new StoreError(500, 'missing_instance_identity', 'Existing instance volume not found')
    }

    ensurePrivateDir(this.dir)
    ensurePrivateDir(this.spacesDir)

    this.db = new Database(this.dbPath, { create: true })
    try {
      try {
        chmodSync(this.dbPath, 0o600)
      } catch {
        // Ignore on non-POSIX filesystems.
      }
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS instance_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS spaces (
          space TEXT PRIMARY KEY,
          internal_id TEXT NOT NULL UNIQUE,
          tenant TEXT NOT NULL DEFAULT 'default',
          token_hash TEXT NOT NULL,
          mode TEXT NOT NULL CHECK(mode IN ('hosted', 'journal', 'peer')),
          max_bytes INTEGER NOT NULL,
          max_batch_bytes INTEGER NOT NULL,
          retention_ms INTEGER,
          policy_version INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended')),
          used_bytes INTEGER NOT NULL DEFAULT 0,
          block_count INTEGER NOT NULL DEFAULT 0,
          evicted_count INTEGER NOT NULL DEFAULT 0,
          evicted_bytes INTEGER NOT NULL DEFAULT 0,
          evicted_through_seq INTEGER NOT NULL DEFAULT 0,
          last_cleanup_at INTEGER,
          cleanup_pending TEXT CHECK(cleanup_pending IS NULL OR cleanup_pending IN ('all', 'disallowed')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS deleted_spaces (
          space TEXT PRIMARY KEY,
          internal_id TEXT NOT NULL,
          deleted_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS blocks (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          space TEXT NOT NULL REFERENCES spaces(space) ON DELETE CASCADE,
          id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('journal', 'snapshot', 'blob')),
          size INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          UNIQUE(space, id)
        );
        CREATE INDEX IF NOT EXISTS idx_blocks_space_seq ON blocks(space, seq);
        CREATE INDEX IF NOT EXISTS idx_blocks_expires ON blocks(expires_at) WHERE expires_at IS NOT NULL;

        CREATE TABLE IF NOT EXISTS admin_sessions (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          revoked_at INTEGER
        );

        CREATE TABLE IF NOT EXISTS idempotency_keys (
          key TEXT PRIMARY KEY,
          request_hash TEXT NOT NULL,
          status_code INTEGER NOT NULL,
          response_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp INTEGER NOT NULL,
          request_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          action TEXT NOT NULL,
          space TEXT,
          outcome TEXT NOT NULL CHECK(outcome IN ('ok', 'denied', 'error')),
          detail TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp DESC);
      `)

      const identity = this.initIdentity(!!options?.requireExistingIdentity)
      this.instanceId = identity.instanceId
      this.instanceFingerprint = identity.instanceFingerprint
      this.reconcileOnStartup()
    } catch (err) {
      this.db.close()
      throw err
    }
  }

  now(): number {
    return this.nowFn()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  isReady(): boolean {
    if (this.closed) return false
    try {
      const row = this.db.query("SELECT value FROM instance_meta WHERE key = 'instance_fingerprint'").get() as {
        value: string
      } | null
      return !!row && row.value === this.instanceFingerprint && existsSync(this.spacesDir)
    } catch {
      return false
    }
  }

  private initIdentity(requireExisting: boolean): { instanceId: string; instanceFingerprint: string } {
    return this.db
      .transaction(() => {
        const existingId = this.db
          .query("SELECT value FROM instance_meta WHERE key = 'instance_id'")
          .get() as { value: string } | null
        const existingFp = this.db
          .query("SELECT value FROM instance_meta WHERE key = 'instance_fingerprint'")
          .get() as { value: string } | null
        if (existingId && existingFp) {
          return { instanceId: existingId.value, instanceFingerprint: existingFp.value }
        }
        if (requireExisting) {
          throw new StoreError(500, 'missing_instance_identity', 'Instance identity missing from storage volume')
        }
        const instanceId = randomUUID()
        const instanceFingerprint = sha256Hex(randomBytes(32))
        const now = this.now()
        this.db.run("INSERT OR REPLACE INTO instance_meta(key, value) VALUES ('schema_version', '1')")
        this.db.run("INSERT OR REPLACE INTO instance_meta(key, value) VALUES ('instance_id', ?)", [instanceId])
        this.db.run("INSERT OR REPLACE INTO instance_meta(key, value) VALUES ('instance_fingerprint', ?)", [
          instanceFingerprint,
        ])
        this.db.run("INSERT OR REPLACE INTO instance_meta(key, value) VALUES ('created_at', ?)", [String(now)])
        return { instanceId, instanceFingerprint }
      })
      .immediate()
  }

  private spaceBaseDir(internalId: string): string {
    return join(this.spacesDir, internalId)
  }

  spaceBlobsDir(internalId: string): string {
    return join(this.spacesDir, internalId, 'blobs')
  }

  spaceTmpDir(internalId: string): string {
    return join(this.spacesDir, internalId, 'tmp')
  }

  blockFilePath(internalId: string, blockId: string): string {
    return join(this.spacesDir, internalId, 'blobs', blockId)
  }

  private ensureSpaceDirs(internalId: string): void {
    ensurePrivateDir(this.spaceBaseDir(internalId))
    ensurePrivateDir(this.spaceBlobsDir(internalId))
    ensurePrivateDir(this.spaceTmpDir(internalId))
  }

  private reconcileOnStartup(): void {
    const spaces = this.listRawSpaces()
    const activeInternalIds = new Set(spaces.map((s) => s.internal_id))

    if (existsSync(this.spacesDir)) {
      for (const entry of readdirSync(this.spacesDir)) {
        if (!activeInternalIds.has(entry)) {
          rmSync(join(this.spacesDir, entry), { recursive: true, force: true })
        }
      }
    }

    for (const row of spaces) {
      this.ensureSpaceDirs(row.internal_id)
      const tmpDir = this.spaceTmpDir(row.internal_id)
      for (const entry of readdirSync(tmpDir)) {
        rmSync(join(tmpDir, entry), { recursive: true, force: true })
      }

      if (row.cleanup_pending) {
        this.executePurge(row.space, row.cleanup_pending === 'disallowed' ? 'disallowed' : 'all')
      }

      const blobsDir = this.spaceBlobsDir(row.internal_id)
      const dbBlocks = this.db
        .query('SELECT id, size FROM blocks WHERE space = ?')
        .all(row.space) as { id: string; size: number }[]
      const dbIds = new Set(dbBlocks.map((b) => b.id))

      for (const file of readdirSync(blobsDir)) {
        if (!dbIds.has(file)) {
          rmSync(join(blobsDir, file), { force: true })
        }
      }

      const missingIds: string[] = []
      for (const b of dbBlocks) {
        const p = join(blobsDir, b.id)
        if (!existsSync(p)) {
          missingIds.push(b.id)
        }
      }

      this.db
        .transaction(() => {
          for (const id of missingIds) {
            this.db.run('DELETE FROM blocks WHERE space = ? AND id = ?', [row.space, id])
          }
          this.recomputeSpaceStatsTx(row.space)
        })
        .immediate()
    }

    this.sweepExpired()
  }

  private recomputeSpaceStatsTx(space: string): { usedBytes: number; blockCount: number } {
    const agg = this.db
      .query('SELECT COALESCE(SUM(size), 0) AS used_bytes, COUNT(*) AS block_count FROM blocks WHERE space = ?')
      .get(space) as { used_bytes: number; block_count: number }
    this.db.run('UPDATE spaces SET used_bytes = ?, block_count = ? WHERE space = ?', [
      agg.used_bytes,
      agg.block_count,
      space,
    ])
    return { usedBytes: agg.used_bytes, blockCount: agg.block_count }
  }

  private getRawSpace(space: string): RawSpaceRow | null {
    return this.db.query('SELECT * FROM spaces WHERE space = ?').get(space) as RawSpaceRow | null
  }

  private listRawSpaces(): RawSpaceRow[] {
    return this.db.query('SELECT * FROM spaces ORDER BY created_at ASC, space ASC').all() as RawSpaceRow[]
  }

  getOverview(): ServerOverview {
    this.sweepExpired()
    const spaces = this.listRawSpaces()
    const spacesByMode: Record<SpaceMode, number> = { hosted: 0, journal: 0, peer: 0 }
    let totalUsedBytes = 0
    for (const s of spaces) {
      spacesByMode[s.mode] += 1
      totalUsedBytes += s.used_bytes
    }
    return {
      instanceId: this.instanceId,
      instanceFingerprint: this.instanceFingerprint,
      version: SERVER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      supportedProtocols: SUPPORTED_PROTOCOL_VERSIONS,
      ready: this.isReady(),
      spaceCount: spaces.length,
      totalUsedBytes,
      spacesByMode,
      startedAt: this.startedAt,
    }
  }

  recordAudit(entry: {
    requestId: string
    actor: string
    action: string
    space?: string | null
    outcome: 'ok' | 'denied' | 'error'
    detail: string
  }): void {
    if (this.closed) return
    try {
      this.db.run(
        'INSERT INTO audit_log(timestamp, request_id, actor, action, space, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [this.now(), entry.requestId, entry.actor, entry.action, entry.space ?? null, entry.outcome, entry.detail],
      )
    } catch {
      // Never crash request handling on audit write errors.
    }
  }

  queryAudit(filters?: {
    space?: string
    action?: string
    requestId?: string
    outcome?: string
    limit?: number
  }): AuditRecord[] {
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (filters?.space) {
      clauses.push('space = ?')
      params.push(filters.space)
    }
    if (filters?.action) {
      clauses.push('action = ?')
      params.push(filters.action)
    }
    if (filters?.requestId) {
      clauses.push('request_id = ?')
      params.push(filters.requestId)
    }
    if (filters?.outcome) {
      clauses.push('outcome = ?')
      params.push(filters.outcome)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.min(Math.max(filters?.limit ?? 100, 1), 1000)
    params.push(limit)
    const rows = this.db
      .query(`SELECT id, timestamp, request_id, actor, action, space, outcome, detail FROM audit_log ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params) as {
      id: number
      timestamp: number
      request_id: string
      actor: string
      action: string
      space: string | null
      outcome: 'ok' | 'denied' | 'error'
      detail: string
    }[]
    return rows.map((r) => ({
      id: r.id,
      timestamp: r.timestamp,
      requestId: r.request_id,
      actor: r.actor,
      action: r.action,
      space: r.space,
      outcome: r.outcome,
      detail: r.detail,
    }))
  }

  checkIdempotency(
    key: string,
    requestHash: string,
  ): { hit: true; statusCode: number; body: unknown } | { hit: false } {
    const row = this.db
      .query('SELECT request_hash, status_code, response_json FROM idempotency_keys WHERE key = ?')
      .get(key) as { request_hash: string; status_code: number; response_json: string } | null
    if (!row) return { hit: false }
    if (row.request_hash !== requestHash) {
      throw new StoreError(409, 'idempotency_conflict', 'Idempotency-Key reused with different request parameters')
    }
    return { hit: true, statusCode: row.status_code, body: JSON.parse(row.response_json) }
  }

  saveIdempotency(key: string, requestHash: string, statusCode: number, body: unknown): void {
    this.db.run(
      'INSERT OR IGNORE INTO idempotency_keys(key, request_hash, status_code, response_json, created_at) VALUES (?, ?, ?, ?, ?)',
      [key, requestHash, statusCode, JSON.stringify(body), this.now()],
    )
  }

  createAdminSession(ttlMs?: number): { session: AdminSessionView; token: string } {
    const effectiveTtl =
      ttlMs === undefined
        ? DEFAULT_ADMIN_SESSION_TTL_MS
        : isSafePosInt(ttlMs)
          ? Math.min(ttlMs, MAX_ADMIN_SESSION_TTL_MS)
          : (() => {
              throw new StoreError(400, 'invalid_ttl', 'ttlMs must be a positive safe integer')
            })()
    const id = randomUUID()
    const token = randomBytes(32).toString('hex')
    const tokenHash = sha256Hex(token)
    const now = this.now()
    const expiresAt = now + effectiveTtl
    this.db.run(
      'INSERT INTO admin_sessions(id, token_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
      [id, tokenHash, now, expiresAt],
    )
    return {
      token,
      session: { id, createdAt: now, expiresAt, revokedAt: null },
    }
  }

  verifyAdminSession(token: string): AdminSessionView | null {
    const tokenHash = sha256Hex(token)
    const row = this.db
      .query('SELECT id, token_hash, created_at, expires_at, revoked_at FROM admin_sessions WHERE token_hash = ?')
      .get(tokenHash) as {
      id: string
      token_hash: string
      created_at: number
      expires_at: number
      revoked_at: number | null
    } | null
    if (!row) {
      timingSafeHexEqual(tokenHash, DUMMY_HASH)
      return null
    }
    if (!timingSafeHexEqual(tokenHash, row.token_hash)) return null
    if (row.revoked_at !== null) return null
    if (this.now() >= row.expires_at) return null
    // Explicitly do NOT extend expires_at on read or verify.
    return {
      id: row.id,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
    }
  }

  revokeAdminSession(id: string): boolean {
    const res = this.db.run('UPDATE admin_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [
      this.now(),
      id,
    ])
    return res.changes > 0
  }

  listAdminSessions(): AdminSessionView[] {
    const rows = this.db
      .query('SELECT id, created_at, expires_at, revoked_at FROM admin_sessions ORDER BY created_at DESC')
      .all() as { id: string; created_at: number; expires_at: number; revoked_at: number | null }[]
    return rows.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at,
    }))
  }

  createSpace(input: CreateSpaceInput): { record: SpaceRecord; created: boolean } {
    if (!isValidSpaceId(input.space)) {
      throw new StoreError(400, 'invalid_space', 'space must match ^[A-Za-z0-9_-]{1,96}$')
    }
    if (!isValidHex64(input.tokenHash)) {
      throw new StoreError(400, 'invalid_token_hash', 'tokenHash must be 64 lowercase hex characters')
    }
    if (!isValidMode(input.mode)) {
      throw new StoreError(400, 'invalid_mode', "mode must be 'hosted', 'journal', or 'peer'")
    }
    if (!isSafeNonNegInt(input.maxBytes)) {
      throw new StoreError(400, 'invalid_max_bytes', 'maxBytes must be a non-negative safe integer')
    }
    const tenant = input.tenant ?? 'default'
    if (!isValidTenantId(tenant)) {
      throw new StoreError(400, 'invalid_tenant', 'tenant must match ^[A-Za-z0-9_.-]{1,96}$')
    }
    const maxBatchBytes = computeEffectiveBatchLimit(input.mode, input.maxBytes, input.maxBatchBytes)
    const retentionMs = computeEffectiveRetentionMs(input.mode, input.retentionMs)

    return this.db
      .transaction(() => {
        const deleted = this.db
          .query('SELECT 1 FROM deleted_spaces WHERE space = ?')
          .get(input.space) as { 1: number } | null
        if (deleted) {
          throw new StoreError(409, 'space_deleted', 'Space ID was previously deleted and cannot be reused')
        }

        const existing = this.getRawSpace(input.space)
        if (existing) {
          const sameConfig =
            timingSafeHexEqual(existing.token_hash, input.tokenHash) &&
            existing.mode === input.mode &&
            existing.max_bytes === input.maxBytes &&
            existing.max_batch_bytes === maxBatchBytes &&
            existing.retention_ms === retentionMs &&
            existing.tenant === tenant
          if (sameConfig) {
            return { record: mapSpaceRow(existing), created: false }
          }
          throw new StoreError(409, 'space_conflict', 'Space already exists with different configuration')
        }

        const internalId = randomBytes(16).toString('hex')
        const now = this.now()
        this.ensureSpaceDirs(internalId)
        this.db.run(
          `INSERT INTO spaces(
            space, internal_id, tenant, token_hash, mode, max_bytes, max_batch_bytes,
            retention_ms, policy_version, status, used_bytes, block_count,
            evicted_count, evicted_bytes, evicted_through_seq, last_cleanup_at, cleanup_pending,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', 0, 0, 0, 0, 0, NULL, NULL, ?, ?)`,
          [
            input.space,
            internalId,
            tenant,
            input.tokenHash,
            input.mode,
            input.maxBytes,
            maxBatchBytes,
            retentionMs,
            now,
            now,
          ],
        )
        const inserted = this.getRawSpace(input.space)!
        return { record: mapSpaceRow(inserted), created: true }
      })
      .immediate()
  }

  getSpace(space: string): SpaceRecord {
    if (!isValidSpaceId(space)) {
      throw new StoreError(400, 'invalid_space', 'space must match ^[A-Za-z0-9_-]{1,96}$')
    }
    this.sweepExpiredForSpace(space)
    const row = this.getRawSpace(space)
    if (!row) {
      throw new StoreError(404, 'space_not_found', 'Space not found')
    }
    return mapSpaceRow(row)
  }

  listSpaces(): SpaceRecord[] {
    this.sweepExpired()
    return this.listRawSpaces().map(mapSpaceRow)
  }

  updateSpace(space: string, patch: UpdateSpaceInput): { record: SpaceRecord; purgedBlocks: number; purgedBytes: number } {
    if (!isValidSpaceId(space)) {
      throw new StoreError(400, 'invalid_space', 'space must match ^[A-Za-z0-9_-]{1,96}$')
    }
    if (patch.mode !== undefined && !isValidMode(patch.mode)) {
      throw new StoreError(400, 'invalid_mode', "mode must be 'hosted', 'journal', or 'peer'")
    }
    if (patch.maxBytes !== undefined && !isSafeNonNegInt(patch.maxBytes)) {
      throw new StoreError(400, 'invalid_max_bytes', 'maxBytes must be a non-negative safe integer')
    }
    if (patch.status !== undefined && !isValidStatus(patch.status)) {
      throw new StoreError(400, 'invalid_status', "status must be 'active' or 'suspended'")
    }
    if (patch.tokenHash !== undefined && !isValidHex64(patch.tokenHash)) {
      throw new StoreError(400, 'invalid_token_hash', 'tokenHash must be 64 lowercase hex characters')
    }
    if (patch.expectedPolicyVersion !== undefined && !isSafePosInt(patch.expectedPolicyVersion)) {
      throw new StoreError(400, 'invalid_policy_version', 'expectedPolicyVersion must be a positive safe integer')
    }

    let cleanupMode: CleanupMode = null
    this.db
      .transaction(() => {
        const existing = this.getRawSpace(space)
        if (!existing) {
          throw new StoreError(404, 'space_not_found', 'Space not found')
        }
        if (
          patch.expectedPolicyVersion !== undefined &&
          existing.policy_version !== patch.expectedPolicyVersion
        ) {
          throw new StoreError(409, 'version_conflict', 'Space policyVersion does not match expectedPolicyVersion', {
            currentPolicyVersion: existing.policy_version,
          })
        }

        const nextMode = patch.mode ?? existing.mode
        const nextMaxBytes = patch.maxBytes ?? existing.max_bytes
        const nextStatus = patch.status ?? existing.status
        const nextTokenHash = patch.tokenHash ?? existing.token_hash

        const nextRetentionMs =
          patch.retentionMs !== undefined
            ? computeEffectiveRetentionMs(nextMode, patch.retentionMs)
            : nextMode === 'journal'
              ? existing.retention_ms ?? DEFAULT_JOURNAL_RETENTION_MS
              : null

        const nextMaxBatchBytes =
          patch.maxBatchBytes !== undefined
            ? computeEffectiveBatchLimit(nextMode, nextMaxBytes, patch.maxBatchBytes)
            : nextMode === 'peer'
              ? 0
              : nextMode === 'journal'
                ? patch.mode !== undefined
                  ? computeEffectiveBatchLimit('journal', nextMaxBytes)
                  : Math.min(existing.max_batch_bytes, nextMaxBytes, MAX_HARD_BLOCK_BYTES)
                : patch.mode !== undefined
                  ? MAX_HARD_BLOCK_BYTES
                  : existing.max_batch_bytes

        const policyChanged =
          nextMode !== existing.mode ||
          nextMaxBytes !== existing.max_bytes ||
          nextRetentionMs !== existing.retention_ms ||
          nextMaxBatchBytes !== existing.max_batch_bytes ||
          nextTokenHash !== existing.token_hash

        const nextPolicyVersion = policyChanged ? existing.policy_version + 1 : existing.policy_version

        if (patch.purge === true) {
          cleanupMode = nextMode === 'peer' ? 'all' : 'disallowed'
        } else if (nextMode !== existing.mode && (nextMode === 'peer' || (existing.mode === 'hosted' && nextMode === 'journal'))) {
          // Mark pending cleanup for disallowed blocks if caller explicitly requests purge or mode becomes peer.
          if (patch.purge !== false && nextMode === 'peer') {
            cleanupMode = 'all'
          }
        }

        const now = this.now()
        this.db.run(
          `UPDATE spaces SET
            mode = ?,
            max_bytes = ?,
            max_batch_bytes = ?,
            retention_ms = ?,
            policy_version = ?,
            status = ?,
            token_hash = ?,
            cleanup_pending = COALESCE(?, cleanup_pending),
            updated_at = ?
          WHERE space = ?`,
          [
            nextMode,
            nextMaxBytes,
            nextMaxBatchBytes,
            nextRetentionMs,
            nextPolicyVersion,
            nextStatus,
            nextTokenHash,
            cleanupMode,
            now,
            space,
          ],
        )

        // Update expires_at for existing journal blocks when switching into journal mode or lowering retention.
        if (nextMode === 'journal' && nextRetentionMs !== null) {
          this.db.run(
            `UPDATE blocks
             SET expires_at = created_at + ?
             WHERE space = ? AND kind = 'journal'`,
            [nextRetentionMs, space],
          )
        } else if (nextMode === 'hosted') {
          this.db.run('UPDATE blocks SET expires_at = NULL WHERE space = ?', [space])
        }
      })
      .immediate()

    let purgedBlocks = 0
    let purgedBytes = 0
    if (cleanupMode) {
      const purged = this.executePurge(space, cleanupMode)
      purgedBlocks = purged.purgedBlocks
      purgedBytes = purged.purgedBytes
    }
    this.sweepExpiredForSpace(space)
    const updated = this.getRawSpace(space)!
    return { record: mapSpaceRow(updated), purgedBlocks, purgedBytes }
  }

  markPendingCleanup(space: string, mode: 'all' | 'disallowed'): void {
    this.db.run('UPDATE spaces SET cleanup_pending = ?, updated_at = ? WHERE space = ?', [mode, this.now(), space])
  }

  executePurge(
    space: string,
    filter: 'all' | 'disallowed' | 'expired',
  ): { purgedBlocks: number; purgedBytes: number; record: SpaceRecord } {
    if (!isValidSpaceId(space)) {
      throw new StoreError(400, 'invalid_space', 'space must match ^[A-Za-z0-9_-]{1,96}$')
    }
    if (filter === 'expired') {
      const swept = this.sweepExpiredForSpace(space)
      const row = this.getRawSpace(space)
      if (!row) throw new StoreError(404, 'space_not_found', 'Space not found')
      return { purgedBlocks: swept.evictedBlocks, purgedBytes: swept.evictedBytes, record: mapSpaceRow(row) }
    }

    const removedFiles: string[] = []
    let purgedBlocks = 0
    let purgedBytes = 0

    const record = this.db
      .transaction(() => {
        const row = this.getRawSpace(space)
        if (!row) throw new StoreError(404, 'space_not_found', 'Space not found')

        const rows = this.db
          .query('SELECT seq, id, kind, size FROM blocks WHERE space = ? ORDER BY seq ASC')
          .all(space) as { seq: number; id: string; kind: BlockKind; size: number }[]

        const toRemove = rows.filter((b) => filter === 'all' || !isModeKindAllowed(row.mode, b.kind))
        for (const b of toRemove) {
          this.db.run('DELETE FROM blocks WHERE space = ? AND id = ?', [space, b.id])
          removedFiles.push(this.blockFilePath(row.internal_id, b.id))
          purgedBlocks += 1
          purgedBytes += b.size
        }

        this.recomputeSpaceStatsTx(space)
        const now = this.now()
        this.db.run('UPDATE spaces SET cleanup_pending = NULL, last_cleanup_at = ?, updated_at = ? WHERE space = ?', [
          now,
          now,
          space,
        ])
        return mapSpaceRow(this.getRawSpace(space)!)
      })
      .immediate()

    for (const f of removedFiles) {
      rmSync(f, { force: true })
    }

    return { purgedBlocks, purgedBytes, record }
  }

  deleteSpace(space: string): { deleted: boolean; internalId: string; freedBytes: number; deletedBlocks: number } {
    if (!isValidSpaceId(space)) {
      throw new StoreError(400, 'invalid_space', 'space must match ^[A-Za-z0-9_-]{1,96}$')
    }
    const result = this.db
      .transaction(() => {
        const row = this.getRawSpace(space)
        if (!row) {
          throw new StoreError(404, 'space_not_found', 'Space not found')
        }
        const now = this.now()
        this.db.run('INSERT OR REPLACE INTO deleted_spaces(space, internal_id, deleted_at) VALUES (?, ?, ?)', [
          space,
          row.internal_id,
          now,
        ])
        this.db.run('DELETE FROM spaces WHERE space = ?', [space])
        return {
          deleted: true,
          internalId: row.internal_id,
          freedBytes: row.used_bytes,
          deletedBlocks: row.block_count,
        }
      })
      .immediate()

    this.inFlightBySpace.delete(space)
    rmSync(this.spaceBaseDir(result.internalId), { recursive: true, force: true })
    return result
  }

  /**
   * Constant-time space authentication that prevents space enumeration.
   * Returns SpaceRecord if token matches; throws 401 unauthorized if space is missing or token mismatches,
   * and 403 space_suspended ONLY after confirming token ownership.
   */
  authenticateSpace(space: string, token: string | null): SpaceRecord {
    if (!isValidSpaceId(space)) {
      throw new StoreError(400, 'invalid_space', 'space must match ^[A-Za-z0-9_-]{1,96}$')
    }
    if (!token) {
      throw new StoreError(401, 'unauthorized', 'Missing bearer token')
    }
    const tokenHash = sha256Hex(token)
    const row = this.getRawSpace(space)
    const expectedHash = row ? row.token_hash : DUMMY_HASH
    const matched = timingSafeHexEqual(tokenHash, expectedHash) && row !== null
    if (!matched || !row) {
      throw new StoreError(401, 'unauthorized', 'Invalid credentials')
    }
    if (row.status === 'suspended') {
      throw new StoreError(403, 'space_suspended', 'Space is currently suspended')
    }
    return mapSpaceRow(row)
  }

  getInFlightBytes(space: string): number {
    return this.inFlightBySpace.get(space) ?? 0
  }

  reserveBytes(space: string, delta: number, mode: SpaceMode, maxBytes: number, usedBytes: number): boolean {
    if (delta <= 0) return true
    const current = this.inFlightBySpace.get(space) ?? 0
    if (mode === 'hosted') {
      if (usedBytes + current + delta > maxBytes) return false
    } else if (mode === 'journal') {
      if (current + delta > maxBytes) return false
    } else {
      return false
    }
    this.inFlightBySpace.set(space, current + delta)
    return true
  }

  releaseBytes(space: string, reserved: number): void {
    if (reserved <= 0) return
    const current = this.inFlightBySpace.get(space) ?? 0
    const next = Math.max(0, current - reserved)
    if (next === 0) this.inFlightBySpace.delete(space)
    else this.inFlightBySpace.set(space, next)
  }

  getExistingBlock(space: string, id: string): RawBlockRow | null {
    this.sweepExpiredForSpace(space)
    return this.db
      .query('SELECT seq, space, id, kind, size, created_at, expires_at FROM blocks WHERE space = ? AND id = ?')
      .get(space, id) as RawBlockRow | null
  }

  listBlocks(space: string): BlockSummary[] {
    this.sweepExpiredForSpace(space)
    const row = this.getRawSpace(space)
    if (!row) throw new StoreError(404, 'space_not_found', 'Space not found')
    if (row.mode === 'peer') {
      throw new StoreError(403, 'mode_disallows_storage', 'Peer-only spaces do not store or list blocks on server', {
        mode: 'peer',
      })
    }
    const rows = this.db
      .query('SELECT id, kind, size FROM blocks WHERE space = ? ORDER BY seq ASC')
      .all(space) as { id: string; kind: BlockKind; size: number }[]
    return rows.map((r) => ({ id: r.id, kind: r.kind, size: r.size }))
  }

  getBlockForRead(space: string, id: string): { kind: BlockKind; size: number; filePath: string; createdAt: number } {
    if (!isValidHex64(id)) {
      throw new StoreError(400, 'invalid_block_id', 'block id must be 64 lowercase hex characters')
    }
    this.sweepExpiredForSpace(space)
    const spaceRow = this.getRawSpace(space)
    if (!spaceRow) throw new StoreError(404, 'space_not_found', 'Space not found')
    if (spaceRow.mode === 'peer') {
      throw new StoreError(403, 'mode_disallows_storage', 'Peer-only spaces do not store blocks on server', {
        mode: 'peer',
      })
    }
    const block = this.db
      .query('SELECT id, kind, size, created_at, expires_at FROM blocks WHERE space = ? AND id = ?')
      .get(space, id) as { id: string; kind: BlockKind; size: number; created_at: number; expires_at: number | null } | null
    if (!block) {
      throw new StoreError(404, 'block_not_found', 'Block not found')
    }
    const filePath = this.blockFilePath(spaceRow.internal_id, id)
    if (!existsSync(filePath)) {
      throw new StoreError(404, 'block_not_found', 'Block data missing')
    }
    return { kind: block.kind, size: block.size, filePath, createdAt: block.created_at }
  }

  deleteBlock(space: string, id: string): { deleted: true; id: string; freedBytes: number } {
    if (!isValidHex64(id)) {
      throw new StoreError(400, 'invalid_block_id', 'block id must be 64 lowercase hex characters')
    }
    this.sweepExpiredForSpace(space)
    let fileToRemove: string | null = null
    const result = this.db
      .transaction(() => {
        const spaceRow = this.getRawSpace(space)
        if (!spaceRow) throw new StoreError(404, 'space_not_found', 'Space not found')
        const block = this.db
          .query('SELECT id, size FROM blocks WHERE space = ? AND id = ?')
          .get(space, id) as { id: string; size: number } | null
        if (!block) {
          throw new StoreError(404, 'block_not_found', 'Block not found')
        }
        this.db.run('DELETE FROM blocks WHERE space = ? AND id = ?', [space, id])
        this.recomputeSpaceStatsTx(space)
        this.db.run('UPDATE spaces SET last_cleanup_at = ?, updated_at = ? WHERE space = ?', [
          this.now(),
          this.now(),
          space,
        ])
        fileToRemove = this.blockFilePath(spaceRow.internal_id, id)
        return { deleted: true as const, id, freedBytes: block.size }
      })
      .immediate()

    if (fileToRemove) {
      rmSync(fileToRemove, { force: true })
    }
    return result
  }

  commitBlock(params: {
    space: string
    id: string
    kind: BlockKind
    size: number
    tmpPath: string
    expectedPolicyVersion?: number
    reservedBytesForThisRequest: number
  }): {
    id: string
    kind: BlockKind
    size: number
    space: string
    created: boolean
    storedAt: number
    expiresAt: number | null
    policyVersion: number
    evictedBlocks: number
  } {
    if (!isValidKind(params.kind)) {
      throw new StoreError(400, 'invalid_kind', "x-folio-kind must be 'journal', 'snapshot', or 'blob'")
    }
    if (!isValidHex64(params.id)) {
      throw new StoreError(400, 'invalid_block_id', 'block id must be 64 lowercase hex characters')
    }

    const filesToUnlink: string[] = []
    let evictedCountNow = 0

    const result = this.db
      .transaction(() => {
        const now = this.now()
        const spaceRow = this.getRawSpace(params.space)
        if (!spaceRow) throw new StoreError(404, 'space_not_found', 'Space not found')
        if (spaceRow.status === 'suspended') {
          throw new StoreError(403, 'space_suspended', 'Space is currently suspended')
        }
        if (
          params.expectedPolicyVersion !== undefined &&
          spaceRow.policy_version !== params.expectedPolicyVersion
        ) {
          throw new StoreError(409, 'stale_policy_version', 'Client policy version does not match space policyVersion', {
            currentPolicyVersion: spaceRow.policy_version,
          })
        }
        if (!isModeKindAllowed(spaceRow.mode, params.kind)) {
          throw new StoreError(
            403,
            spaceRow.mode === 'peer' ? 'mode_disallows_storage' : 'mode_disallows_kind',
            `Space mode '${spaceRow.mode}' does not allow block kind '${params.kind}'`,
            { mode: spaceRow.mode, kind: params.kind },
          )
        }

        // First prune expired blocks in this space inside the transaction.
        const expiredUnlinks = this.pruneExpiredTx(spaceRow, now)
        filesToUnlink.push(...expiredUnlinks.files)
        evictedCountNow += expiredUnlinks.evictedBlocks

        // Refresh space row after pruning.
        const freshSpace = this.getRawSpace(params.space)!

        // Check idempotent re-upload (must not double count or refresh expiration!).
        const existing = this.db
          .query('SELECT seq, id, kind, size, created_at, expires_at FROM blocks WHERE space = ? AND id = ?')
          .get(params.space, params.id) as {
          seq: number
          id: string
          kind: BlockKind
          size: number
          created_at: number
          expires_at: number | null
        } | null

        if (existing) {
          if (existing.kind !== params.kind) {
            throw new StoreError(409, 'kind_conflict', 'Block already exists with a different kind', {
              existingKind: existing.kind,
              requestedKind: params.kind,
            })
          }
          return {
            id: existing.id,
            kind: existing.kind,
            size: existing.size,
            space: params.space,
            created: false,
            storedAt: existing.created_at,
            expiresAt: existing.expires_at,
            policyVersion: freshSpace.policy_version,
            evictedBlocks: evictedCountNow,
          }
        }

        if (params.size > freshSpace.max_batch_bytes) {
          throw new StoreError(413, 'batch_too_large', 'Block exceeds space maxBatchBytes limit', {
            size: params.size,
            maxBatchBytes: freshSpace.max_batch_bytes,
          })
        }

        const otherInFlight = Math.max(0, this.getInFlightBytes(params.space) - params.reservedBytesForThisRequest)

        if (freshSpace.mode === 'hosted') {
          if (freshSpace.used_bytes + otherInFlight + params.size > freshSpace.max_bytes) {
            throw new StoreError(507, 'quota_exceeded', 'Space storage quota exceeded', {
              usedBytes: freshSpace.used_bytes,
              maxBytes: freshSpace.max_bytes,
              requestedBytes: params.size,
            })
          }
        } else if (freshSpace.mode === 'journal') {
          if (otherInFlight + params.size > freshSpace.max_bytes) {
            throw new StoreError(507, 'quota_exceeded', 'Block cannot fit within space maxBytes limit', {
              usedBytes: freshSpace.used_bytes,
              maxBytes: freshSpace.max_bytes,
              requestedBytes: params.size,
            })
          }
          // Evict oldest complete blocks until used_bytes + otherInFlight + size <= max_bytes.
          let currentUsed = freshSpace.used_bytes
          if (currentUsed + otherInFlight + params.size > freshSpace.max_bytes) {
            const candidates = this.db
              .query('SELECT seq, id, size FROM blocks WHERE space = ? ORDER BY seq ASC')
              .all(params.space) as { seq: number; id: string; size: number }[]
            let evictedBytesDelta = 0
            let evictedBlocksDelta = 0
            let maxEvictedSeq = freshSpace.evicted_through_seq
            for (const c of candidates) {
              if (currentUsed + otherInFlight + params.size <= freshSpace.max_bytes) break
              this.db.run('DELETE FROM blocks WHERE space = ? AND id = ?', [params.space, c.id])
              filesToUnlink.push(this.blockFilePath(freshSpace.internal_id, c.id))
              currentUsed -= c.size
              evictedBytesDelta += c.size
              evictedBlocksDelta += 1
              if (c.seq > maxEvictedSeq) maxEvictedSeq = c.seq
            }
            if (evictedBlocksDelta > 0) {
              this.db.run(
                `UPDATE spaces
                 SET evicted_count = evicted_count + ?,
                     evicted_bytes = evicted_bytes + ?,
                     evicted_through_seq = MAX(evicted_through_seq, ?),
                     last_cleanup_at = ?,
                     updated_at = ?
                 WHERE space = ?`,
                [evictedBlocksDelta, evictedBytesDelta, maxEvictedSeq, now, now, params.space],
              )
              evictedCountNow += evictedBlocksDelta
            }
            if (currentUsed + otherInFlight + params.size > freshSpace.max_bytes) {
              throw new StoreError(507, 'quota_exceeded', 'Unable to free enough space within maxBytes', {
                usedBytes: currentUsed,
                maxBytes: freshSpace.max_bytes,
                requestedBytes: params.size,
              })
            }
          }
        }

        const finalPath = this.blockFilePath(freshSpace.internal_id, params.id)
        renameSync(params.tmpPath, finalPath)

        const expiresAt =
          freshSpace.mode === 'journal' && freshSpace.retention_ms !== null ? now + freshSpace.retention_ms : null

        this.db.run(
          'INSERT INTO blocks(space, id, kind, size, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
          [params.space, params.id, params.kind, params.size, now, expiresAt],
        )
        this.recomputeSpaceStatsTx(params.space)
        this.db.run('UPDATE spaces SET updated_at = ? WHERE space = ?', [now, params.space])

        return {
          id: params.id,
          kind: params.kind,
          size: params.size,
          space: params.space,
          created: true,
          storedAt: now,
          expiresAt,
          policyVersion: freshSpace.policy_version,
          evictedBlocks: evictedCountNow,
        }
      })
      .immediate()

    for (const f of filesToUnlink) {
      rmSync(f, { force: true })
    }

    return result
  }

  private pruneExpiredTx(
    spaceRow: RawSpaceRow,
    now: number,
  ): { evictedBlocks: number; evictedBytes: number; files: string[] } {
    const expired = this.db
      .query('SELECT seq, id, size FROM blocks WHERE space = ? AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY seq ASC')
      .all(spaceRow.space, now) as { seq: number; id: string; size: number }[]
    if (expired.length === 0) {
      return { evictedBlocks: 0, evictedBytes: 0, files: [] }
    }
    const files: string[] = []
    let evictedBytes = 0
    let maxSeq = spaceRow.evicted_through_seq
    for (const b of expired) {
      this.db.run('DELETE FROM blocks WHERE space = ? AND id = ?', [spaceRow.space, b.id])
      files.push(this.blockFilePath(spaceRow.internal_id, b.id))
      evictedBytes += b.size
      if (b.seq > maxSeq) maxSeq = b.seq
    }
    this.recomputeSpaceStatsTx(spaceRow.space)
    this.db.run(
      `UPDATE spaces
       SET evicted_count = evicted_count + ?,
           evicted_bytes = evicted_bytes + ?,
           evicted_through_seq = MAX(evicted_through_seq, ?),
           last_cleanup_at = ?,
           updated_at = ?
       WHERE space = ?`,
      [expired.length, evictedBytes, maxSeq, now, now, spaceRow.space],
    )
    return { evictedBlocks: expired.length, evictedBytes, files }
  }

  sweepExpiredForSpace(space: string): { evictedBlocks: number; evictedBytes: number } {
    const files: string[] = []
    const summary = this.db
      .transaction(() => {
        const row = this.getRawSpace(space)
        if (!row) return { evictedBlocks: 0, evictedBytes: 0 }
        const res = this.pruneExpiredTx(row, this.now())
        files.push(...res.files)
        return { evictedBlocks: res.evictedBlocks, evictedBytes: res.evictedBytes }
      })
      .immediate()

    for (const f of files) {
      rmSync(f, { force: true })
    }
    return summary
  }

  sweepExpired(): { evictedBlocks: number; evictedBytes: number } {
    if (this.closed) return { evictedBlocks: 0, evictedBytes: 0 }
    const now = this.now()
    const spaceNames = this.db
      .query('SELECT DISTINCT space FROM blocks WHERE expires_at IS NOT NULL AND expires_at <= ?')
      .all(now) as { space: string }[]
    let evictedBlocks = 0
    let evictedBytes = 0
    for (const { space } of spaceNames) {
      const r = this.sweepExpiredForSpace(space)
      evictedBlocks += r.evictedBlocks
      evictedBytes += r.evictedBytes
    }
    return { evictedBlocks, evictedBytes }
  }

  verifyBlockDiskSize(internalId: string, id: string): number | null {
    const p = this.blockFilePath(internalId, id)
    if (!existsSync(p)) return null
    return statSync(p).size
  }
}
