import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { FolioStore, StoreError, toPublicSpaceView } from './store'
import { PROTOCOL_VERSION, type SpaceMode, type SpaceStatus } from './types'
import { isValidHex64, isValidSpaceId, sha256Hex } from './validation'

interface ParsedArgs {
  positionals: string[]
  flags: Record<string, string | boolean>
}

const FORBIDDEN_SECRET_FLAGS = new Set(['admin-token', 'token', 'secret', 'password'])

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eqIdx = arg.indexOf('=')
    let key: string
    let val: string | boolean
    if (eqIdx > 2) {
      key = arg.slice(2, eqIdx)
      val = arg.slice(eqIdx + 1)
    } else {
      key = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        val = next
        i += 1
      } else {
        val = true
      }
    }
    if (FORBIDDEN_SECRET_FLAGS.has(key)) {
      throw new StoreError(
        400,
        'secret_cli_arg_forbidden',
        `Passing --${key} on command line is forbidden; use --admin-token-file, --admin-token-stdin, --token-hash, or --generate-token-out`,
      )
    }
    flags[key] = val
  }
  return { positionals, flags }
}

function getStringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name]
  if (v === undefined) return undefined
  if (typeof v !== 'string' || !v.length) {
    throw new StoreError(400, 'invalid_flag', `--${name} requires a value`)
  }
  return v
}

function getIntFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const raw = getStringFlag(flags, name)
  if (raw === undefined) return undefined
  if (!/^\d+$/.test(raw)) {
    throw new StoreError(400, 'invalid_flag', `--${name} must be a non-negative integer`)
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) {
    throw new StoreError(400, 'invalid_flag', `--${name} must be a safe integer`)
  }
  return n
}

function resolveAdminToken(flags: Record<string, string | boolean>): string {
  const fileFlag = getStringFlag(flags, 'admin-token-file') ?? process.env.FOLIO_ADMIN_TOKEN_FILE
  if (flags['admin-token-stdin'] === true) {
    const stdinText = readFileSync(0, 'utf8').trim()
    if (!stdinText) throw new StoreError(400, 'missing_admin_token', 'Empty admin token on stdin')
    return stdinText
  }
  if (fileFlag) {
    const content = readFileSync(fileFlag, 'utf8').trim()
    if (!content) throw new StoreError(400, 'missing_admin_token', 'Admin token file is empty')
    return content
  }
  throw new StoreError(400, 'missing_admin_token', 'Provide --admin-token-file, FOLIO_ADMIN_TOKEN_FILE, or --admin-token-stdin')
}

function resolveTokenHash(flags: Record<string, string | boolean>, required: boolean): { tokenHash?: string; tokenOut?: string } {
  const directHash = getStringFlag(flags, 'token-hash')
  const hashFile = getStringFlag(flags, 'token-hash-file')
  const genOut = getStringFlag(flags, 'generate-token-out')

  const count = [directHash, hashFile, genOut].filter(Boolean).length
  if (count > 1) {
    throw new StoreError(400, 'conflicting_flags', 'Specify only one of --token-hash, --token-hash-file, or --generate-token-out')
  }
  if (directHash) {
    if (!isValidHex64(directHash)) throw new StoreError(400, 'invalid_token_hash', '--token-hash must be 64 lowercase hex chars')
    return { tokenHash: directHash }
  }
  if (hashFile) {
    const h = readFileSync(hashFile, 'utf8').trim()
    if (!isValidHex64(h)) throw new StoreError(400, 'invalid_token_hash', 'Token hash file must contain 64 lowercase hex chars')
    return { tokenHash: h }
  }
  if (genOut) {
    const token = randomBytes(32).toString('hex')
    writeFileSync(genOut, token + '\n', { mode: 0o600, flag: 'wx' })
    return { tokenHash: sha256Hex(token), tokenOut: genOut }
  }
  if (required) {
    throw new StoreError(400, 'missing_token_hash', 'Provide --token-hash, --token-hash-file, or --generate-token-out')
  }
  return {}
}

