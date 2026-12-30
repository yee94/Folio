import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, openSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { FolioStore, SERVER_VERSION, StoreError, toPublicSpaceView } from './store'
import {
  MAX_HARD_BLOCK_BYTES,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type BlockKind,
} from './types'
import {
  canonicalJson,
  extractBearerToken,
  isModeKindAllowed,
  isSafePosInt,
  isValidHex64,
  isValidKind,
  sanitizeRequestId,
  sha256Hex,
  timingSafeHexEqual,
} from './validation'

const MAX_JSON_BODY_BYTES = 64 * 1024

export interface HttpHandlerOptions {
  store: FolioStore
  adminTokenHash: string | null
  allowAdminRoutes: boolean
  allowSyncRoutes: boolean
}

function baseHeaders(requestId: string): Record<string, string> {
  return {
    'x-request-id': requestId,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  }
}

function jsonResponse(status: number, body: unknown, requestId: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...baseHeaders(requestId),
      'content-type': 'application/json; charset=utf-8',
    },
  })
}

function errorResponse(status: number, code: string, message: string, requestId: string, extra?: Record<string, unknown>): Response {
  return jsonResponse(
    status,
    {
      error: code,
      message,
      requestId,
      ...(extra ?? {}),
    },
    requestId,
  )
}

