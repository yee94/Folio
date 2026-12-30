import { readFileSync } from 'node:fs'
import { createRequestHandler } from './http'
import { FolioStore, StoreError } from './store'
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  MAX_HARD_BLOCK_BYTES,
  type ServerHandle,
  type ServerOptions,
} from './types'
import { sha256Hex } from './validation'

export type {
  AdminSessionView,
  AuditRecord,
  BlockKind,
  BlockRecord,
  BlockSummary,
  CleanupMode,
  CreateSpaceInput,
  ServerHandle,
  ServerOptions,
  ServerOverview,
  SpaceMode,
  SpacePublicView,
  SpaceRecord,
  SpaceStatus,
  UpdateSpaceInput,
} from './types'
export { FolioStore, SERVER_VERSION, StoreError, toPublicSpaceView } from './store'

function formatDisplayUrl(host: string, port: number): string {
  if (host === '0.0.0.0') return `http://127.0.0.1:${port}`
  if (host === '::' || host === '[::]') return `http://[::1]:${port}`
  if (host.includes(':') && !host.startsWith('[')) return `http://[${host}]:${port}`
  return `http://${host}:${port}`
}

function normalizePort(port: number, label: string): number {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${label} must be an integer between 0 and 65535`)
  }
  return port
}

export function startServer(options: ServerOptions): ServerHandle {
  const host = options.host ?? DEFAULT_HOST
  const port = normalizePort(options.port, 'port')
  const trimmedAdminToken = typeof options.adminToken === 'string' ? options.adminToken.trim() : ''
  const adminTokenHash = trimmedAdminToken.length > 0 ? sha256Hex(trimmedAdminToken) : null

  const separateAdminListener = options.adminPort !== undefined
  if (separateAdminListener && adminTokenHash === null) {
    throw new Error('adminPort requires adminToken to be configured')
  }

  const store = new FolioStore(options.dir, {
    now: options.now,
    requireExistingIdentity: options.requireExistingIdentity,
  })

  let mainServer: ReturnType<typeof Bun.serve> | null = null
  let adminServer: ReturnType<typeof Bun.serve> | null = null
  let sweepTimer: ReturnType<typeof setInterval> | null = null

  try {
    const mainFetch = createRequestHandler({
      store,
      adminTokenHash,
      allowAdminRoutes: !separateAdminListener && adminTokenHash !== null,
      allowSyncRoutes: true,
    })

    mainServer = Bun.serve({
      hostname: host,
      port,
      maxRequestBodySize: MAX_HARD_BLOCK_BYTES + 1024 * 1024,
      fetch: mainFetch,
      error() {
        return new Response(JSON.stringify({ error: 'internal_error', message: 'Internal server error' }), {
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      },
    })

    let adminUrl: string | undefined
    if (separateAdminListener && options.adminPort !== undefined) {
      const adminHost = options.adminHost ?? DEFAULT_HOST
      const adminPort = normalizePort(options.adminPort, 'adminPort')
      const adminFetch = createRequestHandler({
        store,
        adminTokenHash,
        allowAdminRoutes: true,
        allowSyncRoutes: false,
      })
      adminServer = Bun.serve({
        hostname: adminHost,
        port: adminPort,
        maxRequestBodySize: 128 * 1024,
        fetch: adminFetch,
        error() {
          return new Response(JSON.stringify({ error: 'internal_error', message: 'Internal server error' }), {
            status: 500,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        },
      })
      adminUrl = formatDisplayUrl(adminHost, adminServer.port ?? adminPort)
    }

    const sweepIntervalMs = options.sweepIntervalMs ?? 60_000
    if (sweepIntervalMs > 0) {
      sweepTimer = setInterval(() => {
        try {
          store.sweepExpired()
        } catch {
          // Sweep errors are non-fatal; retried on next tick or request.
        }
      }, sweepIntervalMs)
      if (typeof sweepTimer === 'object' && 'unref' in sweepTimer && typeof sweepTimer.unref === 'function') {
        sweepTimer.unref()
      }
    }

    const actualPort = mainServer.port ?? port
    const url = formatDisplayUrl(host, actualPort)
    let stopped = false

    return {
      url,
      ...(adminUrl ? { adminUrl } : {}),
      instanceFingerprint: store.instanceFingerprint,
      stop(): void {
        if (stopped) return
        stopped = true
        if (sweepTimer !== null) {
          clearInterval(sweepTimer)
          sweepTimer = null
        }
        if (adminServer !== null) {
          adminServer.stop(true)
          adminServer = null
        }
        if (mainServer !== null) {
          mainServer.stop(true)
          mainServer = null
        }
        store.close()
      },
    }
  } catch (err) {
    if (sweepTimer !== null) clearInterval(sweepTimer)
    if (adminServer !== null) adminServer.stop(true)
    if (mainServer !== null) mainServer.stop(true)
    store.close()
    throw err
  }
}

function readTokenFile(filePath: string): string {
  const raw = readFileSync(filePath, 'utf8').trim()
  if (!raw) {
    throw new Error('FOLIO_ADMIN_TOKEN_FILE is empty')
  }
  return raw
}

function parseEnvPort(name: string, fallback?: number): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer port number`)
  }
  return Number(raw)
}

function runMain(): void {
  const dir = process.env.FOLIO_DIR || './data'
  const host = process.env.FOLIO_HOST || DEFAULT_HOST
  const port = parseEnvPort('FOLIO_PORT', DEFAULT_PORT)!
  const adminTokenFile = process.env.FOLIO_ADMIN_TOKEN_FILE
  const adminToken = adminTokenFile ? readTokenFile(adminTokenFile) : undefined
  const adminPort = parseEnvPort('FOLIO_ADMIN_PORT')
  const adminHost = process.env.FOLIO_ADMIN_HOST || DEFAULT_HOST
  const requireExistingIdentity = process.env.FOLIO_REQUIRE_EXISTING_IDENTITY === '1'

  const handle = startServer({
    dir,
    host,
    port,
    adminToken,
    adminPort,
    adminHost,
    requireExistingIdentity,
  })

  // Emit structured startup info without ever printing secrets.
  process.stdout.write(
    JSON.stringify({
      event: 'listening',
      url: handle.url,
      ...(handle.adminUrl ? { adminUrl: handle.adminUrl } : {}),
      adminEnabled: Boolean(adminToken),
      instanceFingerprint: handle.instanceFingerprint,
    }) + '\n',
  )

  const shutdown = () => {
    handle.stop()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (import.meta.main) {
  try {
    runMain()
  } catch (err) {
    const code = err instanceof StoreError ? err.code : 'startup_error'
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(JSON.stringify({ error: code, message }) + '\n')
    process.exit(1)
  }
}
