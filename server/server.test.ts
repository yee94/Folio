import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from './cli'
import { FolioStore, startServer, type ServerHandle } from './index'

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const randToken = () => randomBytes(32).toString('hex')

const tempDirs: string[] = []
const runningServers: ServerHandle[] = []

function makeTempDir(prefix = 'folio-server-test-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

function trackServer(handle: ServerHandle): ServerHandle {
  runningServers.push(handle)
  return handle
}

afterEach(() => {
  while (runningServers.length) {
    runningServers.pop()!.stop()
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function createSpace(
  baseUrl: string,
  adminToken: string,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  return await fetch(`${baseUrl}/v1/spaces`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${adminToken}`,
      'content-type': 'application/json',
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify(body),
  })
}

async function putBlock(
  baseUrl: string,
  space: string,
  spaceToken: string,
  bytes: Uint8Array,
  kind: string,
  options?: { idOverride?: string; extraHeaders?: Record<string, string> },
): Promise<Response> {
  const id = options?.idOverride ?? sha256(bytes)
  return await fetch(`${baseUrl}/v1/spaces/${space}/blocks/${id}`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${spaceToken}`,
      'x-folio-kind': kind,
      ...(options?.extraHeaders ?? {}),
    },
    body: bytes,
  })
}

describe('Folio server contract & core blob store', () => {
  test('provisions space, stores/reads immutable blocks in deterministic insertion order, validates hashes', async () => {
    const dir = makeTempDir()
    const adminToken = randToken()
    const srv = trackServer(startServer({ dir, port: 0, host: '127.0.0.1', adminToken }))
    expect(srv.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

    const spaceToken = randToken()
    const createRes = await createSpace(srv.url, adminToken, {
      space: 'notes_main-01',
      tokenHash: sha256(spaceToken),
      mode: 'hosted',
      maxBytes: 1024 * 1024,
    })
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as Record<string, unknown>
    expect(created.space).toBe('notes_main-01')
    expect(created.mode).toBe('hosted')
    expect(created.maxBytes).toBe(1024 * 1024)
    expect(created.policyVersion).toBe(1)

    // Upload 3 blocks of different kinds + 1 empty block in specific order
    const b1 = new TextEncoder().encode('snapshot-ciphertext-payload-1')
    const b2 = new TextEncoder().encode('journal-ciphertext-payload-2222')
    const b3 = new Uint8Array([0, 1, 2, 254, 255, 42])
    const bEmpty = new Uint8Array(0)

    const r1 = await putBlock(srv.url, 'notes_main-01', spaceToken, b1, 'snapshot')
    expect(r1.status).toBe(201)
    const r2 = await putBlock(srv.url, 'notes_main-01', spaceToken, b2, 'journal')
    expect(r2.status).toBe(201)
    const r3 = await putBlock(srv.url, 'notes_main-01', spaceToken, b3, 'blob')
    expect(r3.status).toBe(201)
    const rEmpty = await putBlock(srv.url, 'notes_main-01', spaceToken, bEmpty, 'blob')
    expect(rEmpty.status).toBe(201)

    // Exact contract response shape and deterministic insertion order
    const listRes = await fetch(`${srv.url}/v1/spaces/notes_main-01/blocks`, {
      headers: { authorization: `Bearer ${spaceToken}` },
    })
    expect(listRes.status).toBe(200)
    const listJson = await listRes.json()
    expect(listJson).toEqual({
      blocks: [
        { id: sha256(b1), kind: 'snapshot', size: b1.byteLength },
        { id: sha256(b2), kind: 'journal', size: b2.byteLength },
        { id: sha256(b3), kind: 'blob', size: b3.byteLength },
        { id: sha256(bEmpty), kind: 'blob', size: 0 },
      ],
    })

    // Read back exact wire bytes
    const getRes = await fetch(`${srv.url}/v1/spaces/notes_main-01/blocks/${sha256(b3)}`, {
      headers: { authorization: `Bearer ${spaceToken}` },
    })
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('x-folio-kind')).toBe('blob')
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(b3)

    // Reject hash mismatch
    const badHashRes = await putBlock(srv.url, 'notes_main-01', spaceToken, b1, 'snapshot', {
      idOverride: sha256(b2),
    })
    expect(badHashRes.status).toBe(400)
    expect(((await badHashRes.json()) as { error: string }).error).toBe('hash_mismatch')

    // Reject invalid kind & invalid block id
    const badKindRes = await putBlock(srv.url, 'notes_main-01', spaceToken, b1, 'unknown')
    expect(badKindRes.status).toBe(400)
    expect(((await badKindRes.json()) as { error: string }).error).toBe('invalid_kind')

    const badIdRes = await putBlock(srv.url, 'notes_main-01', spaceToken, b1, 'journal', {
      idOverride: 'NOT-A-VALID-SHA256',
    })
    expect(badIdRes.status).toBe(400)
    expect(((await badIdRes.json()) as { error: string }).error).toBe('invalid_block_id')

    // Idempotent re-PUT of existing block returns 200, conflicting kind returns 409
    const dupRes = await putBlock(srv.url, 'notes_main-01', spaceToken, b1, 'snapshot')
    expect(dupRes.status).toBe(200)
    const kindConflictRes = await putBlock(srv.url, 'notes_main-01', spaceToken, b1, 'journal')
    expect(kindConflictRes.status).toBe(409)
    expect(((await kindConflictRes.json()) as { error: string }).error).toBe('kind_conflict')
  })
})

describe('Security, isolation, admin sessions, and secret redaction', () => {
  test('isolates spaces, prevents space enumeration, and keeps duplicate blobs independent per space', async () => {
    const dir = makeTempDir()
    const adminToken = randToken()
    const srv = trackServer(startServer({ dir, port: 0, adminToken }))

    const tokenA = randToken()
    const tokenB = randToken()
    expect(
      (await createSpace(srv.url, adminToken, { space: 'tenantA_notes', tokenHash: sha256(tokenA), mode: 'hosted', maxBytes: 1000 }))
        .status,
    ).toBe(201)
    expect(
      (await createSpace(srv.url, adminToken, { space: 'tenantB_notes', tokenHash: sha256(tokenB), mode: 'hosted', maxBytes: 1000 }))
        .status,
    ).toBe(201)

    // Cross-space auth fails with identical 401 as nonexistent space (no existence leak)
    const wrongExisting = await fetch(`${srv.url}/v1/spaces/tenantB_notes/blocks`, {
      headers: { authorization: `Bearer ${tokenA}` },
    })
    const wrongMissing = await fetch(`${srv.url}/v1/spaces/does_not_exist/blocks`, {
      headers: { authorization: `Bearer ${tokenA}` },
    })
    expect(wrongExisting.status).toBe(401)
    expect(wrongMissing.status).toBe(401)
    const errExisting = (await wrongExisting.json()) as { error: string; message: string }
    const errMissing = (await wrongMissing.json()) as { error: string; message: string }
    expect(errExisting.error).toBe('unauthorized')
    expect(errMissing.error).toBe('unauthorized')
    expect(errExisting.message).toBe(errMissing.message)

    // Same block uploaded to both spaces -> independent storage & independent quotas
    const sharedBytes = new TextEncoder().encode('identical-ciphertext-bytes-123456')
    expect((await putBlock(srv.url, 'tenantA_notes', tokenA, sharedBytes, 'journal')).status).toBe(201)
    expect((await putBlock(srv.url, 'tenantB_notes', tokenB, sharedBytes, 'journal')).status).toBe(201)

    // Delete from space A must NOT affect space B
    const delA = await fetch(`${srv.url}/v1/spaces/tenantA_notes/blocks/${sha256(sharedBytes)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokenA}` },
    })
    expect(delA.status).toBe(200)

    const getB = await fetch(`${srv.url}/v1/spaces/tenantB_notes/blocks/${sha256(sharedBytes)}`, {
      headers: { authorization: `Bearer ${tokenB}` },
    })
    expect(getB.status).toBe(200)
    expect(new Uint8Array(await getB.arrayBuffer())).toEqual(sharedBytes)

    // Bun normalizes dot segments ('..' and '%2e%2e') to '/v1/blocks', which must not match any route (404).
    for (const normalizedPath of ['/v1/spaces/../blocks', '/v1/spaces/%2e%2e/blocks']) {
      const res = await fetch(`${srv.url}${normalizedPath}`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })
      expect(res.status).toBe(404)
    }

    // Encoded slash & invalid scope IDs are rejected with 400.
    for (const badPath of [
      '/v1/spaces/a%2Fb/blocks',
      `/v1/spaces/${'a'.repeat(97)}/blocks`,
      '/v1/spaces/bad.space/blocks',
    ]) {
      const res = await fetch(`${srv.url}${badPath}`, {
        headers: { authorization: `Bearer ${tokenA}` },
      })
      expect(res.status).toBe(400)
    }
  })

  test('disables admin API when unconfigured and isolates separate admin listener', async () => {
    const dir1 = makeTempDir()
    const srvNoAdmin = trackServer(startServer({ dir: dir1, port: 0 }))
    const resPost = await fetch(`${srvNoAdmin.url}/v1/spaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ space: 's1', tokenHash: sha256('x'), mode: 'hosted', maxBytes: 100 }),
    })
    expect(resPost.status).toBe(404)
    expect((await fetch(`${srvNoAdmin.url}/v1/admin/overview`)).status).toBe(404)

    // Separate admin port: sync listener refuses admin routes, admin listener refuses sync routes
    const dir2 = makeTempDir()
    const adminToken = randToken()
    const srvSplit = trackServer(startServer({ dir: dir2, port: 0, adminPort: 0, adminToken }))
    expect(srvSplit.adminUrl).toBeDefined()

    const spaceToken = randToken()
    // Sync port rejects admin
    expect(
      (await createSpace(srvSplit.url, adminToken, { space: 's1', tokenHash: sha256(spaceToken), mode: 'hosted', maxBytes: 1000 }))
        .status,
    ).toBe(404)
    // Admin port accepts admin
    expect(
      (
        await createSpace(srvSplit.adminUrl!, adminToken, {
          space: 's1',
          tokenHash: sha256(spaceToken),
          mode: 'hosted',
          maxBytes: 1000,
        })
      ).status,
    ).toBe(201)
    // Admin port rejects sync block listing
    const syncOnAdmin = await fetch(`${srvSplit.adminUrl!}/v1/spaces/s1/blocks`, {
      headers: { authorization: `Bearer ${spaceToken}` },
    })
    expect(syncOnAdmin.status).toBe(404)
    // Sync port accepts sync block listing
    const syncOnPublic = await fetch(`${srvSplit.url}/v1/spaces/s1/blocks`, {
      headers: { authorization: `Bearer ${spaceToken}` },
    })
    expect(syncOnPublic.status).toBe(200)
  })

  test('enforces admin auth on loopback, session expiration/revocation without disrupting sync, protocol version, and secret redaction', async () => {
    const dir = makeTempDir()
    let now = 1_700_000_000_000
    const adminCanary = `CANARY_ADMIN_${randToken()}`
    const spaceCanary = `CANARY_SPACE_${randToken()}`
    const srv = trackServer(startServer({ dir, port: 0, adminToken: adminCanary, now: () => now, sweepIntervalMs: 0 }))

    // Loopback without token rejected
    expect((await fetch(`${srv.url}/v1/admin/overview`)).status).toBe(401)

    // Create space with root admin
    expect(
      (await createSpace(srv.url, adminCanary, { space: 'sync_ok', tokenHash: sha256(spaceCanary), mode: 'hosted', maxBytes: 4096 }))
        .status,
    ).toBe(201)

    // Issue short-lived admin session (5 seconds)
    const sessRes = await fetch(`${srv.url}/v1/admin/sessions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminCanary}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttlMs: 5000 }),
    })
    expect(sessRes.status).toBe(201)
    const sess = (await sessRes.json()) as { id: string; token: string; expiresAt: number }

    // Session works before expiry; read does NOT extend TTL
    now += 3000
    expect((await fetch(`${srv.url}/v1/admin/overview`, { headers: { authorization: `Bearer ${sess.token}` } })).status).toBe(200)
    now += 3000 // now > createdAt + 5000 even though last read was 3s ago
    expect((await fetch(`${srv.url}/v1/admin/overview`, { headers: { authorization: `Bearer ${sess.token}` } })).status).toBe(401)

    // Create another session and revoke it immediately
    const sess2Res = await fetch(`${srv.url}/v1/admin/sessions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminCanary}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttlMs: 60000 }),
    })
    const sess2 = (await sess2Res.json()) as { id: string; token: string }
    expect((await fetch(`${srv.url}/v1/admin/overview`, { headers: { authorization: `Bearer ${sess2.token}` } })).status).toBe(200)
    expect(
      (await fetch(`${srv.url}/v1/admin/sessions/${sess2.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${adminCanary}` } }))
        .status,
    ).toBe(200)
    expect((await fetch(`${srv.url}/v1/admin/overview`, { headers: { authorization: `Bearer ${sess2.token}` } })).status).toBe(401)

    // Sync continues unaffected after admin session expiration/revocation
    const payload = new TextEncoder().encode('still-syncing-fine')
    expect((await putBlock(srv.url, 'sync_ok', spaceCanary, payload, 'journal')).status).toBe(201)

    // Incompatible protocol version rejected on admin writes
    const badProto = await createSpace(
      srv.url,
      adminCanary,
      { space: 'v2_space', tokenHash: sha256(randToken()), mode: 'hosted', maxBytes: 100 },
      { 'x-folio-protocol-version': '99' },
    )
    expect(badProto.status).toBe(426)
    expect(((await badProto.json()) as { error: string }).error).toBe('incompatible_version')

    // Health/readiness/info/audit/overview never leak secrets or space names
    const healthText = await (await fetch(`${srv.url}/healthz`)).text()
    const readyText = await (await fetch(`${srv.url}/readyz`)).text()
    const infoText = await (await fetch(`${srv.url}/v1/info`)).text()
    const overviewText = await (
      await fetch(`${srv.url}/v1/admin/overview`, { headers: { authorization: `Bearer ${adminCanary}` } })
    ).text()
    const auditText = await (
      await fetch(`${srv.url}/v1/admin/audit`, { headers: { authorization: `Bearer ${adminCanary}` } })
    ).text()

    for (const txt of [healthText, readyText, infoText, overviewText, auditText]) {
      expect(txt).not.toContain(adminCanary)
      expect(txt).not.toContain(spaceCanary)
      expect(txt).not.toContain(sess.token)
      expect(txt).not.toContain(sess2.token)
    }
    for (const publicTxt of [healthText, readyText, infoText]) {
      expect(publicTxt).not.toContain('sync_ok')
      expect(publicTxt).not.toContain(dir)
    }
  })
})

describe('Admin controls, idempotency, suspension, quota downgrade, and deletion tombstones', () => {
  test('supports idempotent space creation, Idempotency-Key conflicts, suspend/resume, quota reduction, token rotation, and non-reusable deletion', async () => {
    const dir = makeTempDir()
    const adminToken = randToken()
    const srv = trackServer(startServer({ dir, port: 0, adminToken }))

    const token1 = randToken()
    const body = { space: 'work_space', tokenHash: sha256(token1), mode: 'hosted', maxBytes: 200 }

    const c1 = await createSpace(srv.url, adminToken, body, { 'idempotency-key': 'req-1' })
    expect(c1.status).toBe(201)

    // Replay same Idempotency-Key with same body -> replays original response
    const c1Replay = await createSpace(srv.url, adminToken, body, { 'idempotency-key': 'req-1' })
    expect(c1Replay.status).toBe(201)

    // Replay same Idempotency-Key with different body -> 409 idempotency_conflict
    const c1Conflict = await createSpace(
      srv.url,
      adminToken,
      { ...body, maxBytes: 999 },
      { 'idempotency-key': 'req-1' },
    )
    expect(c1Conflict.status).toBe(409)
    expect(((await c1Conflict.json()) as { error: string }).error).toBe('idempotency_conflict')

    // Same space + same config without key -> idempotent 200
    const cSame = await createSpace(srv.url, adminToken, body)
    expect(cSame.status).toBe(200)
    expect(((await cSame.json()) as { created: boolean }).created).toBe(false)

    // Same space + different tokenHash -> 409 space_conflict
    const cDiff = await createSpace(srv.url, adminToken, { ...body, tokenHash: sha256(randToken()) })
    expect(cDiff.status).toBe(409)
    expect(((await cDiff.json()) as { error: string }).error).toBe('space_conflict')

    // Upload 120 bytes + 60 bytes = 180 bytes
    const b1 = new Uint8Array(120).fill(7)
    const b2 = new Uint8Array(60).fill(9)
    expect((await putBlock(srv.url, 'work_space', token1, b1, 'snapshot')).status).toBe(201)
    expect((await putBlock(srv.url, 'work_space', token1, b2, 'journal')).status).toBe(201)

    // Suspend space -> blocks both reads and writes, preserves data
    const suspendRes = await fetch(`${srv.url}/v1/spaces/work_space`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'suspended' }),
    })
    expect(suspendRes.status).toBe(200)
    expect(
      (await fetch(`${srv.url}/v1/spaces/work_space/blocks`, { headers: { authorization: `Bearer ${token1}` } })).status,
    ).toBe(403)
    expect((await putBlock(srv.url, 'work_space', token1, new Uint8Array(10).fill(1), 'journal')).status).toBe(403)

    // Resume space -> data intact
    expect(
      (
        await fetch(`${srv.url}/v1/spaces/work_space`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'active' }),
        })
      ).status,
    ).toBe(200)
    const afterResume = (await (
      await fetch(`${srv.url}/v1/spaces/work_space/blocks`, { headers: { authorization: `Bearer ${token1}` } })
    ).json()) as { blocks: unknown[] }
    expect(afterResume.blocks.length).toBe(2)

    // Lower quota below current usage (180 -> 100)
    const lowerRes = await fetch(`${srv.url}/v1/spaces/work_space`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ maxBytes: 100, expectedPolicyVersion: 1 }),
    })
    expect(lowerRes.status).toBe(200)
    const lowered = (await lowerRes.json()) as { overQuota: boolean; policyVersion: number }
    expect(lowered.overQuota).toBe(true)
    expect(lowered.policyVersion).toBe(2)

    // Stale expectedPolicyVersion rejected
    const stalePatch = await fetch(`${srv.url}/v1/spaces/work_space`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ maxBytes: 150, expectedPolicyVersion: 1 }),
    })
    expect(stalePatch.status).toBe(409)

    // While over quota: new writes rejected (507), reads and cleanup still allowed!
    expect((await putBlock(srv.url, 'work_space', token1, new Uint8Array(10).fill(3), 'journal')).status).toBe(507)
    expect(
      (
        await fetch(`${srv.url}/v1/spaces/work_space/blocks/${sha256(b1)}`, {
          headers: { authorization: `Bearer ${token1}` },
        })
      ).status,
    ).toBe(200)
    // Delete b1 (120 bytes) -> usage drops to 60 <= 100, now 30-byte write succeeds!
    expect(
      (
        await fetch(`${srv.url}/v1/spaces/work_space/blocks/${sha256(b1)}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${token1}` },
        })
      ).status,
    ).toBe(200)
    expect((await putBlock(srv.url, 'work_space', token1, new Uint8Array(30).fill(4), 'journal')).status).toBe(201)

    // Rotate space token -> old token immediately rejected, new token works
    const token2 = randToken()
    expect(
      (
        await fetch(`${srv.url}/v1/spaces/work_space`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ tokenHash: sha256(token2) }),
        })
      ).status,
    ).toBe(200)
    expect(
      (await fetch(`${srv.url}/v1/spaces/work_space/blocks`, { headers: { authorization: `Bearer ${token1}` } })).status,
    ).toBe(401)
    expect(
      (await fetch(`${srv.url}/v1/spaces/work_space/blocks`, { headers: { authorization: `Bearer ${token2}` } })).status,
    ).toBe(200)

    // Delete space -> token revoked, space ID tombstoned (cannot be reused!)
    expect(
      (await fetch(`${srv.url}/v1/spaces/work_space`, { method: 'DELETE', headers: { authorization: `Bearer ${adminToken}` } }))
        .status,
    ).toBe(200)
    expect(
      (await fetch(`${srv.url}/v1/spaces/work_space/blocks`, { headers: { authorization: `Bearer ${token2}` } })).status,
    ).toBe(401)
    const recreate = await createSpace(srv.url, adminToken, {
      space: 'work_space',
      tokenHash: sha256(randToken()),
      mode: 'hosted',
      maxBytes: 1000,
    })
    expect(recreate.status).toBe(409)
    expect(((await recreate.json()) as { error: string }).error).toBe('space_deleted')
  })
})

describe('Storage modes, quotas, retention, eviction, and mode transitions (Spec 003)', () => {
  test('enforces journal mode kind restrictions, maxBatchBytes, FIFO eviction, retention TTL without refresh, and chunked caps', async () => {
    const dir = makeTempDir()
    let now = 1_700_000_000_000
    const adminToken = randToken()
    const srv = trackServer(startServer({ dir, port: 0, adminToken, now: () => now, sweepIntervalMs: 0 }))

    const jToken = randToken()
    const createRes = await createSpace(srv.url, adminToken, {
      space: 'runmark_journal',
      tokenHash: sha256(jToken),
      mode: 'journal',
      maxBytes: 250,
      maxBatchBytes: 120,
      retentionMs: 10_000,
    })
    expect(createRes.status).toBe(201)
    const info = (await createRes.json()) as { maxBytes: number; maxBatchBytes: number; retentionMs: number }
    expect(info.maxBytes).toBe(250)
    expect(info.maxBatchBytes).toBe(120)
    expect(info.retentionMs).toBe(10_000)

    // Disallows snapshot and blob
    expect((await putBlock(srv.url, 'runmark_journal', jToken, new Uint8Array(50).fill(1), 'snapshot')).status).toBe(403)
    expect((await putBlock(srv.url, 'runmark_journal', jToken, new Uint8Array(50).fill(2), 'blob')).status).toBe(403)

    // Rejects single batch > maxBatchBytes
    expect((await putBlock(srv.url, 'runmark_journal', jToken, new Uint8Array(121).fill(3), 'journal')).status).toBe(413)

    // Upload 3 journal blocks of 100 bytes each under maxBytes=250:
    // b1 (100), b2 (100) => 200 <= 250; b3 (100) => evicts b1, keeps b2 & b3 (200 <= 250)!
    const b1 = new Uint8Array(100).fill(11)
    const b2 = new Uint8Array(100).fill(22)
    const b3 = new Uint8Array(100).fill(33)

    expect((await putBlock(srv.url, 'runmark_journal', jToken, b1, 'journal')).status).toBe(201)
    now += 2000
    expect((await putBlock(srv.url, 'runmark_journal', jToken, b2, 'journal')).status).toBe(201)
    now += 2000
    const r3 = await putBlock(srv.url, 'runmark_journal', jToken, b3, 'journal')
    expect(r3.status).toBe(201)
    expect(((await r3.json()) as { evictedBlocks: number }).evictedBlocks).toBe(1)

    // b1 is evicted, b2 and b3 remain in order
    const list1 = (await (
      await fetch(`${srv.url}/v1/spaces/runmark_journal/blocks`, { headers: { authorization: `Bearer ${jToken}` } })
    ).json()) as { blocks: { id: string; kind: string; size: number }[] }
    expect(list1.blocks.map((x) => x.id)).toEqual([sha256(b2), sha256(b3)])
    expect(
      (await fetch(`${srv.url}/v1/spaces/runmark_journal/blocks/${sha256(b1)}`, { headers: { authorization: `Bearer ${jToken}` } }))
        .status,
    ).toBe(404)

    // Re-uploading b2 at t+8000 must NOT extend its expiry (created at t+2000, expires at t+12000) or double-count quota
    now = 1_700_000_008_000
    const dup2 = await putBlock(srv.url, 'runmark_journal', jToken, b2, 'journal')
    expect(dup2.status).toBe(200)
    const dup2Json = (await dup2.json()) as { created: boolean; expiresAt: number }
    expect(dup2Json.created).toBe(false)
    expect(dup2Json.expiresAt).toBe(1_700_000_012_000)

    // Advance clock to t+12000 -> b2 expires immediately, b3 (created at t+4000, expires at t+14000) remains
    now = 1_700_000_012_000
    expect(
      (await fetch(`${srv.url}/v1/spaces/runmark_journal/blocks/${sha256(b2)}`, { headers: { authorization: `Bearer ${jToken}` } }))
        .status,
    ).toBe(404)
    const list2 = (await (
      await fetch(`${srv.url}/v1/spaces/runmark_journal/blocks`, { headers: { authorization: `Bearer ${jToken}` } })
    ).json()) as { blocks: { id: string }[] }
    expect(list2.blocks.map((x) => x.id)).toEqual([sha256(b3)])

    // Check status exposes eviction stats
    const st = (await (
      await fetch(`${srv.url}/v1/spaces/runmark_journal/status`, { headers: { authorization: `Bearer ${jToken}` } })
    ).json()) as { evictedCount: number; evictedBytes: number; usedBytes: number }
    expect(st.evictedCount).toBe(2)
    expect(st.evictedBytes).toBe(200)
    expect(st.usedBytes).toBe(100)

    // Chunked stream without Content-Length exceeding maxBatchBytes is rejected cleanly
    const hugeChunked = new Uint8Array(130).fill(55)
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(hugeChunked.subarray(0, 70))
        controller.enqueue(hugeChunked.subarray(70))
        controller.close()
      },
    })
    const chunkedRes = await fetch(`${srv.url}/v1/spaces/runmark_journal/blocks/${sha256(hugeChunked)}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${jToken}`,
        'x-folio-kind': 'journal',
      },
      body: stream,
    })
    expect(chunkedRes.status).toBe(413)
  })

  test('enforces peer mode zero business data storage', async () => {
    const dir = makeTempDir()
    const adminToken = randToken()
    const srv = trackServer(startServer({ dir, port: 0, adminToken }))

    const pToken = randToken()
    expect(
      (await createSpace(srv.url, adminToken, { space: 'nas_videos', tokenHash: sha256(pToken), mode: 'peer', maxBytes: 0 }))
        .status,
    ).toBe(201)

    for (const kind of ['journal', 'snapshot', 'blob']) {
      const res = await putBlock(srv.url, 'nas_videos', pToken, new Uint8Array(16).fill(1), kind)
      expect(res.status).toBe(403)
      expect(((await res.json()) as { error: string }).error).toBe('mode_disallows_storage')
    }

    const listRes = await fetch(`${srv.url}/v1/spaces/nas_videos/blocks`, {
      headers: { authorization: `Bearer ${pToken}` },
    })
    expect(listRes.status).toBe(403)

    // Status still reports peer mode and 0 used bytes
    const st = (await (
      await fetch(`${srv.url}/v1/spaces/nas_videos/status`, { headers: { authorization: `Bearer ${pToken}` } })
    ).json()) as { mode: string; usedBytes: number; blockCount: number }
    expect(st.mode).toBe('peer')
    expect(st.usedBytes).toBe(0)
    expect(st.blockCount).toBe(0)
  })

  test('handles mode transitions, stale policy versions, and crash-resumable cleanup across restart', async () => {
    const dir = makeTempDir()
    const adminToken = randToken()
    const srv1 = trackServer(startServer({ dir, port: 0, adminToken }))

    const token = randToken()
    expect(
      (await createSpace(srv1.url, adminToken, { space: 'migrating', tokenHash: sha256(token), mode: 'hosted', maxBytes: 4096 }))
        .status,
    ).toBe(201)

    const snap = new TextEncoder().encode('snapshot-bytes')
    const blob = new TextEncoder().encode('blob-bytes')
    const jrn = new TextEncoder().encode('journal-bytes')
    expect((await putBlock(srv1.url, 'migrating', token, snap, 'snapshot', { extraHeaders: { 'x-folio-policy-version': '1' } })).status).toBe(201)
    expect((await putBlock(srv1.url, 'migrating', token, blob, 'blob', { extraHeaders: { 'x-folio-policy-version': '1' } })).status).toBe(201)
    expect((await putBlock(srv1.url, 'migrating', token, jrn, 'journal', { extraHeaders: { 'x-folio-policy-version': '1' } })).status).toBe(201)

    // Downgrade hosted -> journal with purge=true: bumps policyVersion to 2, removes snapshot & blob, keeps journal
    const downRes = await fetch(`${srv1.url}/v1/spaces/migrating`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'journal', retentionMs: 60_000, purge: true }),
    })
    expect(downRes.status).toBe(200)
    const downJson = (await downRes.json()) as { mode: string; policyVersion: number; purgedBlocks: number; blockCount: number }
    expect(downJson.mode).toBe('journal')
    expect(downJson.policyVersion).toBe(2)
    expect(downJson.purgedBlocks).toBe(2)
    expect(downJson.blockCount).toBe(1)

    // Old policy version rejected with 409 stale_policy_version
    const staleWrite = await putBlock(srv1.url, 'migrating', token, new TextEncoder().encode('new-j'), 'journal', {
      extraHeaders: { 'x-folio-policy-version': '1' },
    })
    expect(staleWrite.status).toBe(409)
    expect(((await staleWrite.json()) as { error: string }).error).toBe('stale_policy_version')

    // Simulate interrupted cleanup before restart (Spec 003 S07)
    srv1.stop()
    const rawStore = new FolioStore(dir)
    rawStore.markPendingCleanup('migrating', 'all')
    rawStore.close()

    // Restarting server automatically finishes pending cleanup!
    const srv2 = trackServer(startServer({ dir, port: 0, adminToken }))
    const afterRestart = (await (
      await fetch(`${srv2.url}/v1/spaces/migrating/blocks`, { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { blocks: unknown[] }
    expect(afterRestart.blocks).toEqual([])
  })

  test('enforces hosted quota under concurrent uploads without exceeding maxBytes', async () => {
    const dir = makeTempDir()
    const adminToken = randToken()
    const srv = trackServer(startServer({ dir, port: 0, adminToken }))

    const token = randToken()
    expect(
      (await createSpace(srv.url, adminToken, { space: 'tight_quota', tokenHash: sha256(token), mode: 'hosted', maxBytes: 250 }))
        .status,
    ).toBe(201)

    const blocks = [1, 2, 3, 4].map((n) => new Uint8Array(100).fill(n))
    const results = await Promise.all(blocks.map((b) => putBlock(srv.url, 'tight_quota', token, b, 'journal')))
    const okCount = results.filter((r) => r.status === 201).length
    const failCount = results.filter((r) => r.status === 507).length
    expect(okCount).toBe(2)
    expect(failCount).toBe(2)

    const st = (await (
      await fetch(`${srv.url}/v1/spaces/tight_quota/status`, { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { usedBytes: number; maxBytes: number }
    expect(st.usedBytes).toBe(200)
    expect(st.usedBytes).toBeLessThanOrEqual(st.maxBytes)

    // Idempotent re-PUT of an existing block succeeds even when no space remains for new 100-byte blocks
    const firstAccepted = blocks[results.findIndex((r) => r.status === 201)]
    expect((await putBlock(srv.url, 'tight_quota', token, firstAccepted, 'journal')).status).toBe(200)
  })
})

describe('Persistence across restart, orphan reconciliation, env launch, and CLI provisioning', () => {
  test('persists instanceFingerprint, spaces, blocks, insertion order, tombstones, and reconciles orphan files on restart', async () => {
    const dir = makeTempDir()
    const adminToken = randToken()
    const token = randToken()

    const srv1 = startServer({ dir, port: 0, adminToken })
    const fp1 = srv1.instanceFingerprint
    expect(fp1).toMatch(/^[a-f0-9]{64}$/)

    expect(
      (await createSpace(srv1.url, adminToken, { space: 'persist_space', tokenHash: sha256(token), mode: 'hosted', maxBytes: 4096 }))
        .status,
    ).toBe(201)
    const b1 = new TextEncoder().encode('first-persisted-block')
    const b2 = new TextEncoder().encode('second-persisted-block')
    expect((await putBlock(srv1.url, 'persist_space', token, b1, 'snapshot')).status).toBe(201)
    expect((await putBlock(srv1.url, 'persist_space', token, b2, 'journal')).status).toBe(201)
    srv1.stop()

    // Plant an orphan tmp file and orphan blob file inside the space directory
    const internalDirs = readdirSync(join(dir, 'spaces'))
    expect(internalDirs.length).toBe(1)
    const orphanTmp = join(dir, 'spaces', internalDirs[0], 'tmp', 'orphan.tmp')
    const orphanBlob = join(dir, 'spaces', internalDirs[0], 'blobs', 'f'.repeat(64))
    writeFileSync(orphanTmp, 'junk')
    writeFileSync(orphanBlob, 'junk')

    // Restart server on same dir
    const srv2 = trackServer(startServer({ dir, port: 0, adminToken, requireExistingIdentity: true }))
    expect(srv2.instanceFingerprint).toBe(fp1)
    expect(existsSync(orphanTmp)).toBe(false)
    expect(existsSync(orphanBlob)).toBe(false)

    const list = (await (
      await fetch(`${srv2.url}/v1/spaces/persist_space/blocks`, { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { blocks: { id: string; kind: string; size: number }[] }
    expect(list).toEqual({
      blocks: [
        { id: sha256(b1), kind: 'snapshot', size: b1.byteLength },
        { id: sha256(b2), kind: 'journal', size: b2.byteLength },
      ],
    })
    const got2 = await fetch(`${srv2.url}/v1/spaces/persist_space/blocks/${sha256(b2)}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(new Uint8Array(await got2.arrayBuffer())).toEqual(b2)

    // Empty dir with requireExistingIdentity=true must refuse to silently initialize
    const emptyDir = makeTempDir()
    expect(() => startServer({ dir: emptyDir, port: 0, requireExistingIdentity: true })).toThrow()
  })

  test('runs standalone via bun server/index.ts with FOLIO_* env vars and admin token file without leaking secrets', async () => {
    const dir = makeTempDir()
    const tokenDir = makeTempDir('folio-secret-')
    const tokenFile = join(tokenDir, 'admin.token')
    const adminToken = `ENV_SECRET_${randToken()}`
    writeFileSync(tokenFile, adminToken + '\n', { mode: 0o600 })

    const proc = Bun.spawn(['bun', 'server/index.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        FOLIO_DIR: dir,
        FOLIO_PORT: '0',
        FOLIO_HOST: '127.0.0.1',
        FOLIO_ADMIN_TOKEN_FILE: tokenFile,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })

    try {
      const reader = proc.stdout.getReader()
      let line = ''
      const decoder = new TextDecoder()
      while (!line.includes('\n')) {
        const { done, value } = await reader.read()
        if (done) break
        line += decoder.decode(value)
      }
      reader.releaseLock()

      expect(line).not.toContain(adminToken)
      const startup = JSON.parse(line.trim()) as { event: string; url: string; adminEnabled: boolean; instanceFingerprint: string }
      expect(startup.event).toBe('listening')
      expect(startup.adminEnabled).toBe(true)
      expect(startup.instanceFingerprint).toMatch(/^[a-f0-9]{64}$/)

      const ready = await fetch(`${startup.url}/readyz`)
      expect(ready.status).toBe(200)

      const spaceToken = randToken()
      const created = await createSpace(startup.url, adminToken, {
        space: 'env_space',
        tokenHash: sha256(spaceToken),
        mode: 'hosted',
        maxBytes: 2048,
      })
      expect(created.status).toBe(201)
    } finally {
      proc.kill('SIGTERM')
      await proc.exited
    }
  })

  test('provisions spaces via CLI in local (--dir) and remote (--url) modes while forbidding secret CLI args', async () => {
    const dir = makeTempDir()
    const tokenOutDir = makeTempDir('folio-cli-tokens-')
    const tokenOut1 = join(tokenOutDir, 'local-space.token')
    const tokenOut2 = join(tokenOutDir, 'remote-space.token')
    const adminTokenFile = join(tokenOutDir, 'admin.token')
    const adminToken = randToken()
    writeFileSync(adminTokenFile, adminToken + '\n', { mode: 0o600 })

    // Forbidden secret CLI flags must fail
    await expect(runCli(['space', 'list', '--url', 'http://127.0.0.1:9', '--admin-token', 'leak'])).rejects.toThrow(
      /forbidden/i,
    )

    // Local direct provisioning via CLI
    const initRes = (await runCli(['init', '--dir', dir])) as { instanceFingerprint: string }
    expect(initRes.instanceFingerprint).toMatch(/^[a-f0-9]{64}$/)

    const localCreated = (await runCli([
      'space',
      'create',
      '--dir',
      dir,
      '--space',
      'cli_local',
      '--mode',
      'hosted',
      '--max-bytes',
      '4096',
      '--generate-token-out',
      tokenOut1,
    ])) as { space: string; tokenFile: string }
    expect(localCreated.space).toBe('cli_local')
    expect(localCreated.tokenFile).toBe(tokenOut1)
    const localToken = readFileSync(tokenOut1, 'utf8').trim()
    expect(localToken).toMatch(/^[a-f0-9]{64}$/)

    // Start server on same dir and verify local-provisioned space works immediately
    const srv = trackServer(startServer({ dir, port: 0, adminToken }))
    const payload = new TextEncoder().encode('uploaded-to-cli-provisioned-space')
    expect((await putBlock(srv.url, 'cli_local', localToken, payload, 'journal')).status).toBe(201)

    // Remote provisioning via CLI using --url + --admin-token-file
    const remoteCreated = (await runCli([
      'space',
      'create',
      '--url',
      srv.url,
      '--admin-token-file',
      adminTokenFile,
      '--space',
      'cli_remote',
      '--mode',
      'journal',
      '--max-bytes',
      '2048',
      '--retention-ms',
      '60000',
      '--generate-token-out',
      tokenOut2,
    ])) as { space: string; mode: string; retentionMs: number }
    expect(remoteCreated.space).toBe('cli_remote')
    expect(remoteCreated.mode).toBe('journal')
    expect(remoteCreated.retentionMs).toBe(60000)

    const remoteToken = readFileSync(tokenOut2, 'utf8').trim()
    expect((await putBlock(srv.url, 'cli_remote', remoteToken, payload, 'journal')).status).toBe(201)
    expect((await putBlock(srv.url, 'cli_remote', remoteToken, payload, 'snapshot')).status).toBe(403)

    // Remote list, update, audit
    const listOut = (await runCli(['space', 'list', '--url', srv.url, '--admin-token-file', adminTokenFile])) as {
      spaces: { space: string }[]
    }
    expect(listOut.spaces.map((s) => s.space).sort()).toEqual(['cli_local', 'cli_remote'])

    const auditOut = (await runCli(['audit', '--url', srv.url, '--admin-token-file', adminTokenFile, '--limit', '10'])) as {
      entries: unknown[]
    }
    expect(auditOut.entries.length).toBeGreaterThan(0)
  })
})
