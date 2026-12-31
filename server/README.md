# Folio Server

Build from the repository root with Blood 0.0.28 and the SQLite development library. Run `bash scripts/build-server.sh` and put `build/` on PATH, or unpack the standalone `folio-host` archive. The server only needs the system SQLite and OS libraries. The admin client uses curl.

## Standalone and Docker

For a fresh volume set `FOLIO_DIR` to a private directory. To upgrade from RC3, stop the old process, back up the whole volume and set `FOLIO_REQUIRE_EXISTING_IDENTITY=1` with the same directory. Compare the `/readyz` fingerprint before resuming sync. Only one server may own a volume. Clients use HTTP v1. The previous in-process TypeScript `startServer` entry point is removed.

```bash
FOLIO_DIR=/var/lib/folio \
FOLIO_HOST=127.0.0.1 \
FOLIO_PORT=8080 \
FOLIO_ADMIN_TOKEN_FILE=/run/secrets/folio-admin-token \
FOLIO_ADMIN_PORT=8081 folio-server
```

### Environment Variables

- `FOLIO_DIR` (default `./data`): Persistent storage directory.
- `FOLIO_HOST` (default `127.0.0.1`): Sync bind host.
- `FOLIO_PORT` (default `8080`): Sync port (`0` for ephemeral).
- `FOLIO_ADMIN_TOKEN_FILE` (optional): Path to file containing the root admin bearer token. Omit to run sync-only with Admin API disabled.
- `FOLIO_ADMIN_PORT` (optional): Dedicated port for Admin API (recommended in Docker/production so reverse proxies only expose `FOLIO_PORT`).
- `FOLIO_ADMIN_HOST` (default `127.0.0.1`): Dedicated admin bind host.
- `FOLIO_REQUIRE_EXISTING_IDENTITY` (`1` to enable): Refuse to start against an empty volume.

Startup emits one JSON line on `stdout` (`event`, `url`, optional `adminUrl`, `adminEnabled`, `instanceFingerprint`) and never logs secrets.

### Storage Layout (`FOLIO_DIR`)

```text
<FOLIO_DIR>/
├── meta.sqlite              # Instance identity, spaces, block index, admin sessions, idempotency, audit log (WAL + synchronous=FULL)
└── spaces/
    └── <internal_id>/       # Random 128-bit hex directory (never reuses deleted space IDs)
        ├── blobs/<sha256>   # Immutable encrypted block files (fsync + atomic rename)
        └── tmp/             # In-flight upload temp files (cleaned on request end and startup)
```

## HTTP API

All errors return non-2xx JSON: `{ "error": "<code>", "message": "<detail>", "requestId": "<id>" }`.
Every response includes `x-request-id`, `x-content-type-options: nosniff`, and `cache-control: no-store`.

### Public / Health Endpoints

- `GET /healthz` -> `200 { ok: true, status: "alive" }`
- `GET /readyz` -> `200 { ok: true, ready: true, instanceFingerprint, protocolVersion, supportedProtocols, modes }` (never exposes space names, keys, or host paths)
- `GET /v1/info` -> `200 { instanceFingerprint, version, protocolVersion, supportedProtocols, modes }`

### Sync Endpoints (Space Bearer Auth)

Scope IDs must match `^[A-Za-z0-9_-]{1,96}$`. Block IDs must be 64 lowercase hex characters equal to the SHA-256 of the raw wire bytes.
Authentication uses constant-time SHA-256 comparison (`Authorization: Bearer <space-token>`). Unknown space and bad token both return identical `401 unauthorized` to prevent space enumeration.

- `GET /v1/spaces/{space}/blocks`
  - Returns `200 { blocks: [{ id: string, kind: "journal"|"snapshot"|"blob", size: number }] }` in deterministic insertion order (`seq ASC`).
  - Returns `403 mode_disallows_storage` for `peer` spaces.
- `PUT /v1/spaces/{space}/blocks/{id}`
  - Required header: `x-folio-kind: journal | snapshot | blob`.
  - Optional header: `x-folio-policy-version: <int>` (returns `409 stale_policy_version` if mismatched).
  - Buffers one block in memory, enforcing `maxBatchBytes` (`413`). Checks quota (`507`) and SHA-256 (`400 hash_mismatch`) before publishing from `tmp/`. Limit concurrent large uploads at the reverse proxy.
  - Idempotent re-PUT of an existing block with the same `kind` returns `200` without double-counting quota or extending journal TTL; conflicting `kind` returns `409 kind_conflict`.
- `GET /v1/spaces/{space}/blocks/{id}`
  - Returns `200 application/octet-stream` with exact stored bytes and `x-folio-kind` header.
- `DELETE /v1/spaces/{space}/blocks/{id}`
  - Removes one block and reclaims quota (allowed even when space is over quota).
- `DELETE /v1/spaces/{space}/blocks?filter=all|disallowed|expired`
  - Bulk cleanup for the space.