function extractRawPathname(urlString: string): string {
  const schemeIdx = urlString.indexOf('://')
  let start = 0
  if (schemeIdx >= 0) {
    const slashAfterHost = urlString.indexOf('/', schemeIdx + 3)
    if (slashAfterHost < 0) return '/'
    start = slashAfterHost
  }
  const qIdx = urlString.indexOf('?', start)
  const hashIdx = urlString.indexOf('#', start)
  let end = urlString.length
  if (qIdx >= 0 && qIdx < end) end = qIdx
  if (hashIdx >= 0 && hashIdx < end) end = hashIdx
  return urlString.slice(start, end) || '/'
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  const clHeader = req.headers.get('content-length')
  if (clHeader !== null) {
    if (!/^\d+$/.test(clHeader)) {
      throw new StoreError(400, 'invalid_content_length', 'Invalid Content-Length header')
    }
    if (Number(clHeader) > MAX_JSON_BODY_BYTES) {
      throw new StoreError(413, 'payload_too_large', 'JSON payload exceeds maximum allowed size')
    }
  }
  if (!req.body) return {}
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_JSON_BODY_BYTES) {
        throw new StoreError(413, 'payload_too_large', 'JSON payload exceeds maximum allowed size')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (total === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new StoreError(400, 'invalid_json', 'Request body must be valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StoreError(400, 'invalid_json', 'Request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

function checkAdminProtocolVersion(req: Request): void {
  const raw = req.headers.get('x-folio-protocol-version') ?? req.headers.get('x-folio-admin-version')
  if (raw === null) return
  if (!/^\d+$/.test(raw) || Number(raw) !== PROTOCOL_VERSION) {
    throw new StoreError(426, 'incompatible_version', 'Unsupported Folio protocol version', {
      supportedProtocols: SUPPORTED_PROTOCOL_VERSIONS,
    })
  }
}

export function createRequestHandler(options: HttpHandlerOptions): (req: Request) => Promise<Response> {
  const { store, adminTokenHash, allowAdminRoutes, allowSyncRoutes } = options
  const adminEnabled = allowAdminRoutes && adminTokenHash !== null

  function authenticateAdmin(req: Request): string | null {
    if (!adminEnabled || !adminTokenHash) return null
    const token = extractBearerToken(req.headers.get('authorization'))
    if (!token) return null
    const incomingHash = sha256Hex(token)
    if (timingSafeHexEqual(incomingHash, adminTokenHash)) {
      return 'admin:root'
    }
    const session = store.verifyAdminSession(token)
    if (session) {
      return `admin:session:${session.id}`
    }
    return null
  }

  function requireAdmin(req: Request, requestId: string, action: string, space?: string | null): string {
    const actor = authenticateAdmin(req)
    if (!actor) {
      store.recordAudit({
        requestId,
        actor: 'anonymous',
        action,
        space: space ?? null,
        outcome: 'denied',
        detail: 'invalid_admin_credentials',
      })
      throw new StoreError(401, 'unauthorized', 'Valid admin bearer token required')
    }
    return actor
  }

  async function handlePutBlock(
    req: Request,
    space: string,
    blockId: string,
    requestId: string,
  ): Promise<Response> {
    const token = extractBearerToken(req.headers.get('authorization'))
    const spaceRecord = store.authenticateSpace(space, token)

    if (!isValidHex64(blockId)) {
      throw new StoreError(400, 'invalid_block_id', 'block id must be 64 lowercase hex characters')
    }

    const kindHeader = req.headers.get('x-folio-kind')
    if (!isValidKind(kindHeader)) {
      throw new StoreError(400, 'invalid_kind', "x-folio-kind header must be 'journal', 'snapshot', or 'blob'")
    }
    const kind: BlockKind = kindHeader

    const pvHeader = req.headers.get('x-folio-policy-version')
    let expectedPolicyVersion: number | undefined
    if (pvHeader !== null) {
      if (!/^\d+$/.test(pvHeader) || !isSafePosInt(Number(pvHeader))) {
        throw new StoreError(400, 'invalid_policy_version', 'x-folio-policy-version must be a positive integer')
      }
      expectedPolicyVersion = Number(pvHeader)
      if (expectedPolicyVersion !== spaceRecord.policyVersion) {
        throw new StoreError(409, 'stale_policy_version', 'Client policy version does not match space policyVersion', {
          currentPolicyVersion: spaceRecord.policyVersion,
        })
      }
    }

    if (!isModeKindAllowed(spaceRecord.mode, kind)) {
      throw new StoreError(
        403,
        spaceRecord.mode === 'peer' ? 'mode_disallows_storage' : 'mode_disallows_kind',
        `Space mode '${spaceRecord.mode}' does not allow block kind '${kind}'`,
        { mode: spaceRecord.mode, kind },
      )
    }

    const existing = store.getExistingBlock(space, blockId)

    const clHeader = req.headers.get('content-length')
    let declaredLength: number | null = null
    if (clHeader !== null) {
      if (!/^\d+$/.test(clHeader)) {
        throw new StoreError(400, 'invalid_content_length', 'Invalid Content-Length header')
      }
      declaredLength = Number(clHeader)
      if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) {
        throw new StoreError(400, 'invalid_content_length', 'Invalid Content-Length header')
      }
      if (existing) {
        if (declaredLength !== existing.size) {
          throw new StoreError(400, 'hash_mismatch', 'Payload does not match content-addressed block id')
        }
      } else {
        if (declaredLength > MAX_HARD_BLOCK_BYTES || declaredLength > spaceRecord.maxBatchBytes) {
          throw new StoreError(413, 'batch_too_large', 'Block exceeds space maxBatchBytes limit', {
            size: declaredLength,
            maxBatchBytes: spaceRecord.maxBatchBytes,
          })
        }
        const currentInFlight = store.getInFlightBytes(space)
        if (spaceRecord.mode === 'hosted' && spaceRecord.usedBytes + currentInFlight + declaredLength > spaceRecord.maxBytes) {
          throw new StoreError(507, 'quota_exceeded', 'Space storage quota exceeded', {
            usedBytes: spaceRecord.usedBytes,
            maxBytes: spaceRecord.maxBytes,
            requestedBytes: declaredLength,
          })
        }
        if (spaceRecord.mode === 'journal' && currentInFlight + declaredLength > spaceRecord.maxBytes) {
          throw new StoreError(507, 'quota_exceeded', 'Block exceeds space maxBytes limit', {
            usedBytes: spaceRecord.usedBytes,
            maxBytes: spaceRecord.maxBytes,
            requestedBytes: declaredLength,
          })
        }
      }
    }

    const tmpPath = join(store.spaceTmpDir(spaceRecord.internalId), `${randomUUID()}.tmp`)
    let fd: number | null = null
    let reserved = 0

    try {
      if (!existing && declaredLength !== null && declaredLength > 0) {
        const ok = store.reserveBytes(space, declaredLength, spaceRecord.mode, spaceRecord.maxBytes, spaceRecord.usedBytes)
        if (!ok) {
          throw new StoreError(507, 'quota_exceeded', 'Space storage quota exceeded under concurrent uploads', {
            usedBytes: spaceRecord.usedBytes,
            maxBytes: spaceRecord.maxBytes,
            requestedBytes: declaredLength,
          })
        }
        reserved = declaredLength
      }

      fd = openSync(tmpPath, 'wx', 0o600)
      const hasher = createHash('sha256')
      let received = 0
      const hardBatchCeiling = existing ? existing.size : Math.min(spaceRecord.maxBatchBytes, MAX_HARD_BLOCK_BYTES)

      if (req.body) {
        const reader = req.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue

            const nextTotal = received + value.byteLength
            if (existing && nextTotal > existing.size) {
              throw new StoreError(400, 'hash_mismatch', 'Payload does not match content-addressed block id')
            }
            if (!existing && nextTotal > hardBatchCeiling) {
              throw new StoreError(413, 'batch_too_large', 'Block exceeds space maxBatchBytes limit', {
                maxBatchBytes: spaceRecord.maxBatchBytes,
              })
            }
            if (!existing && nextTotal > reserved) {
              const extra = nextTotal - reserved
              const ok = store.reserveBytes(space, extra, spaceRecord.mode, spaceRecord.maxBytes, spaceRecord.usedBytes)
              if (!ok) {
                throw new StoreError(507, 'quota_exceeded', 'Space storage quota exceeded', {
                  usedBytes: spaceRecord.usedBytes,
                  maxBytes: spaceRecord.maxBytes,
                })
              }
              reserved += extra
            }

            hasher.update(value)
            writeSync(fd, value)
            received = nextTotal
          }
        } finally {
          reader.releaseLock()
        }
      }

      fsyncSync(fd)
      closeSync(fd)
      fd = null

      const actualHash = hasher.digest('hex')
      if (actualHash !== blockId) {
        throw new StoreError(400, 'hash_mismatch', 'SHA-256 of payload bytes does not match block id')
      }

      const committed = store.commitBlock({
        space,
        id: blockId,
        kind,
        size: received,
        tmpPath,
        expectedPolicyVersion,
        reservedBytesForThisRequest: reserved,
      })

      return jsonResponse(committed.created ? 201 : 200, committed, requestId)
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close error on cleanup path.
        }
      }
      rmSync(tmpPath, { force: true })
      store.releaseBytes(space, reserved)
    }
  }

  return async function handleRequest(req: Request): Promise<Response> {
    const requestId = sanitizeRequestId(req.headers.get('x-request-id'))
    const method = req.method.toUpperCase()
    const rawPath = extractRawPathname(req.url)

    try {
      // Reject path traversal or percent-encoded path tricks early.
      if (rawPath.includes('..') || rawPath.includes('%')) {
        return errorResponse(400, 'invalid_path', 'Malformed request path', requestId)
      }

      // Health, readiness, and public capability endpoints.
      if (rawPath === '/healthz') {
        if (method !== 'GET') return errorResponse(405, 'method_not_allowed', 'Use GET for /healthz', requestId)
        return jsonResponse(200, { ok: true, status: 'alive' }, requestId)
      }

      if (rawPath === '/readyz') {
        if (method !== 'GET') return errorResponse(405, 'method_not_allowed', 'Use GET for /readyz', requestId)
        if (!store.isReady()) {
          return errorResponse(503, 'not_ready', 'Server storage is not ready', requestId)
        }
        return jsonResponse(
          200,
          {
            ok: true,
            ready: true,
            instanceFingerprint: store.instanceFingerprint,
            protocolVersion: PROTOCOL_VERSION,
            supportedProtocols: SUPPORTED_PROTOCOL_VERSIONS,
            modes: ['hosted', 'journal', 'peer'],
          },
          requestId,
        )
      }

      if (rawPath === '/v1/info') {
        if (method !== 'GET') return errorResponse(405, 'method_not_allowed', 'Use GET for /v1/info', requestId)
        return jsonResponse(
          200,
          {
            instanceFingerprint: store.instanceFingerprint,
            version: SERVER_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            supportedProtocols: SUPPORTED_PROTOCOL_VERSIONS,
            modes: ['hosted', 'journal', 'peer'],
          },
          requestId,
        )
      }

      const segments = rawPath.split('/').filter(Boolean)

      // Admin API namespace: /v1/admin/*
      if (segments[0] === 'v1' && segments[1] === 'admin') {
        if (!adminEnabled) {
          return errorResponse(404, 'not_found', 'Not found', requestId)
        }

        if (segments.length === 3 && segments[2] === 'overview') {
          if (method !== 'GET') return errorResponse(405, 'method_not_allowed', 'Use GET', requestId)
          requireAdmin(req, requestId, 'admin.overview')
          return jsonResponse(200, store.getOverview(), requestId)
        }

        if (segments.length === 3 && segments[2] === 'audit') {
          if (method !== 'GET') return errorResponse(405, 'method_not_allowed', 'Use GET', requestId)
          requireAdmin(req, requestId, 'admin.audit')
          const url = new URL(req.url)
          const limitRaw = url.searchParams.get('limit')
          const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined
          const entries = store.queryAudit({
            space: url.searchParams.get('space') ?? undefined,
            action: url.searchParams.get('action') ?? undefined,
            requestId: url.searchParams.get('requestId') ?? undefined,
            outcome: url.searchParams.get('outcome') ?? undefined,
            limit,
          })
          return jsonResponse(200, { entries }, requestId)
        }

        if (segments.length === 3 && segments[2] === 'sessions') {
          if (method === 'GET') {
            requireAdmin(req, requestId, 'admin.session.list')
            return jsonResponse(200, { sessions: store.listAdminSessions() }, requestId)
          }
          if (method === 'POST') {
            const actor = requireAdmin(req, requestId, 'admin.session.create')
            checkAdminProtocolVersion(req)
            const body = await readJsonBody(req)
            const ttlMs = body.ttlMs as number | undefined
            const created = store.createAdminSession(ttlMs)
            store.recordAudit({
              requestId,
              actor,
              action: 'admin.session.create',
              outcome: 'ok',
              detail: `session=${created.session.id}`,
            })
            return jsonResponse(
              201,
              {
                id: created.session.id,
                token: created.token,
                createdAt: created.session.createdAt,
                expiresAt: created.session.expiresAt,
              },
              requestId,
            )
          }
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', requestId)
        }

        if (segments.length === 4 && segments[2] === 'sessions') {
          if (method !== 'DELETE') return errorResponse(405, 'method_not_allowed', 'Use DELETE', requestId)
          const actor = requireAdmin(req, requestId, 'admin.session.revoke')
          checkAdminProtocolVersion(req)
          const sessionId = segments[3]
          const revoked = store.revokeAdminSession(sessionId)
          if (!revoked) {
            return errorResponse(404, 'session_not_found', 'Admin session not found or already revoked', requestId)
          }
          store.recordAudit({
            requestId,
            actor,
            action: 'admin.session.revoke',
            outcome: 'ok',
            detail: `session=${sessionId}`,
          })
          return jsonResponse(200, { revoked: true, id: sessionId }, requestId)
        }

        if (segments.length === 3 && segments[2] === 'gc') {
          if (method !== 'POST') return errorResponse(405, 'method_not_allowed', 'Use POST', requestId)
          const actor = requireAdmin(req, requestId, 'admin.gc')
          checkAdminProtocolVersion(req)
          const swept = store.sweepExpired()
          store.recordAudit({
            requestId,
            actor,
            action: 'admin.gc',
            outcome: 'ok',
            detail: `evictedBlocks=${swept.evictedBlocks},evictedBytes=${swept.evictedBytes}`,
          })
          return jsonResponse(200, swept, requestId)
        }

        return errorResponse(404, 'not_found', 'Not found', requestId)
      }

      // Space routes: /v1/spaces...
      if (segments[0] === 'v1' && segments[1] === 'spaces') {
        // /v1/spaces (admin only)
        if (segments.length === 2) {
          if (!adminEnabled) {
            return errorResponse(404, 'not_found', 'Not found', requestId)
          }
          if (method === 'GET') {
            requireAdmin(req, requestId, 'space.list')
            return jsonResponse(200, { spaces: store.listSpaces().map(toPublicSpaceView) }, requestId)
          }
          if (method === 'POST') {
            const actor = requireAdmin(req, requestId, 'space.create')
            checkAdminProtocolVersion(req)
            const body = await readJsonBody(req)
            const idemKey = req.headers.get('idempotency-key')
            const reqHash = idemKey ? sha256Hex(`POST:/v1/spaces:${canonicalJson(body)}`) : null
            if (idemKey && reqHash) {
              const hit = store.checkIdempotency(idemKey, reqHash)
              if (hit.hit) return jsonResponse(hit.statusCode, hit.body, requestId)
            }

            const result = store.createSpace({
              space: body.space as string,
              tokenHash: body.tokenHash as string,
              mode: body.mode as 'hosted' | 'journal' | 'peer',
              maxBytes: body.maxBytes as number,
              retentionMs: body.retentionMs as number | undefined,
              maxBatchBytes: body.maxBatchBytes as number | undefined,
              tenant: body.tenant as string | undefined,
            })

            const payload = {
              ...toPublicSpaceView(result.record),
              created: result.created,
            }
            const status = result.created ? 201 : 200
            if (idemKey && reqHash) {
              store.saveIdempotency(idemKey, reqHash, status, payload)
            }
            store.recordAudit({
              requestId,
              actor,
              action: 'space.create',
              space: result.record.space,
              outcome: 'ok',
              detail: `mode=${result.record.mode},maxBytes=${result.record.maxBytes},created=${result.created}`,
            })
            return jsonResponse(status, payload, requestId)
          }
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', requestId)
        }

        const space = segments[2]

        // /v1/spaces/{space} (admin only)
        if (segments.length === 3) {
          if (!adminEnabled) {
            return errorResponse(404, 'not_found', 'Not found', requestId)
          }
          if (method === 'GET') {
            requireAdmin(req, requestId, 'space.get', space)
            return jsonResponse(200, toPublicSpaceView(store.getSpace(space)), requestId)
          }
          if (method === 'PATCH') {
            const actor = requireAdmin(req, requestId, 'space.update', space)
            checkAdminProtocolVersion(req)
            const body = await readJsonBody(req)
            const idemKey = req.headers.get('idempotency-key')
            const reqHash = idemKey ? sha256Hex(`PATCH:/v1/spaces/${space}:${canonicalJson(body)}`) : null
            if (idemKey && reqHash) {
              const hit = store.checkIdempotency(idemKey, reqHash)
              if (hit.hit) return jsonResponse(hit.statusCode, hit.body, requestId)
            }
            const updated = store.updateSpace(space, {
              mode: body.mode as 'hosted' | 'journal' | 'peer' | undefined,
              maxBytes: body.maxBytes as number | undefined,
              retentionMs: body.retentionMs as number | undefined,
              maxBatchBytes: body.maxBatchBytes as number | undefined,
              status: body.status as 'active' | 'suspended' | undefined,
              tokenHash: body.tokenHash as string | undefined,
              expectedPolicyVersion: body.expectedPolicyVersion as number | undefined,
              purge: body.purge as boolean | undefined,
            })
            const payload = {
              ...toPublicSpaceView(updated.record),
              purgedBlocks: updated.purgedBlocks,
              purgedBytes: updated.purgedBytes,
            }
            if (idemKey && reqHash) {
              store.saveIdempotency(idemKey, reqHash, 200, payload)
            }
            store.recordAudit({
              requestId,
              actor,
              action: 'space.update',
              space: updated.record.space,
              outcome: 'ok',
              detail: `mode=${updated.record.mode},status=${updated.record.status},maxBytes=${updated.record.maxBytes},policyVersion=${updated.record.policyVersion}`,
            })
            return jsonResponse(200, payload, requestId)
          }
          if (method === 'DELETE') {
            const actor = requireAdmin(req, requestId, 'space.delete', space)
            checkAdminProtocolVersion(req)
            const deleted = store.deleteSpace(space)
            store.recordAudit({
              requestId,
              actor,
              action: 'space.delete',
              space,
              outcome: 'ok',
              detail: `freedBytes=${deleted.freedBytes},deletedBlocks=${deleted.deletedBlocks}`,
            })
            return jsonResponse(
              200,
              {
                deleted: true,
                space,
                freedBytes: deleted.freedBytes,
                deletedBlocks: deleted.deletedBlocks,
              },
              requestId,
            )
          }
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', requestId)
        }

        // /v1/spaces/{space}/purge (admin only)
        if (segments.length === 4 && segments[3] === 'purge') {
          if (!adminEnabled) {
            return errorResponse(404, 'not_found', 'Not found', requestId)
          }
          if (method !== 'POST') return errorResponse(405, 'method_not_allowed', 'Use POST', requestId)
          const actor = requireAdmin(req, requestId, 'space.purge', space)
          checkAdminProtocolVersion(req)
          const body = await readJsonBody(req)
          const filter = (body.filter ?? 'all') as 'all' | 'disallowed' | 'expired'
          if (filter !== 'all' && filter !== 'disallowed' && filter !== 'expired') {
            throw new StoreError(400, 'invalid_filter', "filter must be 'all', 'disallowed', or 'expired'")
          }
          const purged = store.executePurge(space, filter)
          store.recordAudit({
            requestId,
            actor,
            action: 'space.purge',
            space,
            outcome: 'ok',
            detail: `filter=${filter},purgedBlocks=${purged.purgedBlocks},purgedBytes=${purged.purgedBytes}`,
          })
          return jsonResponse(
            200,
            {
              space,
              filter,
              purgedBlocks: purged.purgedBlocks,
              purgedBytes: purged.purgedBytes,
              usedBytes: purged.record.usedBytes,
              blockCount: purged.record.blockCount,
              lastCleanupAt: purged.record.lastCleanupAt,
            },
            requestId,
          )
        }

        // Sync / space-bearer endpoints below.
        if (!allowSyncRoutes) {
          return errorResponse(404, 'not_found', 'Not found', requestId)
        }

        // /v1/spaces/{space}/status (space bearer)
        if (segments.length === 4 && segments[3] === 'status') {
          if (method !== 'GET') return errorResponse(405, 'method_not_allowed', 'Use GET', requestId)
          const token = extractBearerToken(req.headers.get('authorization'))
          store.authenticateSpace(space, token)
          const view = toPublicSpaceView(store.getSpace(space))
          return jsonResponse(
            200,
            {
              ...view,
              instanceFingerprint: store.instanceFingerprint,
            },
            requestId,
          )
        }

        // /v1/spaces/{space}/blocks
        if (segments.length === 4 && segments[3] === 'blocks') {
          if (method === 'GET') {
            const token = extractBearerToken(req.headers.get('authorization'))
            store.authenticateSpace(space, token)
            const blocks = store.listBlocks(space)
            return jsonResponse(200, { blocks }, requestId)
          }
          if (method === 'DELETE') {
            const token = extractBearerToken(req.headers.get('authorization'))
            store.authenticateSpace(space, token)
            const url = new URL(req.url)
            const filter = (url.searchParams.get('filter') ?? 'all') as 'all' | 'disallowed' | 'expired'
            if (filter !== 'all' && filter !== 'disallowed' && filter !== 'expired') {
              throw new StoreError(400, 'invalid_filter', "filter must be 'all', 'disallowed', or 'expired'")
            }
            const purged = store.executePurge(space, filter)
            return jsonResponse(
              200,
              {
                space,
                filter,
                purgedBlocks: purged.purgedBlocks,
                purgedBytes: purged.purgedBytes,
                usedBytes: purged.record.usedBytes,
                blockCount: purged.record.blockCount,
              },
              requestId,
            )
          }
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', requestId)
        }

        // /v1/spaces/{space}/blocks/{id}
        if (segments.length === 5 && segments[3] === 'blocks') {
          const blockId = segments[4]
          if (method === 'PUT') {
            return await handlePutBlock(req, space, blockId, requestId)
          }
          if (method === 'GET') {
            const token = extractBearerToken(req.headers.get('authorization'))
            store.authenticateSpace(space, token)
            const block = store.getBlockForRead(space, blockId)
            return new Response(Bun.file(block.filePath), {
              status: 200,
              headers: {
                ...baseHeaders(requestId),
                'content-type': 'application/octet-stream',
                'content-length': String(block.size),
                'x-folio-kind': block.kind,
                'x-folio-block-id': blockId,
                etag: `"${blockId}"`,
                'cache-control': 'private, no-store',
              },
            })
          }
          if (method === 'DELETE') {
            const token = extractBearerToken(req.headers.get('authorization'))
            let isAdmin = false
            try {
              store.authenticateSpace(space, token)
            } catch (err) {
              if (adminEnabled && authenticateAdmin(req)) {
                isAdmin = true
              } else {
                throw err
              }
            }
            const deleted = store.deleteBlock(space, blockId)
            if (isAdmin) {
              store.recordAudit({
                requestId,
                actor: authenticateAdmin(req) ?? 'admin',
                action: 'block.delete',
                space,
                outcome: 'ok',
                detail: `freedBytes=${deleted.freedBytes}`,
              })
            }
            return jsonResponse(200, deleted, requestId)
          }
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', requestId)
        }
      }

      return errorResponse(404, 'not_found', 'Not found', requestId)
    } catch (err) {
      if (err instanceof StoreError) {
        return errorResponse(err.status, err.code, err.message, requestId, err.extra)
      }
      return errorResponse(500, 'internal_error', 'Internal server error', requestId)
    }
  }
}
