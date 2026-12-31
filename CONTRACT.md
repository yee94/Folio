# Folio v1 integration contract

The [embedded replication spec](specs/006-embedded-replication.md) (`folio.replication/1`) is implemented for F1–F5 in ABI v1.1 (`core/folio.h`, `core/index.ts`, `sdk/replication.ts`, and cross-language bindings). F6 optional hosted server endpoints are maintained independently in `server/`.

The embedded reducer uses Blood 0.0.28. The desktop TypeScript SDK exports both the native File/SQLite Space API (`sdk/index.ts`) and the embedded replication Bun binding (`sdk/replication.ts`, `@yee94/folio/replication`). See [Space API](sdk/index.ts), [Replication SDK](sdk/replication.ts), [C ABI](core/folio.h) and [server contract](server/README.md) for the versioned boundaries. Keep credentials and private configuration outside the repository.

## Data

The Bun FFI binding uses [reducer types](core/types.ts). Scope is a nonempty string representing one tenant/space/collection/partition binding. Actor is unique per writer instance per scope. Keys opaque strings. All counters safe integers. Input to Blood reducer is one UTF8 JSON byte buffer `{state:State,ops:Op[]}`. State `{scope:string,vector:Record<string,number>,heads:Record<string,Op[]>}`. Op `{scope:string,actor:string,seq:number,deps:Record<string,number>,key:string,kind:'put'|'delete'|'resolve',value:string}`. seq positive contiguous per actor in scope, deps includes all previously observed sequence maxima, missing=0. Delete has empty value. Multi-value register per key. Keep all concurrent tips (including deletes), deterministic actor then seq order. Resolve is a write observing the branches. Reject malformed/cross-scope, on missing deps reject whole batch (host retries ordered). Result JSON `{state:State}` or `{error:string}`. No data loss. All JSON keys are untrusted. Native exports are exposed via the `core/index.ts` function `reduce(state: State, ops: Op[]): State` loading Blood shared lib via Bun FFI. Build command `bash core/build.sh` from root. Library path build/libfolio.dylib (.so Linux, folio.dll Windows).

## Adapters

The `folio_file_cli` and `folio_sqlite_cli` packages operate on a directory or database path. The desktop SDK exports `Folio.file` and `Folio.sqlite` from `@yee94/folio`. Each space has an owner, independent device keys and owner-signed membership grants. Private space state lives in `SOURCE/.folio/` or `SOURCE.folio/`. Treat it as confidential and never reuse one device identity for two writers.

The File adapter uses relative POSIX keys and tagged values for text, JSON, UTF-16 and binary content. SQLite uses keys derived from the primary key and a selected set of columns. See [File](cli/file/README.md), [SQLite](cli/sqlite/README.md) and [progress](sdk/progress.md).

## Server and crypto

Use `GET /v2/info` to discover support for `folio.replication/1`. Version 2 spaces use scoped, expiring device grants and reject version 1 space credentials. Block listing binds each cursor to a fixed cut and grant. If a cursor expires or the journal has a gap, resume from a verified checkpoint. Only hosted spaces with a complete checkpoint can report independent recovery. See the [server contract](server/README.md) for device revocation, checkpoint publication and mode transitions.

`folio-server` is a standalone Blood process configured via FOLIO_DIR, FOLIO_PORT, FOLIO_HOST, FOLIO_ADMIN_TOKEN_FILE. Admin API only if configured, POST /v1/spaces JSON `{space:string,tokenHash:string,mode:'hosted'|'journal'|'peer',maxBytes:number}` bearer admin, tokenHash lowercase SHA256 of random space bearer. Scope IDs URL-safe [A-Za-z0-9_-] 1..96. Immutable encrypted blob store PUT/GET `/v1/spaces/{space}/blocks/{id}` 64 lowercase hex SHA256 of wire bytes. PUT header `x-folio-kind` journal|snapshot|blob. GET `/v1/spaces/{space}/blocks` -> `{blocks:{id:string,kind:string,size:number}[]}`. No pagination for initial compatibility, deterministic insertion order. Space bearer auth all, errors non-2xx JSON. Docker builds from the repository root.

The [native wire implementation](native/wire/wire.blood) signs and encrypts journal data. The server stores opaque blocks. Private keys stay on the device.