- `GET /v1/spaces/{space}/status`
  - Returns space mode, `policyVersion`, `maxBytes`, `maxBatchBytes`, `retentionMs`, `usedBytes`, `blockCount`, `overQuota`, eviction counters, and `instanceFingerprint`.

### Admin Endpoints (Admin Bearer Auth)

Enabled only when `FOLIO_ADMIN_TOKEN_FILE` is configured. Accepts either the root admin token or an active short-lived admin session token (`<= 30m`, non-sliding). Admin write routes check optional `x-folio-protocol-version` (`426 incompatible_version` if unsupported). Space creation and PATCH support `Idempotency-Key` (`409 idempotency_conflict` on parameter mismatch).

- `POST /v1/spaces`
  - Body: `{ space, tokenHash, mode: "hosted"|"journal"|"peer", maxBytes, retentionMs?, maxBatchBytes?, tenant? }`
  - `tokenHash`: 64 lowercase hex SHA-256 of the space bearer token.
  - Idempotent for identical config (`200`, `created: false`); `409 space_conflict` on differing config; `409 space_deleted` if space ID was previously deleted.
- `GET /v1/spaces` / `GET /v1/spaces/{space}`
- `PATCH /v1/spaces/{space}`
  - Body (all optional): `{ mode, maxBytes, retentionMs, maxBatchBytes, status: "active"|"suspended", tokenHash, expectedPolicyVersion, purge }`
  - Policy changes increment `policyVersion`. Lowering `maxBytes` below `usedBytes` keeps reads and deletes working while blocking new uploads (`507`). Suspending a space immediately blocks space reads and writes (`403 space_suspended`) while preserving blocks.
- `DELETE /v1/spaces/{space}`
  - Permanently removes the space and its blobs and tombstones the space ID so it cannot be reused.
- `POST /v1/spaces/{space}/purge`
  - Body: `{ filter?: "all" | "disallowed" | "expired" }`.
- `GET /v1/admin/overview`
- `GET /v1/admin/audit?space=&action=&requestId=&outcome=&limit=`
- `POST /v1/admin/gc`
- `GET /v1/admin/sessions`, `POST /v1/admin/sessions` (`{ ttlMs? }`), `DELETE /v1/admin/sessions/{id}`

## Storage Modes (Spec 003)

| Mode | Allowed Kinds | Quota Behavior | Retention |
| --- | --- | --- | --- |
| `hosted` | `journal`, `snapshot`, `blob` | Rejects new uploads (`507`) when `usedBytes + inFlight + size > maxBytes`; never auto-evicts baselines. | No TTL expiration. |
| `journal` | `journal` only (`snapshot`/`blob` -> `403`) | Rejects batch `> maxBatchBytes` (`413`) or `> maxBytes` (`507`); atomically evicts oldest complete blocks (FIFO) to stay `<= maxBytes`. | `retentionMs` (default 7d) from first persistence; re-upload never extends TTL; expired blocks become unreadable immediately. |
| `peer` | None (`403 mode_disallows_storage`) | `maxBatchBytes = 0`, zero business blocks stored or listed on server. | N/A |

Mode downgrades (`hosted` -> `journal` / `peer`) bump `policyVersion`, can purge disallowed blocks (`purge: true`, automatic on `peer`), and record `cleanup_pending` in SQLite so interrupted cleanups automatically finish on restart.

## Admin Provisioning CLI (`folio-admin`)

Local mode starts a temporary loopback server on a stopped volume. Supports both local provisioning (`--dir` / `FOLIO_DIR`) and remote Admin API calls (`--url` + `--admin-token-file` or `--admin-token-stdin`). Passing raw secret tokens as CLI flags (`--admin-token`, `--token`, `--secret`, `--password`) is explicitly forbidden and rejected.

```bash
# Initialize local volume and print instanceFingerprint
folio-admin init --dir /var/lib/folio

# Provision a hosted space locally and write the generated bearer token to a 0600 file
folio-admin space create \
  --dir /var/lib/folio \
  --space notes_main \
  --mode hosted \
  --max-bytes 1073741824 \
  --generate-token-out /tmp/notes_main.token

# Provision a journal space remotely via Admin API
folio-admin space create \
  --url http://127.0.0.1:8081 \
  --admin-token-file /run/secrets/folio-admin-token \
  --space runmark_sync \
  --mode journal \
  --max-bytes 104857600 \
  --max-batch-bytes 1048576 \
  --retention-ms 604800000 \
  --token-hash <64-hex-sha256>

# Inspect spaces, suspend/resume, adjust quota, purge, audit, gc
folio-admin space list --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token
folio-admin space update --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token --space notes_main --status suspended
folio-admin audit --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token --limit 50
folio-admin gc --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token
```

## Verification

Run the server test suite:

```bash
python3 scripts/test_server.py
```
