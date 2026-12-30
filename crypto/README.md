# Folio Crypto (`crypto/`)

Native cryptographic primitives and separable authorization helpers for the Bun TypeScript host, built strictly on Node/Bun `node:crypto` (zero external runtime dependencies). All public methods are synchronous.

## Required Contract & PM Integration Exports (`crypto/index.ts`)

| Export | Signature | Description |
| --- | --- | --- |
| `generateKey` | `() => string` | Returns 32 CSPRNG bytes as 64 lowercase hex chars. |
| `seal` | `(key: string, scope: string, plain: Uint8Array, options?: SealOptions) => Uint8Array` | Per-message HKDF-SHA256 + AES-256-GCM authenticated encryption bound to `(version, epoch, scope, contentType)`. |
| `open` | `(key: string, scope: string, wire: Uint8Array, options?: OpenOptions) => Uint8Array` | Verifies authentication and decrypts `wire`; fails closed with `CryptoError` on any mismatch or tampering. |
| `generateIdentity` | `() => { publicKey: string; privateKey: string }` | Generates a raw 32-byte Ed25519 keypair encoded as 64 lowercase hex chars each. |
| `sign` | `(privateKey: string, data: Uint8Array) => Uint8Array` | Produces a 64-byte RFC 8032 Ed25519 signature over `data`. |
| `verify` | `(publicKey: string, data: Uint8Array, signature: Uint8Array) => boolean` | Verifies a 64-byte Ed25519 signature; fails closed (`false`) on malformed keys/lengths or invalid signatures. |

`seal` and `open` default `options.epoch = 1` and `options.contentType = 'block'`, so 3-argument calls match `CONTRACT.md` and `sdk/wire.ts` directly.

## Cryptographic Primitives & Wire Format

### Symmetric AEAD (`crypto/aead.ts`)
- **Algorithm**: `HKDF-SHA256` (per-message 16-byte random salt, 32-byte subkey) + `AES-256-GCM` (12-byte random IV, 16-byte auth tag).
- **Wire layout** (49 bytes overhead):
  ```
  [version: 1B = 0x01][epoch: 4B uint32be][salt: 16B][iv: 12B][ciphertext: N][authTag: 16B]
  ```
- **Domain & Scope Binding**:
  - `scope` and `contentType` are never emitted in plaintext on the wire.
  - HKDF `info` = length-prefixed frames `['folio:aead-key', version, epoch, scope, contentType]`.
  - GCM `AAD` = length-prefixed frames `['folio:aead-aad', header(33B), scope, contentType]`.
  - Cross-scope, cross-epoch, cross-content-type replay or any single-bit modification fails authentication.
- **Inspecting epoch before key lookup**: `inspectWireHeader(wire)` parses `{ version, epoch }` for multi-epoch keyring lookup; callers must still authenticate with `open()`.

### Writer Identity & Signatures (`crypto/identity.ts`)
- **Signing**: RFC 8032 Ed25519 via `node:crypto`, exporting/importing raw 32-byte keys with RFC 8410 DER prefixes so callers store compact 64-char hex strings.
- **Key Agreement**: X25519 (`generateKeyExchangePair`, `deriveKeyExchangePublicKey`) for scoped key grants, rejecting all-zero low-order shared secrets.
- **Actor ID**: `actorId(publicKey)` returns lowercase `sha256(publicKey.toLowerCase())` hex, matching `sdk/wire.ts`.

## Separable Helpers

### 1. Offline Signed Encrypted Batches (`crypto/batch.ts`)
For offline media exchange or transports that want built-in writer privacy, epoch keyring resolution, and policy enforcement in one step:
- `sealSignedBatch({ key, scope, identity, payload, epoch?, contentType? }) => Uint8Array`
  - Signs length-prefixed `['folio:batch:v1', scope, epoch, contentType, writerPublicKey, payload]` with Ed25519.
  - Wraps `[0x01][writerPublicKey: 32B][signature: 64B][payload]` inside `seal()`, keeping writer identity hidden on the wire.
- `openSignedBatch({ wire, scope, key?, keys?, epoch?, minEpoch?, contentType?, trustedWriters?, policy?, expectedOwner?, maxBatchSeq? }) => OpenedSignedBatch`
  - Resolves key from `keys` (keyring by epoch) or `key`, opens AEAD, validates writer authorization against `policy` and/or `trustedWriters`, and verifies the Ed25519 signature before returning `payload`.

