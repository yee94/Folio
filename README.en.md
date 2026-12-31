# Folio

[中文](README.md) | **English**

**Edit notes or app data offline on multiple devices and sync changes both ways when you reconnect.** Use `folio-file` for folders and `folio-sqlite` for database rows keyed by primary key. Run the native CLIs directly or embed the sync engine in your app.

![Two computers exchange encrypted changes directly, through a shared folder, or via a self-hosted server. Notes.md and app.db sync separately.](assets/folio-sync.webp)

[Download a prerelease](https://github.com/yee94/Folio/releases) · [Connect two computers](#connect-two-computers) · [Sync SQLite rows](#sync-sqlite-rows) · [Embed Folio](#embed-folio) · [Reference in Chinese](REFERENCE.md)

## Try it on one computer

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

## Sync SQLite rows

Download `folio-sqlite-<platform>.tar.gz` and make sure the system SQLite library is available. Create compatible tables on both devices first. Given `notes(id TEXT PRIMARY KEY, title TEXT, local_note TEXT)`, run this on A to share titles while keeping annotations local.

```sh
folio-sqlite init app.db --tables notes --columns id,title
```

Follow the direct connection steps starting with `request` on B. Replace `folio-file` with `folio-sqlite` and `~/Notes` with each device’s database path. B inherits the column selection from the invitation. After syncing, run `SELECT * FROM notes` on B. New rows should contain `id` and `title` with an empty `local_note`.

Include every primary key column. Omitted columns must allow nulls or have defaults. Omitting `--tables` selects all ordinary application tables. [Full SQL example](cli/sqlite/README.md)

## Embed Folio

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

Mobile bindings handle merges, transactions and chunk reads. Your app manages file access, networking, key storage and lifecycle.

## Before using real data

- **Files** Folio syncs visible regular files and skips hidden entries, symlinks and databases. It can merge non-overlapping text edits and preserves the original bytes of images and PDFs. [File rules](cli/file/README.md)
- **Conflicts** Run `folio-file conflicts ~/Notes` to inspect branches. Pick a version with `folio-file resolve ~/Notes --keep Notes.md ACTOR:SEQ`, then run `sync` again.
- **Backups** Back up your data together with `~/Notes/.folio/` or `app.db.folio/`. This metadata includes private keys. Give each new device its own identity.
- **Limits** Each uncompressed batch or snapshot is limited to 64 MiB. Online member revocation and automatic key rotation are unavailable. The cryptographic implementation has not been independently audited.

Further reading in Chinese · [Recovery, rate limits and builds](REFERENCE.md) · [Server](server/README.md) · [Admin CLI](cli/admin/README.md) · [Benchmarks](benchmarks/README.md)
