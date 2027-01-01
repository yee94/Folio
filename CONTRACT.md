# Folio v1 integration contract

The [embedded replication spec](specs/006-embedded-replication.md) (`folio.replication/1`) is implemented for F1–F5 in ABI v1.1 (`core/folio.h`, `core/index.ts`, `sdk/replication.ts`, and cross-language bindings). F6 optional hosted server endpoints are maintained independently in `server/`.

The embedded reducer uses Blood 0.0.28. The desktop TypeScript SDK exports both the native File/SQLite Space API (`sdk/index.ts`) and the embedded replication Bun binding (`sdk/replication.ts`, `@yee94/folio/replication`). See [Space API](sdk/index.ts), [Replication SDK](sdk/replication.ts), [C ABI](core/folio.h) and [server contract](server/README.md) for the versioned boundaries. Keep credentials and private configuration outside the repository.

## Multi-source replication, ABI 1.2

Version 0.2.0 preserves `folio.replication/1` and the existing replication mask. Test bit 6 (`FOLIO_CAP_PLANNER`) before resolving the four planner functions. Test bit 7 (`FOLIO_CAP_PART_READ`) and negotiate `partRead/1` in exchange hello before requesting individual parts. Older libraries can still run their supported single-source exchange. Bundle `sdk/planner.ts` alongside `sdk/replication.ts` and `core/{index,types}.ts`.

`folio_planner_open` takes [PlannerOptions](sdk/planner.ts) without `lib`. A single host executor owns the returned handle. Submit one UTF-8 JSON command at a time with `folio_planner_submit`. Read the indicated number of bytes via `folio_planner_read` before the next submission. Reads are repeatable and do not repeat transitions. Close the handle using `folio_planner_close` even when cancelled. All bindings use the same commands.

| Command | Result |
| --- | --- |
| `{kind:"update",sources,now}` | Replace authorized offers and resume blocked storage work. Omit `available` for a legacy vector-only probe. An explicit empty array means no intervals. |
| `{kind:"next",now}` | An array of newly issued actions. Honor the most recent wait deadline only. No deadline means no timer. `[]` leaves previous state intact. |
| `{kind:"report",event,now}` | Process one [PlannerEvent](sdk/planner.ts). Transfer progress is cumulative per lease. A failed commit uses the batch reference as `lease` and `reason:"storage"`. |
| `{kind:"progress"}` | Read per-partition counters. Sum byte counters across partitions for the whole plan. |
| `{kind:"cancel"}` | Discard in-flight and staged work. Drain release actions with `next`. |

Use one binding per plan and one target per scope. Reconstruct from durable state on restart. Times are monotonic milliseconds. Leases are valid before `expiresAt` and unique within the lifetime of the loaded library. Keep original envelopes by lease. Verify issuer, tenant, app, space, actor grant, scope, epochs and signature with `verifyEnvelope` before submitting decoded ops. The planner checks causal dependencies, identity, scope, sequence and byte bounds. It never authenticates a source announcement. Commit only while the grant and expected storage revision are valid. Persist the operations, vector and outbox atomically. Report the resulting vector before sending `applied`. A new authoritative storage revision can be supplied via `rebase`. Readonly partial views cannot acknowledge the partition.

With `manualWant:true`, route `fetch` to `exchange.want(ranges,byteLimit)` after the coverage exchange. The wire message remains `want`. `partRead:true` opts into negotiated `wantPart`. `need_part` asks the authorized source to use `readCheckpointPart` and `providePart`. A `part` reply carries the same identifiers and offset. Use the SHA-256 digest of the exact UTF-8 serialized signed manifest. Keep different manifests separate. `openCheckpointRecovery` uses the verified F5 importer for complete parts, including previously cached parts. `next(sources,limit)` selects one outstanding fragment per source and part. `null` means no assignable fragment. `install(host,requiredBlocksPresent)` verifies completeness and replays the local journal tail on an isolated candidate before the atomic switch. Abort by closing the recovery handle. A host may preserve the supplied cache across restarts. Legacy streams use the existing one-source manifest and chunk path.

`bun run test:planner` checks the temporal cases after `bun run build`. `FOLIO_NIGHTLY=1` expands the seed set to 0–999. `bun run simulate` compares document states with a single-source run and reports the peak reserved payload size, process RSS high-water mark, duplicate bytes and elapsed time.

## Data

The Bun FFI binding uses [reducer types](core/types.ts). Scope is a nonempty string representing one tenant/space/collection/partition binding. Actor is unique per writer instance per scope. Keys opaque strings. All counters safe integers. Input to Blood reducer is one UTF8 JSON byte buffer `{state:State,ops:Op[]}`. State `{scope:string,vector:Record<string,number>,heads:Record<string,Op[]>}`. Op `{scope:string,actor:string,seq:number,deps:Record<string,number>,key:string,kind:'put'|'delete'|'resolve',value:string}`. seq positive contiguous per actor in scope, deps includes all previously observed sequence maxima, missing=0. Delete has empty value. Multi-value register per key. Keep all concurrent tips (including deletes), deterministic actor then seq order. Resolve is a write observing the branches. Reject malformed/cross-scope, on missing deps reject whole batch (host retries ordered). Result JSON `{state:State}` or `{error:string}`. No data loss. All JSON keys are untrusted. Native exports are exposed via the `core/index.ts` function `reduce(state: State, ops: Op[]): State` loading Blood shared lib via Bun FFI. Build command `bash core/build.sh` from root. Library path build/libfolio.dylib (.so Linux, folio.dll Windows).

## Adapters

The `folio_file_cli` and `folio_sqlite_cli` packages operate on a directory or database path. The desktop SDK exports `Folio.file` and `Folio.sqlite` from `@yee94/folio`. Each space has an owner, independent device keys and owner-signed membership grants. Private space state lives in `SOURCE/.folio/` or `SOURCE.folio/`. Treat it as confidential and never reuse one device identity for two writers.

The File adapter uses relative POSIX keys and tagged values for text, JSON, UTF-16 and binary content. SQLite uses keys derived from the primary key and a selected set of columns. See [File](cli/file/README.md), [SQLite](cli/sqlite/README.md) and [progress](sdk/progress.md).

## Server and crypto

Use `GET /v2/info` to discover support for `folio.replication/1`. Version 2 spaces use scoped, expiring device grants and reject version 1 space credentials. Block listing binds each cursor to a fixed cut and grant. If a cursor expires or the journal has a gap, resume from a verified checkpoint. Only hosted spaces with a complete checkpoint can report independent recovery. See the [server contract](server/README.md) for device revocation, checkpoint publication and mode transitions.

`folio-server` is a standalone Blood process configured via FOLIO_DIR, FOLIO_PORT, FOLIO_HOST, FOLIO_ADMIN_TOKEN_FILE. Admin API only if configured, POST /v1/spaces JSON `{space:string,tokenHash:string,mode:'hosted'|'journal'|'peer',maxBytes:number}` bearer admin, tokenHash lowercase SHA256 of random space bearer. Scope IDs URL-safe [A-Za-z0-9_-] 1..96. Immutable encrypted blob store PUT/GET `/v1/spaces/{space}/blocks/{id}` 64 lowercase hex SHA256 of wire bytes. PUT header `x-folio-kind` journal|snapshot|blob. GET `/v1/spaces/{space}/blocks` -> `{blocks:{id:string,kind:string,size:number}[]}`. No pagination for initial compatibility, deterministic insertion order. Space bearer auth all, errors non-2xx JSON. Docker builds from the repository root.

The [native wire implementation](native/wire/wire.blood) signs and encrypts journal data. The server stores opaque blocks. Private keys stay on the device.