### 2. Scoped Policy Approval & Rotation (`crypto/policy.ts`)
Implements signed, hash-chained space policies per Spec 001 D6 and Spec 003 D1/D4:
- `createSpacePolicy(owner, params)` — creates epoch-1 policy with `scope`, `storageMode` (`hosted | journal | peer`), optional `limits`, sorted `members`, and empty `revoked`.
- `approveMember(owner, current, member)` — adds or updates a member (`owner | writer | reader`, optional `canPublishSnapshot`, optional X25519 `encryptionPublicKey`), incrementing `policyEpoch` and chaining `prevPolicyHash`.
- `revokeMember(owner, current, targetPublicKey, { maxSeq?, newKey? })` — removes member, records `{ revokedAtPolicyEpoch, revokedAtKeyEpoch, maxSeq }`, increments both `policyEpoch` and `keyEpoch`, and returns `{ policy, key }`.
- `rotateSpaceKey(owner, current, { newKey? })` — increments `policyEpoch` and `keyEpoch` without changing membership.
- `updateStorageMode(owner, current, storageMode, { limits?, rotateKey?, newKey? })` — updates storage mode/limits with optional key rotation (e.g. Hosted downgrade).
- `verifySpacePolicy(policy, expectedScope, expectedOwner?)`, `verifyPolicyTransition(prev, next)`, `verifyPolicyChain(policies, expectedScope, expectedOwner?)` — fail-closed verification enforcing strict field allowlists, signature checks, monotonic `policyEpoch`, hash chaining, monotonic `keyEpoch`, mandatory key rotation on member removal, and revocation history preservation.
- `isAuthorizedForBatch(policy, writerPublicKey, { kind, keyEpoch, maxBatchSeq? })` — enforces reader-cannot-write (read key never proves write authority), snapshot publish permission, unknown future epoch rejection, and revoked-writer `maxSeq` boundary checks.
- `trustedWriterKeys(policy)` / `trustedSnapshotPublisherKeys(policy)` — convenience projections for wiring into `sdk/wire.ts` `Credentials.writers`.

### 3. Scoped Space Key Distribution (`crypto/grants.ts`)
- `createKeyGrant(owner, params)` / `openKeyGrant(grant, params)` — wraps a 32-byte hex space key for one recipient using ephemeral X25519 + HKDF-SHA256 + AES-256-GCM (AAD bound to `scope`, `policyEpoch`, `keyEpoch`, `owner`, `recipientIdentity`, `recipientEncryptionKey`, `ephemeralPublicKey`) and signs the grant with the owner's Ed25519 key.
- `distributeSpaceKey(owner, policy, spaceKey)` — generates signed key grants exclusively for currently active members in `policy` with `encryptionPublicKey`; revoked members never receive rotated keys.

## Integration Notes for PM / Hosts
- `sdk/wire.ts` imports `sealSignedBatch`, `openSignedBatch`, and `actorId` from `../crypto` (and the low-level `generateKey`, `seal`, `open`, `generateIdentity`, `sign`, `verify` contract exports remain directly available for hosts/tests).
- When wiring multi-epoch rotation or policy approval into `sdk/`, pass `trustedWriterKeys(verifiedPolicy)` into `Credentials.writers`, or pass a verified `SignedSpacePolicy` + epoch `KeyRing` into `openSignedBatch`.
- Never pass keys or private material as CLI arguments or log them; `CryptoError` messages include machine-readable error codes (`err.code` and message prefix) and intentionally omit key bytes.

## Honest Scope & Boundaries
- **Key storage / HSM / Keychain**: Owned by the host platform (Spec 001 D1); this module operates on in-memory hex keys and best-effort zeroes intermediate raw key/secret buffers (`Uint8Array.fill(0)`), though JS strings remain subject to V8/JSC GC.
- **Native Blood / C ABI crypto**: This package targets the Bun TS host. Cross-language native/mobile bindings (iOS/Android/C) are separate per Spec 004.
- **Post-revocation offline guarantees**: Per Spec 001 D6, cryptography prevents revoked devices from reading newly rotated epochs and rejects post-boundary writes once a peer learns the new policy, but cannot recall already-decrypted plaintext or force air-gapped devices to observe revocation immediately.