async function callRemote(
  baseUrl: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<unknown> {
  const normalizedBase = baseUrl.replace(/\/+$/, '')
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'x-folio-protocol-version': String(PROTOCOL_VERSION),
    'x-request-id': randomUUID(),
  }
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey
  if (body !== undefined) headers['content-type'] = 'application/json'

  const res = await fetch(`${normalizedBase}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const data = (await res.json()) as Record<string, unknown>
  if (!res.ok) {
    throw new StoreError(res.status, String(data.error ?? 'remote_error'), String(data.message ?? data.error ?? 'Request failed'))
  }
  return data
}

export async function runCli(argv: string[]): Promise<unknown> {
  const { positionals, flags } = parseArgs(argv)
  const [cmd, sub] = positionals
  const url = getStringFlag(flags, 'url')
  const dir = getStringFlag(flags, 'dir') ?? process.env.FOLIO_DIR

  if (!cmd || cmd === 'help' || flags.help === true) {
    return {
      usage: [
        'bun server/cli.ts init --dir <dir>',
        'bun server/cli.ts overview (--dir <dir> | --url <url> --admin-token-file <path>)',
        'bun server/cli.ts space create --space <id> --mode <hosted|journal|peer> --max-bytes <n> (--token-hash <hex> | --generate-token-out <file>) [--retention-ms <ms>] [--max-batch-bytes <n>] [--tenant <id>]',
        'bun server/cli.ts space list',
        'bun server/cli.ts space get --space <id>',
        'bun server/cli.ts space update --space <id> [--mode ...] [--max-bytes <n>] [--status active|suspended] [--retention-ms <ms>] [--max-batch-bytes <n>] [--token-hash <hex>] [--expected-policy-version <n>] [--purge]',
        'bun server/cli.ts space delete --space <id>',
        'bun server/cli.ts space purge --space <id> [--filter all|disallowed|expired]',
        'bun server/cli.ts audit [--space <id>] [--action <name>] [--request-id <id>] [--limit <n>]',
        'bun server/cli.ts gc',
      ],
    }
  }

  // Remote HTTP Admin API mode
  if (url) {
    const adminToken = resolveAdminToken(flags)
    const idemKey = getStringFlag(flags, 'idempotency-key')

    if (cmd === 'overview') {
      return await callRemote(url, adminToken, 'GET', '/v1/admin/overview')
    }
    if (cmd === 'gc') {
      return await callRemote(url, adminToken, 'POST', '/v1/admin/gc', {})
    }
    if (cmd === 'audit') {
      const qs = new URLSearchParams()
      const space = getStringFlag(flags, 'space')
      const action = getStringFlag(flags, 'action')
      const requestId = getStringFlag(flags, 'request-id')
      const limit = getIntFlag(flags, 'limit')
      if (space) qs.set('space', space)
      if (action) qs.set('action', action)
      if (requestId) qs.set('requestId', requestId)
      if (limit !== undefined) qs.set('limit', String(limit))
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return await callRemote(url, adminToken, 'GET', `/v1/admin/audit${suffix}`)
    }
    if (cmd === 'space') {
      if (sub === 'list') {
        return await callRemote(url, adminToken, 'GET', '/v1/spaces')
      }
      if (sub === 'get') {
        const space = getStringFlag(flags, 'space')
        if (!space) throw new StoreError(400, 'missing_space', '--space is required')
        if (!isValidSpaceId(space)) throw new StoreError(400, 'invalid_space', 'space must match ^[A-Za-z0-9_-]{1,96}$')
        return await callRemote(url, adminToken, 'GET', `/v1/spaces/${space}`)
      }
      if (sub === 'create') {
        const space = getStringFlag(flags, 'space')
        const mode = getStringFlag(flags, 'mode') as SpaceMode | undefined
        const maxBytes = getIntFlag(flags, 'max-bytes')
        if (!space || !mode || maxBytes === undefined) {
          throw new StoreError(400, 'missing_arguments', '--space, --mode, and --max-bytes are required')
        }
        const { tokenHash, tokenOut } = resolveTokenHash(flags, true)
        const payload = {
          space,
          tokenHash,
          mode,
          maxBytes,
          retentionMs: getIntFlag(flags, 'retention-ms'),
          maxBatchBytes: getIntFlag(flags, 'max-batch-bytes'),
          tenant: getStringFlag(flags, 'tenant'),
        }
        const res = (await callRemote(url, adminToken, 'POST', '/v1/spaces', payload, idemKey)) as Record<string, unknown>
        return tokenOut ? { ...res, tokenFile: tokenOut } : res
      }
      if (sub === 'update') {
        const space = getStringFlag(flags, 'space')
        if (!space) throw new StoreError(400, 'missing_space', '--space is required')
        if (!isValidSpaceId(space)) throw new StoreError(400, 'invalid_space', 'space must match ^[A-Za-z0-9_-]{1,96}$')
        const { tokenHash, tokenOut } = resolveTokenHash(flags, false)
        const payload = {
          mode: getStringFlag(flags, 'mode') as SpaceMode | undefined,
          maxBytes: getIntFlag(flags, 'max-bytes'),
          retentionMs: getIntFlag(flags, 'retention-ms'),
          maxBatchBytes: getIntFlag(flags, 'max-batch-bytes'),
          status: getStringFlag(flags, 'status') as SpaceStatus | undefined,
          tokenHash,
          expectedPolicyVersion: getIntFlag(flags, 'expected-policy-version'),
          purge: flags.purge === true ? true : undefined,
        }
        const res = (await callRemote(url, adminToken, 'PATCH', `/v1/spaces/${space}`, payload, idemKey)) as Record<string, unknown>
        return tokenOut ? { ...res, tokenFile: tokenOut } : res
      }
      if (sub === 'delete') {
        const space = getStringFlag(flags, 'space')
        if (!space) throw new StoreError(400, 'missing_space', '--space is required')
        if (!isValidSpaceId(space)) throw new StoreError(400, 'invalid_space', 'space must match ^[A-Za-z0-9_-]{1,96}$')
        return await callRemote(url, adminToken, 'DELETE', `/v1/spaces/${space}`)
      }
      if (sub === 'purge') {
        const space = getStringFlag(flags, 'space')
        if (!space) throw new StoreError(400, 'missing_space', '--space is required')
        if (!isValidSpaceId(space)) throw new StoreError(400, 'invalid_space', 'space must match ^[A-Za-z0-9_-]{1,96}$')
        const filter = getStringFlag(flags, 'filter') ?? 'all'
        return await callRemote(url, adminToken, 'POST', `/v1/spaces/${space}/purge`, { filter })
      }
    }
    throw new StoreError(400, 'unknown_command', `Unknown command: ${positionals.join(' ')}`)
  }

  // Local direct storage admin mode (--dir or FOLIO_DIR)
  if (!dir) {
    throw new StoreError(400, 'missing_target', 'Specify --dir <dir> (or FOLIO_DIR) or --url <url>')
  }

  const store = new FolioStore(dir)
  const requestId = randomUUID()
  try {
    if (cmd === 'init') {
      return {
        instanceId: store.instanceId,
        instanceFingerprint: store.instanceFingerprint,
        ready: store.isReady(),
      }
    }
    if (cmd === 'overview') {
      return store.getOverview()
    }
    if (cmd === 'gc') {
      const swept = store.sweepExpired()
      store.recordAudit({
        requestId,
        actor: 'cli:local',
        action: 'admin.gc',
        outcome: 'ok',
        detail: `evictedBlocks=${swept.evictedBlocks},evictedBytes=${swept.evictedBytes}`,
      })
      return swept
    }
    if (cmd === 'audit') {
      return {
        entries: store.queryAudit({
          space: getStringFlag(flags, 'space'),
          action: getStringFlag(flags, 'action'),
          requestId: getStringFlag(flags, 'request-id'),
          limit: getIntFlag(flags, 'limit'),
        }),
      }
    }
    if (cmd === 'space') {
      if (sub === 'list') {
        return { spaces: store.listSpaces().map(toPublicSpaceView) }
      }
      if (sub === 'get') {
        const space = getStringFlag(flags, 'space')
        if (!space) throw new StoreError(400, 'missing_space', '--space is required')
        return toPublicSpaceView(store.getSpace(space))
      }
      if (sub === 'create') {
        const space = getStringFlag(flags, 'space')
        const mode = getStringFlag(flags, 'mode') as SpaceMode | undefined
        const maxBytes = getIntFlag(flags, 'max-bytes')
        if (!space || !mode || maxBytes === undefined) {
          throw new StoreError(400, 'missing_arguments', '--space, --mode, and --max-bytes are required')
        }
        const { tokenHash, tokenOut } = resolveTokenHash(flags, true)
        const res = store.createSpace({
          space,
          tokenHash: tokenHash!,
          mode,
          maxBytes,
          retentionMs: getIntFlag(flags, 'retention-ms'),
          maxBatchBytes: getIntFlag(flags, 'max-batch-bytes'),
          tenant: getStringFlag(flags, 'tenant'),
        })
        store.recordAudit({
          requestId,
          actor: 'cli:local',
          action: 'space.create',
          space: res.record.space,
          outcome: 'ok',
          detail: `mode=${res.record.mode},maxBytes=${res.record.maxBytes},created=${res.created}`,
        })
        return {
          ...toPublicSpaceView(res.record),
          created: res.created,
          ...(tokenOut ? { tokenFile: tokenOut } : {}),
        }
      }
      if (sub === 'update') {
        const space = getStringFlag(flags, 'space')
        if (!space) throw new StoreError(400, 'missing_space', '--space is required')
        const { tokenHash, tokenOut } = resolveTokenHash(flags, false)
        const updated = store.updateSpace(space, {
          mode: getStringFlag(flags, 'mode') as SpaceMode | undefined,
          maxBytes: getIntFlag(flags, 'max-bytes'),
          retentionMs: getIntFlag(flags, 'retention-ms'),
          maxBatchBytes: getIntFlag(flags, 'max-batch-bytes'),
          status: getStringFlag(flags, 'status') as SpaceStatus | undefined,
          tokenHash,
          expectedPolicyVersion: getIntFlag(flags, 'expected-policy-version'),
          purge: flags.purge === true ? true : undefined,
        })
        store.recordAudit({
          requestId,
          actor: 'cli:local',
          action: 'space.update',
          space: updated.record.space,
          outcome: 'ok',
          detail: `mode=${updated.record.mode},status=${updated.record.status},maxBytes=${updated.record.maxBytes},policyVersion=${updated.record.policyVersion}`,
        })
        return {
          ...toPublicSpaceView(updated.record),
          purgedBlocks: updated.purgedBlocks,
          purgedBytes: updated.purgedBytes,
          ...(tokenOut ? { tokenFile: tokenOut } : {}),
        }
      }
      if (sub === 'delete') {
        const space = getStringFlag(flags, 'space')
        if (!space) throw new StoreError(400, 'missing_space', '--space is required')
        const deleted = store.deleteSpace(space)
        store.recordAudit({
          requestId,
          actor: 'cli:local',
          action: 'space.delete',
          space,
          outcome: 'ok',
          detail: `freedBytes=${deleted.freedBytes},deletedBlocks=${deleted.deletedBlocks}`,
        })
        return {
          deleted: true,
          space,
          freedBytes: deleted.freedBytes,
          deletedBlocks: deleted.deletedBlocks,
        }
      }
      if (sub === 'purge') {
        const space = getStringFlag(flags, 'space')
        if (!space) throw new StoreError(400, 'missing_space', '--space is required')
        const filter = (getStringFlag(flags, 'filter') ?? 'all') as 'all' | 'disallowed' | 'expired'
        if (filter !== 'all' && filter !== 'disallowed' && filter !== 'expired') {
          throw new StoreError(400, 'invalid_filter', "filter must be 'all', 'disallowed', or 'expired'")
        }
        const purged = store.executePurge(space, filter)
        store.recordAudit({
          requestId,
          actor: 'cli:local',
          action: 'space.purge',
          space,
          outcome: 'ok',
          detail: `filter=${filter},purgedBlocks=${purged.purgedBlocks},purgedBytes=${purged.purgedBytes}`,
        })
        return {
          space,
          filter,
          purgedBlocks: purged.purgedBlocks,
          purgedBytes: purged.purgedBytes,
          usedBytes: purged.record.usedBytes,
          blockCount: purged.record.blockCount,
          lastCleanupAt: purged.record.lastCleanupAt,
        }
      }
    }
    throw new StoreError(400, 'unknown_command', `Unknown command: ${positionals.join(' ')}`)
  } finally {
    store.close()
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((result) => {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    })
    .catch((err) => {
      const code = err instanceof StoreError ? err.code : 'cli_error'
      const message = err instanceof Error ? err.message : String(err)
      process.stderr.write(JSON.stringify({ error: code, message }) + '\n')
      process.exit(1)
    })
}
