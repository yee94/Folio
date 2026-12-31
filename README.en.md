# Folio

[中文](README.md) | **English**

**Folio is an embeddable, offline-first sync SDK written in [Blood](https://github.com/anomalyco/blood).** Use the same native core on macOS, Linux, Windows, iOS and Android to merge changes to your app’s own data. Embedding Folio [added about **0.47 MiB**](#package-sizes) to the sample Swift executable on both iOS and macOS. The core processed **318,282 operations/s** in the local batch benchmark below.

[Download](https://github.com/yee94/Folio/releases) · [Native SDK](#native-sdk) · [Performance](#performance) · [Package sizes](#package-sizes) · [Markdown](#markdown) · [SQLite](#sqlite)

![Offline, a laptop adds “Sunrise” to a journal entry and a phone adds an orange bookmark. After syncing with Folio, both devices show the new text and the bookmark.](assets/folio-offline-en.webp)

**Edit an entry on your laptop and bookmark the same entry on your phone.** This journal app uses separate keys for the text and bookmark. When the devices reconnect, the app exchanges changes and Folio merges them on each device. The phone gets the new text and the laptop gets the bookmark.

## Native SDK

- **Bring your own data model.** Map settings, bookmarks or tasks to keys and operations. Each scope keeps its own state and version vector.
- **Merge offline edits.** Each operation records a device ID, sequence number and dependencies. Replicas converge on the same result from the same valid history. Concurrent versions remain available for conflict resolution.
- **Run in process.** [C ABI v1](core/folio.h), [Swift](bindings/swift/Sources/Folio/Folio.swift) and [Kotlin](bindings/android/kotlin/dev/yee94/folio/Folio.kt) expose the same `folio_core` engine. Stage a batch, read the result in chunks, then commit or abort. No background service is required.

![File and SQLite adapters and apps using the C ABI, Swift or Kotlin share the same Folio Core SDK. Written in Blood, it handles merges, version vectors and transactions.](assets/folio-core-sdk.webp)

### Example — Sync an editor’s dark theme to a phone

You switch to dark mode on your laptop while offline. The editor records `editor.theme = dark` and sends that operation to your phone when it reconnects. Folio merges the change into the phone’s local replica. The editor reads `dark` and switches themes.

```mermaid
sequenceDiagram
    participant A as Laptop editor
    participant B as Phone editor
    participant F as Folio SDK on phone
    A->>A: Change theme offline, commit locally and save the operation
    A->>B: Send the operation through the app on reconnect
    B->>F: submitBatch(changes) to stage the change
    B->>F: readResult() to inspect the merge
    F-->>B: editor.theme = dark
    B->>F: commit() to update the local replica
    B->>F: readState() to get the committed state
    F-->>B: Return restorable replica state
    B->>B: Save state and switch to dark mode
```

<details>
<summary>Swift example · Simulate two devices in one process</summary>

Two empty replicas apply the same operation. Passing `changes` directly simulates network delivery. The final check compares the committed states.

```swift
import Folio

let laptop = try FolioInstance(scope: "preferences")
defer { laptop.close() }
let phone = try FolioInstance(scope: "preferences")
defer { phone.close() }
let changes = """
[{"scope":"preferences","actor":"laptop","seq":1,"deps":{},
  "key":"editor.theme","kind":"put","value":"dark"}]
"""

_ = try laptop.submitBatch(changes)
try laptop.commit()

_ = try phone.submitBatch(changes)
let result = try phone.readResult()
print(String(decoding: result, as: UTF8.self))
try phone.commit()
let state = try phone.readState()
let original = try laptop.readState()
print(state == original)  // true
```

The first operation has `actor` set to `laptop`, `seq` set to `1` and no dependencies. Persist `state` and restore the replica with `FolioInstance(stateJSON: state)` on restart.

</details>

**Folio handles merges and transactions. Your app manages device identity, sequence numbers, keys, transport and persistence.** [C example](bindings/c/folio_example.c) · [Integration guide](bindings/README.md)

## Desktop SDK and adapters

Folio ships two ready-to-use adapters. **File** handles ordinary files, including Markdown, code and images. **SQLite** tracks rows by primary key and can share selected columns. Both provide CLI commands for pairing, encrypted transfer and continuous sync. For a different storage model, map your changes to native SDK operations.

Desktop apps can import `@yee94/folio` from source or the desktop bundle. This example opens a paired folder and runs one sync using `folio-file` on `PATH`. For databases use `Folio.sqlite.open()`.

```ts
import { Folio } from '@yee94/folio'

const space = await Folio.file.open('/Users/me/Notes')
try {
  await space.sync()
} finally {
  space.close()
}
```

[TypeScript examples](scripts/test-space-sdk.ts) · [C / Swift](bindings/README.md) · [Android / Kotlin](bindings/android/README.md) · [Progress events](sdk/progress.md)

## Performance

**CLI sync, RC8.** Median of 10 runs on an Apple M4 Pro with 64 GiB RAM. Two local replicas exchanged encrypted changes via a directory. Timing covers both `sync` processes, from startup on A until B finishes writing. Pairing and verification are outside the timer. Each run checks all destination data.

| Workload | Initial sync | Update one item |
| --- | ---: | ---: |
| 100 Markdown files, 1 KiB each | 660.5 ms | 70.1 ms |
| 1,000 SQLite rows, 100-byte body each | 69.6 ms | 60.4 ms |

[Reproduce](benchmarks/cli_roundtrip.py) with both CLIs on `PATH` using `python3 benchmarks/cli_roundtrip.py`. Network latency varies by deployment.

**Core benchmark.** The [10-round baseline](benchmarks/results/baseline.md) at `33469d8` used Bun 1.5.0 and the Blood core on M4 Pro, excluding disk and network I/O.

| Workload | Result |
| --- | ---: |
| Encode, decode and apply 1,000 operations | 3.142 ms median · 318,282 ops/s |
| Apply 125 mixed changes across two replicas | 0.857 ms median |
| Single change, 100 B or 4 KiB | 0.041 ms P95 |

## Package sizes

### Embedded SDK footprint

We built the same minimal Swift host with and without RC8 using Xcode 27.3 and measured the uncompressed executables after linking and stripping. The integrated build includes the Swift binding and statically links the native core to submit a batch, read the result and commit it.

| Target | Without Folio | With Folio | Increase |
| --- | ---: | ---: | ---: |
| iOS 17.4 arm64 | 67,088 B | 559,520 B | **481 KiB** |
| macOS 15 arm64 | 51,096 B | 546,392 B | **484 KiB** |

[Reproduce the measurement](benchmarks/linked-size.sh) with `bash benchmarks/linked-size.sh <extracted-apple-sdk>`. The increase depends on the APIs used and build settings.

### Downloads

[RC8 downloads](https://github.com/yee94/Folio/releases/tag/v0.1.0-rc.8), compressed. The desktop bundle includes the native library, CLIs and a reference host. The Apple package includes the XCFramework and Swift sources.

| Platform | SDK bundle | File CLI | SQLite CLI | Server + admin |
| --- | ---: | ---: | ---: | ---: |
| macOS arm64 | 3.60 MiB | 0.96 MiB | 0.98 MiB | 0.99 MiB |
| Linux x64 | 3.84 MiB | 1.04 MiB | 1.06 MiB | 1.05 MiB |
| Windows x64 | 3.98 MiB | 1.07 MiB | 1.10 MiB | 1.11 MiB |
| iOS / macOS arm64 | 1.79 MiB | — | — | — |
| Android arm64-v8a | 251 KiB | — | — | — |

## Two examples

Both examples use the bundled adapters. Choose a direct connection, a shared folder or a self-hosted server.

### Markdown

Download `folio-file-<platform>.tar.gz` from [Releases](https://github.com/yee94/Folio/releases), verify it against `SHA256SUMS`, and extract it. Choose `darwin-arm64` for Apple silicon, `linux-x86_64` for Linux x64, or `windows-x86_64` for Windows x64. The CLI runs without Node.js or Bun.

> **Deletions sync too.** Start with a copy of your data. Recreate any space metadata and invitations from RC6 or earlier.

On macOS or Linux, open a terminal in the directory containing `folio-file` and run the whole block. Two folders, `a` and `b`, act as separate computers. They exchange encrypted changes through `exchange`. A sends a note to B, then B adds a reply and sends it back.

```sh
(
set -eu
demo=$(mktemp -d)
trap 'rm -rf "$demo"' EXIT
mkdir "$demo/a" "$demo/b" "$demo/exchange"
printf 'Hello from A\n' > "$demo/a/Notes.md"

./folio-file init "$demo/a" --exchange "$demo/exchange"
key=$(./folio-file request "$demo/b")
./folio-file invite "$demo/a" "$key" "$demo/b.folio-invite"
./folio-file join "$demo/b" "$demo/b.folio-invite" --exchange "$demo/exchange"

./folio-file sync "$demo/a"
./folio-file sync "$demo/b"
printf 'Hello from B\n' >> "$demo/b/Notes.md"
./folio-file sync "$demo/b"
./folio-file sync "$demo/a"
cat "$demo/a/Notes.md"
)
```

These last two lines confirm the round trip. The script removes the temporary folders on exit.

```text
Hello from A
Hello from B
```

### SQLite

Download and extract `folio-sqlite-<platform>.tar.gz`. On macOS or Linux with the SQLite library and `sqlite3` installed, run this from the extracted directory. A shares `id` and `title` while keeping `local_note` private.

```sh
(
set -eu
demo=$(mktemp -d)
trap 'rm -rf "$demo"' EXIT
mkdir "$demo/exchange"
for db in a b; do
  sqlite3 "$demo/$db.db" 'CREATE TABLE notes(id TEXT PRIMARY KEY, title TEXT, local_note TEXT);'
done
sqlite3 "$demo/a.db" "INSERT INTO notes VALUES('n1','Folio','local only');"

./folio-sqlite init "$demo/a.db" --tables notes --columns id,title --exchange "$demo/exchange"
key=$(./folio-sqlite request "$demo/b.db")
./folio-sqlite invite "$demo/a.db" "$key" "$demo/b.folio-invite"
./folio-sqlite join "$demo/b.db" "$demo/b.folio-invite" --exchange "$demo/exchange"
./folio-sqlite sync "$demo/a.db"
./folio-sqlite sync "$demo/b.db"
sqlite3 "$demo/b.db" 'SELECT * FROM notes;'
)
```

The last line should be `n1|Folio|`. The empty third field confirms that B received the title without the private note. B inherits the column selection from the invitation.

Include every primary key column. Omitted columns must allow nulls or have defaults. Omitting `--tables` selects all ordinary application tables. [Full SQL example](cli/sqlite/README.md)

## Connect two computers

Suppose A already has a `~/Notes` folder and B wants a copy. Put `folio-file` on both machines’ `PATH` and replace `192.168.1.10` with A’s LAN address. Each folder or database has its own sync space. Pair each new device once per space.

**1. Create the space on A and generate a public key on B.** Run each command on the indicated computer. Send B’s public key to A.

```sh
# A
folio-file init ~/Notes
```

```sh
# B
mkdir -p ~/Notes
folio-file request ~/Notes
```

**2. On A, verify B’s key, issue an invitation and keep the listener running.** Replace `PUBLIC_KEY` with B’s key. The invitation contains secrets. Send it over a trusted encrypted channel and keep it outside the synced folder.

```sh
folio-file invite ~/Notes PUBLIC_KEY ~/b.folio-invite
folio-file listen ~/Notes 192.168.1.10:9090
```

**3. On B, save the invitation in your home directory, join and sync.** `sync` runs once. Check `~/Notes` on B. For continuous two-way sync, leave A listening and run `folio-file watch ~/Notes` on B.

```sh
folio-file join ~/Notes ~/b.folio-invite --peer 192.168.1.10:9090
folio-file sync ~/Notes --progress
```

### What if the computers are on different networks?

| Situation | Setup |
| --- | --- |
| Both use [Tandem](https://github.com/yee94/tandem) with system name resolution | Listen on `127.0.0.1:9090` on A. On B use `--peer macmini.tandem:9090`, replacing `macmini` with A’s device name. |
| You have a shared drive, cloud folder or USB drive | Add `--exchange DIR` to `init` and `join` as in the local demo. Point both at the same exchange folder. Run `sync` on the writer first, then on the other computer once the encrypted files arrive. |
| The computers are rarely online together | [Deploy folio-server and provision a space](deploy/README.md). Add `--hosted https://sync.example.com` to `init` and `join` using your server URL. Run `watch` on both computers. |

## Before using real data

- **Files** Folio syncs visible regular files and skips hidden entries, symlinks and databases. It can merge non-overlapping text edits and preserves the original bytes of images and PDFs. [File rules](cli/file/README.md)
- **Conflicts** Run `folio-file conflicts ~/Notes` to inspect branches. Pick a version with `folio-file resolve ~/Notes --keep Notes.md ACTOR:SEQ`, then run `sync` again.
- **Backups** Back up your data together with `~/Notes/.folio/` or `app.db.folio/`. This metadata includes private keys. Give each new device its own identity.
- **Limits** Each uncompressed batch or snapshot is limited to 64 MiB. Online member revocation and automatic key rotation are unavailable. The cryptographic implementation has not been independently audited.

Further reading in Chinese · [Recovery, rate limits and builds](REFERENCE.md) · [Server](server/README.md) · [Admin CLI](cli/admin/README.md) · [Benchmarks](benchmarks/README.md)
