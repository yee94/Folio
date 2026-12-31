# `folio-admin` (Pure Blood Admin CLI)

`folio-admin` is the pure Blood replacement for `bun server/cli.ts`. It manages Folio self-hosted servers over HTTP via system `curl` (`--config -` stdin, never placing bearer tokens on the process command line) and supports local `--dir` operations through an ephemeral loopback `folio-server` subprocess.

## Build

```bash
blood build fadmin.main --release -o build/folio-admin
```

The package (`cli/admin/`) depends only on Blood `std` and system `curl`. It has no Bun, JavaScript, SQLite, or `folio_server` compile-time dependency.

## Quick Reference

```bash
# Show JSON usage
folio-admin --help

# Initialize a local volume and print instanceId / instanceFingerprint / ready
folio-admin init --dir /var/lib/folio

# Provision a hosted space locally (writes a 0600 bearer token file exclusively)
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

# Pass admin token over stdin instead of a file path
cat /run/secrets/folio-admin-token | folio-admin overview \
  --url http://127.0.0.1:8081 \
  --admin-token-stdin

# Inspect, update, purge, delete, audit, gc, and manage admin sessions
folio-admin space list --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token
folio-admin space get --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token --space notes_main
folio-admin space update --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token --space notes_main --status suspended --expected-policy-version 1
folio-admin space purge --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token --space notes_main --filter expired
folio-admin space delete --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token --space notes_main
folio-admin audit --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token --limit 50
folio-admin gc --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token
folio-admin session list --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token
folio-admin session create --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token --ttl-ms 600000
folio-admin session revoke --url http://127.0.0.1:8081 --admin-token-file /run/secrets/folio-admin-token --id <session-id>
```

## Migration from `bun server/cli.ts`

Replace `bun server/cli.ts` with `folio-admin`. All existing commands, flags, environment variables, JSON output shapes, and error codes are preserved:

| `bun server/cli.ts` | `folio-admin` | Notes |
| --- | --- | --- |
| `bun server/cli.ts help` / `--help` | `folio-admin help` / `--help` / `-h` | Prints JSON `{"usage":[...]}` |
| `bun server/cli.ts init --dir <dir>` | `folio-admin init --dir <dir>` | Returns `{ instanceId, instanceFingerprint, ready }` |
| `bun server/cli.ts overview ...` | `folio-admin overview ...` | `GET /v1/admin/overview` |
| `bun server/cli.ts space create ...` | `folio-admin space create ...` | `POST /v1/spaces`; supports `--token-hash`, `--token-hash-file`, `--generate-token-out`, `--idempotency-key` |
| `bun server/cli.ts space list ...` | `folio-admin space list ...` | `GET /v1/spaces` |
| `bun server/cli.ts space get --space <id>` | `folio-admin space get --space <id>` | `GET /v1/spaces/{space}` |
| `bun server/cli.ts space update --space <id> ...` | `folio-admin space update --space <id> ...` | `PATCH /v1/spaces/{space}`; supports `--purge`, `--expected-policy-version`, `--idempotency-key` |
| `bun server/cli.ts space delete --space <id>` | `folio-admin space delete --space <id>` | `DELETE /v1/spaces/{space}` |
| `bun server/cli.ts space purge --space <id> [--filter ...]` | `folio-admin space purge --space <id> [--filter ...]` | `POST /v1/spaces/{space}/purge` |
| `bun server/cli.ts audit [...]` | `folio-admin audit [...]` | `GET /v1/admin/audit`; adds optional `--outcome <ok\|denied\|error>` |
| `bun server/cli.ts gc` | `folio-admin gc` | `POST /v1/admin/gc` |
| *(new)* | `folio-admin session list\|create\|revoke` | Manages `/v1/admin/sessions` |

### Environment Variables

- `FOLIO_ADMIN_TOKEN_FILE`: Default admin token file path for `--url` mode when `--admin-token-file` and `--admin-token-stdin` are not set.
- `FOLIO_DIR`: Default storage directory for local mode when `--url` and `--dir` are not set. (`--url` always takes precedence over `FOLIO_DIR`, matching `server/cli.ts`.)
- `FOLIO_SERVER_BIN`: Optional path to the native `folio-server` executable used by local `--dir` mode.

### Local `--dir` Mode Behavior and Differences

In `server/cli.ts`, `--dir` opened `meta.sqlite` directly in-process via `bun:sqlite`. In `folio-admin`, `--dir` stays decoupled from SQLite/server internals by spawning an ephemeral native `folio-server` subprocess bound to `127.0.0.1:0` with a freshly generated one-shot admin token file (mode `0600`), issuing the same HTTP Admin API call over loopback, then terminating (`SIGTERM` with fallback `SIGKILL`) and removing the temporary token file.

`folio-server` lookup order for `--dir` mode:
1. `--server-bin <path>`
2. `FOLIO_SERVER_BIN`
3. Sibling `folio-server` next to the running `folio-admin` binary
4. `./build/folio-server`
5. `folio-server` on `PATH`

Notable differences vs `bun server/cli.ts`:
- **Live server preference**: Against an already-running server, prefer `--url` + `--admin-token-file` (or `--admin-token-stdin`) instead of `--dir`.
- **Local audit actor**: Operations in `--dir` mode are audited by the loopback `folio-server` as root admin (`root` / `admin:root`) rather than `cli:local`.
- **Failed `--generate-token-out` cleanup**: If `space create` or `space update` fails after generating a new token file, `folio-admin` removes the newly created token file so a retry does not hit an existing-file conflict.
- **Boolean flags**: `--help`, `--admin-token-stdin`, and `--purge` never consume a following positional argument, so flags may appear before or after command names.
- **Runtime dependency**: Requires system `curl` on `PATH` (same as `folio-sqlite` / `folio-markdown` HTTP transport); local `--dir` mode also requires the native `folio-server` binary.

## Security Guarantees

- Passing raw secrets on the command line (`--admin-token`, `--token`, `--secret`, `--password`) is always rejected with `secret_cli_arg_forbidden`.
- All `curl` headers, URLs, and JSON bodies are passed over stdin (`curl --config -`) and zeroized in memory immediately after use.
- Redirects are disabled (`--proto =http,https --proto-redir -all`) and response sizes are bounded (16 MiB cap).
- `--generate-token-out <file>` creates the file exclusively (`O_CREAT | O_EXCL`, mode `0600`) and never prints the generated raw token to stdout or stderr.
- On error, `folio-admin` exits with code `1` and writes a single JSON line `{"error":"<code>","message":"<detail>"}` to `stderr`.
