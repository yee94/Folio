import { describe, expect, test } from 'bun:test'
import {
  AEAD_OVERHEAD,
  CryptoError,
  actorId,
  approveMember,
  canPublishSnapshot,
  canRead,
  canWrite,
  canonicalJson,
  constantTimeEqual,
  createKeyGrant,
  createSpacePolicy,
  deriveKeyExchangePublicKey,
  derivePublicKey,
  deriveSubkey,
  distributeSpaceKey,
  encodeFrames,
  generateIdentity,
  generateKey,
  generateKeyExchangePair,
  hashPolicy,
  inspectWireHeader,
  isAuthorizedForBatch,
  open,
  openKeyGrant,
  openSignedBatch,
  revokeMember,
  rotateSpaceKey,
  seal,
  sealSignedBatch,
  sha256,
  sha256Hex,
  sign,
  trustedSnapshotPublisherKeys,
  trustedWriterKeys,
  updateStorageMode,
  verify,
  verifyPolicyChain,
  verifyPolicyTransition,
  verifySpacePolicy,
} from './index'
import { pack, unpack, type Credentials, type Packet } from '../sdk/wire'

function expectCryptoError(fn: () => unknown, code: string): void {
  try {
    fn()
    throw new Error(`Expected CryptoError(${code}) but succeeded`)
  } catch (err) {
    expect(err).toBeInstanceOf(CryptoError)
    expect((err as CryptoError).code).toBe(code)
  }
}

describe('AEAD contract (generateKey, seal, open)', () => {
  test('generateKey returns 32 random bytes as 64 lowercase hex chars', () => {
    const k1 = generateKey()
    const k2 = generateKey()
    expect(k1).toMatch(/^[0-9a-f]{64}$/)
    expect(k2).toMatch(/^[0-9a-f]{64}$/)
    expect(k1).not.toBe(k2)
  })

  test('seal/open roundtrip across empty, small, large, and non-zero byteOffset subarrays', () => {
    const key = generateKey()
    const scope = 'tenant-a_space-01'

    const empty = new Uint8Array(0)
    const emptyWire = seal(key, scope, empty)
    expect(emptyWire.byteLength).toBe(AEAD_OVERHEAD)
    expect(open(key, scope, emptyWire)).toEqual(empty)

    const backing = new Uint8Array(256)
    for (let i = 0; i < backing.length; i++) backing[i] = i
    const slice = backing.subarray(37, 193)
    const wire = seal(key, scope, slice)
    expect(wire.byteLength).toBe(slice.byteLength + AEAD_OVERHEAD)

    // Verify open also handles a wire slice with non-zero byteOffset
    const padded = new Uint8Array(wire.byteLength + 23)
    padded.fill(0xaa)
    padded.set(wire, 11)
    const wireSlice = padded.subarray(11, 11 + wire.byteLength)
    expect(open(key, scope, wireSlice)).toEqual(slice)

    // Larger payload (256 KiB)
    const big = new Uint8Array(256 * 1024)
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff
    const bigWire = seal(key, scope, big)
    expect(open(key, scope, bigWire)).toEqual(big)
  })

  test('seal uses fresh salt & IV (IND-CPA) and does not leak scope or plaintext', () => {
    const key = generateKey()
    const scope = 'secret-scope-identifier-99'
    const plain = new TextEncoder().encode('confidential folio document body')
    const w1 = seal(key, scope, plain)
    const w2 = seal(key, scope, plain)
    expect(w1).not.toEqual(w2)

    const wireText = Buffer.from(w1).toString('latin1')
    expect(wireText.includes(scope)).toBe(false)
    expect(wireText.includes('confidential')).toBe(false)
  })

  test('open rejects wrong key, wrong scope, wrong epoch, wrong contentType, and any bit flip', () => {
    const keyA = generateKey()
    const keyB = generateKey()
    const scopeA = 'space-alpha'
    const scopeB = 'space-beta'
    const plain = new TextEncoder().encode('payload-for-alpha')
    const wire = seal(keyA, scopeA, plain, { epoch: 2, contentType: 'snapshot' })

    expect(inspectWireHeader(wire)).toEqual({ version: 1, epoch: 2 })
    expect(open(keyA, scopeA, wire, { epoch: 2, contentType: 'snapshot' })).toEqual(plain)

    expectCryptoError(() => open(keyB, scopeA, wire, { epoch: 2, contentType: 'snapshot' }), 'authentication_failed')
    expectCryptoError(() => open(keyA, scopeB, wire, { epoch: 2, contentType: 'snapshot' }), 'authentication_failed')
    expectCryptoError(() => open(keyA, scopeA, wire, { epoch: 1, contentType: 'snapshot' }), 'epoch_mismatch')
    expectCryptoError(() => open(keyA, scopeA, wire, { epoch: 2, contentType: 'journal' }), 'authentication_failed')

    // Every single byte in wire (header, salt, iv, ciphertext, tag) is authenticated
    for (const pos of [0, 1, 4, 5, 20, 21, 32, 33, wire.length - 17, wire.length - 1]) {
      const tampered = new Uint8Array(wire)
      tampered[pos] = tampered[pos]! ^ 0x01
      expect(() => open(keyA, scopeA, tampered, { epoch: 2, contentType: 'snapshot' })).toThrow(CryptoError)
    }

    // Truncated wire rejected
    expectCryptoError(() => open(keyA, scopeA, wire.subarray(0, AEAD_OVERHEAD - 1), { epoch: 2, contentType: 'snapshot' }), 'invalid_ciphertext')
  })

  test('rejects invalid keys, scopes, epochs, and content types', () => {
    const key = generateKey()
    const plain = new Uint8Array([1, 2, 3])
    expectCryptoError(() => seal('not-hex', 'space-1', plain), 'invalid_key')
    expectCryptoError(() => seal('aa'.repeat(31), 'space-1', plain), 'invalid_key')
    expectCryptoError(() => seal(key, '', plain), 'invalid_scope')
    expectCryptoError(() => seal(key, 'space-1', plain, { epoch: 0 }), 'invalid_epoch')
    expectCryptoError(() => seal(key, 'space-1', plain, { epoch: -1 }), 'invalid_epoch')
    expectCryptoError(() => seal(key, 'space-1', plain, { contentType: '' }), 'invalid_content_type')
  })
})

describe('Ed25519 identity & signing (generateIdentity, sign, verify)', () => {
  test('generates 32-byte hex Ed25519 keypairs, signs 64 bytes, and verifies cleanly', () => {
    const id = generateIdentity()
    expect(id.publicKey).toMatch(/^[0-9a-f]{64}$/)
    expect(id.privateKey).toMatch(/^[0-9a-f]{64}$/)
    expect(derivePublicKey(id.privateKey)).toBe(id.publicKey)

    const msg = new TextEncoder().encode('hello folio offline batch')
    const sig = sign(id.privateKey, msg)
    expect(sig).toBeInstanceOf(Uint8Array)
    expect(sig.byteLength).toBe(64)
    expect(verify(id.publicKey, msg, sig)).toBe(true)

    // Subarray with non-zero byteOffset
    const buf = new Uint8Array(100)
    buf.set(msg, 15)
    const subMsg = buf.subarray(15, 15 + msg.length)
    const sigBuf = new Uint8Array(100)
    sigBuf.set(sig, 19)
    const subSig = sigBuf.subarray(19, 19 + 64)
    expect(verify(id.publicKey, subMsg, subSig)).toBe(true)

    // Wrong message, wrong key, mutated signature, wrong lengths fail closed (return false)
    const other = generateIdentity()
    expect(verify(other.publicKey, msg, sig)).toBe(false)
    const badMsg = new Uint8Array(msg)
    badMsg[0] = badMsg[0]! ^ 0xff
    expect(verify(id.publicKey, badMsg, sig)).toBe(false)
    const badSig = new Uint8Array(sig)
    badSig[63] = badSig[63]! ^ 0x01
    expect(verify(id.publicKey, msg, badSig)).toBe(false)
    expect(verify(id.publicKey, msg, sig.subarray(0, 63))).toBe(false)
    expect(verify('zzzz', msg, sig)).toBe(false)
    expect(verify('00'.repeat(32), msg, new Uint8Array(64))).toBe(false)
  })
})

describe('PM sdk/wire.ts integration compatibility', () => {
  test('pack and unpack work seamlessly with crypto exports and reject untrusted writers & cross-scope replay', () => {
    const scope = 'notes-main'
    const key = generateKey()
    const alice = generateIdentity()
    const bob = generateIdentity()
    const mallory = generateIdentity()

    const aliceCreds: Credentials = { scope, key, identity: alice, writers: [bob.publicKey] }
    const bobCreds: Credentials = { scope, key, identity: bob, writers: [alice.publicKey] }
    const malloryCreds: Credentials = { scope, key, identity: mallory, writers: [alice.publicKey] }

    const packet: Packet = {
      kind: 'journal',
      ops: [
        {
          scope,
          actor: actorId(alice.publicKey),
          seq: 1,
          deps: {},
          key: 'doc/readme.md',
          kind: 'put',
          value: '# Hello Folio',
        },
      ],
    }

    const wire = pack(aliceCreds, packet)
    expect(unpack(bobCreds, wire)).toEqual(packet)

    // Untrusted writer who somehow obtained the space read key is rejected by unpack
    const forgedPacket: Packet = {
      kind: 'journal',
      ops: [
        {
          scope,
          actor: actorId(mallory.publicKey),
          seq: 1,
          deps: {},
          key: 'doc/readme.md',
          kind: 'put',
          value: 'evil',
        },
      ],
    }
    const malloryWire = pack(malloryCreds, forgedPacket)
    expect(() => unpack(bobCreds, malloryWire)).toThrow('untrusted_writer')

    // Cross-scope replay fails AEAD open
    const otherScopeCreds: Credentials = { ...bobCreds, scope: 'other-space' }
    expect(() => unpack(otherScopeCreds, wire)).toThrow(CryptoError)
  })
})

describe('Scoped policy approval, revocation, rotation, and storage modes', () => {
  test('lifecycle: create -> approve -> update mode -> revoke + rotate -> chain verification', () => {
    const owner = generateIdentity()
    const writer = generateIdentity()
    const publisher = generateIdentity()
    const reader = generateIdentity()

    const writerEnc = generateKeyExchangePair()
    const publisherEnc = generateKeyExchangePair()
    const readerEnc = generateKeyExchangePair()
    const ownerEnc = generateKeyExchangePair()

    const scope = 'runmark-prod'
    const key1 = generateKey()

    const p1 = createSpacePolicy(owner, {
      scope,
      storageMode: 'journal',
      limits: { maxBytes: 100 * 1024 * 1024, maxBatchBytes: 1024 * 1024, maxRetentionMs: 86_400_000 },
      ownerEncryptionPublicKey: ownerEnc.publicKey,
      ownerLabel: 'macbook-pro',
      members: [
        { publicKey: writer.publicKey, role: 'writer', encryptionPublicKey: writerEnc.publicKey },
        { publicKey: reader.publicKey, role: 'reader', encryptionPublicKey: readerEnc.publicKey },
      ],
      issuedAt: 1_700_000_000_000,
    })

    expect(verifySpacePolicy(p1, scope, owner.publicKey)).toEqual({ ok: true })
    expect(verifySpacePolicy(p1, 'wrong-scope', owner.publicKey).ok).toBe(false)
    expect(verifySpacePolicy(p1, scope, writer.publicKey).ok).toBe(false)

    // Capability checks (Spec 001 D6)
    expect(canRead(p1, reader.publicKey)).toBe(true)
    expect(canWrite(p1, reader.publicKey)).toBe(false)
    expect(canPublishSnapshot(p1, reader.publicKey)).toBe(false)
    expect(canWrite(p1, writer.publicKey)).toBe(true)
    expect(canPublishSnapshot(p1, writer.publicKey)).toBe(false)
    expect(canPublishSnapshot(p1, owner.publicKey)).toBe(true)
    expect(trustedWriterKeys(p1)).toEqual([owner.publicKey, writer.publicKey].sort())
    expect(trustedSnapshotPublisherKeys(p1)).toEqual([owner.publicKey])

    // Approve snapshot publisher
    const p2 = approveMember(
      owner,
      p1,
      {
        publicKey: publisher.publicKey,
        role: 'writer',
        canPublishSnapshot: true,
        encryptionPublicKey: publisherEnc.publicKey,
        label: 'nas',
      },
      { issuedAt: 1_700_000_001_000 },
    )
    expect(verifyPolicyTransition(p1, p2)).toEqual({ ok: true })
    expect(canPublishSnapshot(p2, publisher.publicKey)).toBe(true)
    expect(trustedSnapshotPublisherKeys(p2)).toEqual([owner.publicKey, publisher.publicKey].sort())

    // Switch storage mode Hosted -> Peer with key rotation (Spec 003 D4)
    const { policy: p3, key: key2 } = updateStorageMode(owner, p2, 'peer', {
      rotateKey: true,
      issuedAt: 1_700_000_002_000,
    })
    expect(key2).toBeDefined()
    expect(key2).not.toBe(key1)
    expect(p3.storageMode).toBe('peer')
    expect(p3.keyEpoch).toBe(2)
    expect(verifyPolicyTransition(p2, p3)).toEqual({ ok: true })

    // Revoke writer with accepted maxSeq = 42 -> mandatory keyEpoch rotation
    const { policy: p4, key: key3 } = revokeMember(owner, p3, writer.publicKey, {
      maxSeq: 42,
      issuedAt: 1_700_000_003_000,
    })
    expect(p4.keyEpoch).toBe(3)
    expect(p4.policyEpoch).toBe(4)
    expect(key3).not.toBe(key2)
    expect(canRead(p4, writer.publicKey)).toBe(false)
    expect(canWrite(p4, writer.publicKey)).toBe(false)

    // Verify full chain
    expect(verifyPolicyChain([p1, p2, p3, p4], scope, owner.publicKey)).toEqual({ ok: true })

    // Batch authorization boundary checks for revoked writer (Spec 001 D6 & T11)
    expect(isAuthorizedForBatch(p4, writer.publicKey, { kind: 'journal', keyEpoch: 3, maxBatchSeq: 42 }).ok).toBe(false)
    expect(isAuthorizedForBatch(p4, writer.publicKey, { kind: 'journal', keyEpoch: 2, maxBatchSeq: 43 }).ok).toBe(false)
    expect(isAuthorizedForBatch(p4, writer.publicKey, { kind: 'journal', keyEpoch: 2, maxBatchSeq: 42 })).toEqual({ ok: true })
    expect(isAuthorizedForBatch(p4, writer.publicKey, { kind: 'snapshot', keyEpoch: 2, maxBatchSeq: 10 }).ok).toBe(false)

    // Reader cannot write or publish snapshots
    expect(isAuthorizedForBatch(p4, reader.publicKey, { kind: 'journal', keyEpoch: 3 })).toEqual({
      ok: false,
      code: 'writer_not_authorized',
      reason: 'Reader role is not permitted to write batches',
    })

    // Standalone key rotation
    const { policy: p5, key: key4 } = rotateSpaceKey(owner, p4, { issuedAt: 1_700_000_004_000 })
    expect(p5.keyEpoch).toBe(4)
    expect(key4).not.toBe(key3)
    expect(verifyPolicyChain([p1, p2, p3, p4, p5], scope, owner.publicKey)).toEqual({ ok: true })

    // Re-approving previously revoked member removes them from revoked and restores membership
    const p6 = approveMember(
      owner,
      p5,
      { publicKey: writer.publicKey, role: 'writer', encryptionPublicKey: writerEnc.publicKey },
      { issuedAt: 1_700_000_005_000 },
    )
    expect(verifyPolicyChain([p1, p2, p3, p4, p5, p6], scope, owner.publicKey)).toEqual({ ok: true })
    expect(canWrite(p6, writer.publicKey)).toBe(true)
    expect(p6.revoked.length).toBe(0)
  })

  test('rejects forged policies, tampered fields, rollback, missing key rotation on revocation, and dropped revocation history', () => {
    const owner = generateIdentity()
    const attacker = generateIdentity()
    const writer = generateIdentity()
    const scope = 'space-sec'

    const p1 = createSpacePolicy(owner, {
      scope,
      storageMode: 'hosted',
      members: [{ publicKey: writer.publicKey, role: 'writer' }],
      issuedAt: 1000,
    })

    // Tampered storage mode fails signature verification
    const tamperedMode = { ...p1, storageMode: 'peer' as const }
    expect(verifySpacePolicy(tamperedMode, scope, owner.publicKey).ok).toBe(false)

    // Unexpected injected field fails verification
    const injected = { ...p1, extraAdmin: true } as unknown as typeof p1
    expect(verifySpacePolicy(injected, scope, owner.publicKey)).toMatchObject({
      ok: false,
      code: 'unexpected_policy_field',
    })

    // Non-owner cannot approve/revoke
    expectCryptoError(() => approveMember(attacker, p1, { publicKey: attacker.publicKey, role: 'writer' }), 'owner_mismatch')
    expectCryptoError(() => revokeMember(owner, p1, owner.publicKey), 'cannot_revoke_owner')

    // Reader cannot be given snapshot publish permission
    expectCryptoError(
      () =>
        approveMember(owner, p1, {
          publicKey: attacker.publicKey,
          role: 'reader',
          canPublishSnapshot: true,
        }),
      'invalid_member_capabilities',
    )

    // Chain rollback / skipped epoch rejected
    const { policy: p2 } = revokeMember(owner, p1, writer.publicKey, { issuedAt: 2000 })
    const { policy: p3 } = rotateSpaceKey(owner, p2, { issuedAt: 3000 })
    expect(verifyPolicyTransition(p1, p3)).toMatchObject({ ok: false, code: 'non_monotonic_policy_epoch' })
    expect(verifyPolicyTransition(p2, p1)).toMatchObject({ ok: false, code: 'non_monotonic_policy_epoch' })

    // Crafted owner-signed transition removing a member WITHOUT incrementing keyEpoch is rejected
    const forgedRemovalBody = {
      version: 1 as const,
      scope,
      owner: owner.publicKey,
      policyEpoch: 2,
      keyEpoch: 1, // did NOT rotate!
      storageMode: 'hosted' as const,
      members: p1.members.filter((m) => m.publicKey === owner.publicKey),
      revoked: [{ publicKey: writer.publicKey, revokedAtPolicyEpoch: 2, revokedAtKeyEpoch: 1 }],
      prevPolicyHash: hashPolicy(p1),
      issuedAt: 2000,
    }
    const forgedRemovalSig = Buffer.from(
      sign(owner.privateKey, encodeFrames(['folio:policy:v1', canonicalJson(forgedRemovalBody)])),
    ).toString('hex')
    expect(verifyPolicyTransition(p1, { ...forgedRemovalBody, signature: forgedRemovalSig })).toMatchObject({
      ok: false,
      code: 'missing_key_rotation_on_revocation',
    })

    // Crafted owner-signed transition silently dropping revocation history without re-approval is rejected
    const droppedRevocationBody = {
      version: 1 as const,
      scope,
      owner: owner.publicKey,
      policyEpoch: 3,
      keyEpoch: 2,
      storageMode: 'hosted' as const,
      members: p2.members,
      revoked: [], // silently dropped writer from revoked without re-approving into members!
      prevPolicyHash: hashPolicy(p2),
      issuedAt: 3000,
    }
    const droppedRevocationSig = Buffer.from(
      sign(owner.privateKey, encodeFrames(['folio:policy:v1', canonicalJson(droppedRevocationBody)])),
    ).toString('hex')
    expect(verifyPolicyTransition(p2, { ...droppedRevocationBody, signature: droppedRevocationSig })).toMatchObject({
      ok: false,
      code: 'revocation_history_dropped',
    })
  })
})

describe('Scoped key grants (X25519 + HKDF + AES-256-GCM + Ed25519)', () => {
  test('distributes rotated space keys only to active members and binds scope, recipient, owner, and epoch', () => {
    const owner = generateIdentity()
    const alice = generateIdentity()
    const bob = generateIdentity()
    const mallory = generateIdentity()

    const ownerEnc = generateKeyExchangePair()
    const aliceEnc = generateKeyExchangePair()
    const bobEnc = generateKeyExchangePair()
    const malloryEnc = generateKeyExchangePair()
    expect(deriveKeyExchangePublicKey(aliceEnc.privateKey)).toBe(aliceEnc.publicKey)

    const scope = 'yuri-workspace-a'
    const p1 = createSpacePolicy(owner, {
      scope,
      storageMode: 'hosted',
      ownerEncryptionPublicKey: ownerEnc.publicKey,
      members: [
        { publicKey: alice.publicKey, role: 'writer', encryptionPublicKey: aliceEnc.publicKey },
        { publicKey: bob.publicKey, role: 'reader', encryptionPublicKey: bobEnc.publicKey },
      ],
      issuedAt: 1000,
    })

    // Revoke bob -> key2 is distributed only to owner and alice
    const { policy: p2, key: key2 } = revokeMember(owner, p1, bob.publicKey, { issuedAt: 2000 })
    const grants = distributeSpaceKey(owner, p2, key2)
    expect(grants.length).toBe(2)
    expect(grants.some((g) => g.recipientIdentity === bob.publicKey)).toBe(false)

    const aliceGrant = grants.find((g) => g.recipientIdentity === alice.publicKey)!
    const unwrapped = openKeyGrant(aliceGrant, {
      expectedScope: scope,
      expectedOwner: owner.publicKey,
      recipientIdentity: alice.publicKey,
      recipientEncryptionPrivateKey: aliceEnc.privateKey,
      minKeyEpoch: 2,
      minPolicyEpoch: 2,
    })
    expect(unwrapped).toBe(key2)

    // Wrong recipient, wrong encryption key, wrong scope, wrong owner, stale epoch, tampered grant all fail
    expectCryptoError(
      () =>
        openKeyGrant(aliceGrant, {
          expectedScope: scope,
          expectedOwner: owner.publicKey,
          recipientIdentity: bob.publicKey,
          recipientEncryptionPrivateKey: bobEnc.privateKey,
        }),
      'recipient_mismatch',
    )
    expectCryptoError(
      () =>
        openKeyGrant(aliceGrant, {
          expectedScope: scope,
          expectedOwner: owner.publicKey,
          recipientIdentity: alice.publicKey,
          recipientEncryptionPrivateKey: malloryEnc.privateKey,
        }),
      'recipient_key_mismatch',
    )
    expectCryptoError(
      () =>
        openKeyGrant(aliceGrant, {
          expectedScope: 'other-scope',
          expectedOwner: owner.publicKey,
          recipientIdentity: alice.publicKey,
          recipientEncryptionPrivateKey: aliceEnc.privateKey,
        }),
      'scope_mismatch',
    )
    expectCryptoError(
      () =>
        openKeyGrant(aliceGrant, {
          expectedScope: scope,
          expectedOwner: mallory.publicKey,
          recipientIdentity: alice.publicKey,
          recipientEncryptionPrivateKey: aliceEnc.privateKey,
        }),
      'owner_mismatch',
    )
    expectCryptoError(
      () =>
        openKeyGrant(aliceGrant, {
          expectedScope: scope,
          expectedOwner: owner.publicKey,
          recipientIdentity: alice.publicKey,
          recipientEncryptionPrivateKey: aliceEnc.privateKey,
          minKeyEpoch: 3,
        }),
      'stale_key_epoch',
    )

    // Forged grant by mallory pretending to be owner
    const forgedGrant = createKeyGrant(mallory, {
      scope,
      policyEpoch: 2,
      keyEpoch: 2,
      spaceKey: key2,
      recipientIdentity: alice.publicKey,
      recipientEncryptionKey: aliceEnc.publicKey,
    })
    expectCryptoError(
      () =>
        openKeyGrant(forgedGrant, {
          expectedScope: scope,
          expectedOwner: owner.publicKey,
          recipientIdentity: alice.publicKey,
          recipientEncryptionPrivateKey: aliceEnc.privateKey,
        }),
      'owner_mismatch',
    )

    // Tampered ciphertext rejected by signature check
    const tamperedGrant = {
      ...aliceGrant,
      ciphertext: (aliceGrant.ciphertext.startsWith('00') ? 'ff' : '00') + aliceGrant.ciphertext.slice(2),
    }
    expectCryptoError(
      () =>
        openKeyGrant(tamperedGrant, {
          expectedScope: scope,
          expectedOwner: owner.publicKey,
          recipientIdentity: alice.publicKey,
          recipientEncryptionPrivateKey: aliceEnc.privateKey,
        }),
      'invalid_signature',
    )

    // Low-order all-zero X25519 recipient public key rejected
    expectCryptoError(
      () =>
        createKeyGrant(owner, {
          scope,
          policyEpoch: 2,
          keyEpoch: 2,
          spaceKey: key2,
          recipientIdentity: alice.publicKey,
          recipientEncryptionKey: '00'.repeat(32),
        }),
      'invalid_key_exchange',
    )
  })
})

describe('Offline signed encrypted batches (sealSignedBatch, openSignedBatch)', () => {
  test('validates writer authorization, hides writer identity on wire, and enforces rotation/revocation boundaries', () => {
    const owner = generateIdentity()
    const writer = generateIdentity()
    const publisher = generateIdentity()
    const reader = generateIdentity()
    const outsider = generateIdentity()

    const scope = 'offline-media-space'
    const key1 = generateKey()

    const p1 = createSpacePolicy(owner, {
      scope,
      storageMode: 'peer',
      members: [
        { publicKey: writer.publicKey, role: 'writer' },
        { publicKey: publisher.publicKey, role: 'writer', canPublishSnapshot: true },
        { publicKey: reader.publicKey, role: 'reader' },
      ],
      issuedAt: 1000,
    })

    const journalPayload = new TextEncoder().encode(JSON.stringify({ ops: [{ seq: 10, key: 'k', value: 'v' }] }))
    const wire1 = sealSignedBatch({
      key: key1,
      scope,
      identity: writer,
      payload: journalPayload,
      epoch: 1,
      contentType: 'journal',
    })

    // Writer public key is encrypted inside AEAD, never exposed on the wire
    expect(Buffer.from(wire1).toString('hex').includes(writer.publicKey)).toBe(false)

    // Open with verified policy
    const opened = openSignedBatch({
      wire: wire1,
      scope,
      key: key1,
      epoch: 1,
      contentType: 'journal',
      policy: p1,
      expectedOwner: owner.publicKey,
    })
    expect(opened.payload).toEqual(journalPayload)
    expect(opened.writerPublicKey).toBe(writer.publicKey)
    expect(opened.actorId).toBe(actorId(writer.publicKey))
    expect(opened.epoch).toBe(1)
    expect(opened.contentType).toBe('journal')

    // Open with explicit trustedWriters list (no policy required)
    const openedByList = openSignedBatch({
      wire: wire1,
      scope,
      key: key1,
      contentType: 'journal',
      trustedWriters: [writer.publicKey],
    })
    expect(openedByList.payload).toEqual(journalPayload)

    // Reader holding space read key still cannot forge an accepted write batch (Spec 001 T11)
    const readerAttempt = sealSignedBatch({
      key: key1,
      scope,
      identity: reader,
      payload: journalPayload,
      epoch: 1,
      contentType: 'journal',
    })
    expectCryptoError(
      () =>
        openSignedBatch({
          wire: readerAttempt,
          scope,
          key: key1,
          contentType: 'journal',
          policy: p1,
          expectedOwner: owner.publicKey,
        }),
      'writer_not_authorized',
    )

    // Ordinary writer without canPublishSnapshot cannot publish snapshot
    const writerSnapAttempt = sealSignedBatch({
      key: key1,
      scope,
      identity: writer,
      payload: new TextEncoder().encode('snapshot-bytes'),
      epoch: 1,
      contentType: 'snapshot',
    })
    expectCryptoError(
      () =>
        openSignedBatch({
          wire: writerSnapAttempt,
          scope,
          key: key1,
          contentType: 'snapshot',
          policy: p1,
          expectedOwner: owner.publicKey,
        }),
      'snapshot_publish_not_authorized',
    )

    // Authorized snapshot publisher succeeds
    const validSnap = sealSignedBatch({
      key: key1,
      scope,
      identity: publisher,
      payload: new TextEncoder().encode('snapshot-bytes'),
      epoch: 1,
      contentType: 'snapshot',
    })
    const openedSnap = openSignedBatch({
      wire: validSnap,
      scope,
      key: key1,
      contentType: 'snapshot',
      policy: p1,
      expectedOwner: owner.publicKey,
    })
    expect(openedSnap.writerPublicKey).toBe(publisher.publicKey)

    // Revoke writer at maxSeq = 10 -> rotate to epoch 2 with key2
    const { policy: p2, key: key2 } = revokeMember(owner, p1, writer.publicKey, {
      maxSeq: 10,
      issuedAt: 2000,
    })
    const keyRing = new Map<number, string>([
      [1, key1],
      [2, key2],
    ])

    // Historical pre-revocation batch within maxSeq=10 still validates using keyring
    const openedHistorical = openSignedBatch({
      wire: wire1,
      scope,
      keys: keyRing,
      contentType: 'journal',
      policy: p2,
      expectedOwner: owner.publicKey,
      maxBatchSeq: 10,
    })
    expect(openedHistorical.payload).toEqual(journalPayload)

    // Historical batch exceeding maxSeq=10 is rejected
    expectCryptoError(
      () =>
        openSignedBatch({
          wire: wire1,
          scope,
          keys: keyRing,
          contentType: 'journal',
          policy: p2,
          expectedOwner: owner.publicKey,
          maxBatchSeq: 11,
        }),
      'exceeds_revocation_boundary',
    )

    // Revoked writer trying to submit in new epoch (even if leaked) is rejected
    const revokedNewEpoch = sealSignedBatch({
      key: key2,
      scope,
      identity: writer,
      payload: journalPayload,
      epoch: 2,
      contentType: 'journal',
    })
    expectCryptoError(
      () =>
        openSignedBatch({
          wire: revokedNewEpoch,
          scope,
          keys: keyRing,
          contentType: 'journal',
          policy: p2,
          expectedOwner: owner.publicKey,
        }),
      'writer_revoked',
    )

    // Outsider rejected
    const outsiderBatch = sealSignedBatch({
      key: key2,
      scope,
      identity: outsider,
      payload: journalPayload,
      epoch: 2,
      contentType: 'journal',
    })
    expectCryptoError(
      () =>
        openSignedBatch({
          wire: outsiderBatch,
          scope,
          keys: keyRing,
          contentType: 'journal',
          policy: p2,
          expectedOwner: owner.publicKey,
        }),
      'untrusted_writer',
    )

    // Active publisher on epoch 2 succeeds and revoked device with only key1 cannot decrypt it
    const epoch2Batch = sealSignedBatch({
      key: key2,
      scope,
      identity: publisher,
      payload: new TextEncoder().encode('post-revocation-secret'),
      epoch: 2,
      contentType: 'journal',
    })
    const openedEpoch2 = openSignedBatch({
      wire: epoch2Batch,
      scope,
      keys: keyRing,
      minEpoch: 2,
      contentType: 'journal',
      policy: p2,
      expectedOwner: owner.publicKey,
    })
    expect(new TextDecoder().decode(openedEpoch2.payload)).toBe('post-revocation-secret')

    expectCryptoError(
      () =>
        openSignedBatch({
          wire: epoch2Batch,
          scope,
          key: key1,
          contentType: 'journal',
          trustedWriters: [publisher.publicKey],
        }),
      'missing_epoch_key',
    )
  })
})

describe('Utilities (HKDF subkeys, canonical JSON, hashing, constant-time equality)', () => {
  test('deriveSubkey produces deterministic purpose-separated keys', () => {
    const master = generateKey()
    const a1 = deriveSubkey(master, 'folio:journal')
    const a2 = deriveSubkey(master, 'folio:journal')
    const b = deriveSubkey(master, 'folio:snapshot')
    expect(a1).toEqual(a2)
    expect(a1).not.toEqual(b)
    expect(a1.byteLength).toBe(32)
  })

  test('canonicalJson sorts object keys deterministically and rejects non-finite numbers', () => {
    expect(canonicalJson({ b: 1, a: { d: true, c: null } })).toBe('{"a":{"c":null,"d":true},"b":1}')
    expect(canonicalJson(-0)).toBe('0')
    expectCryptoError(() => canonicalJson(Number.NaN), 'invalid_canonical_json')
    expectCryptoError(() => canonicalJson(Number.POSITIVE_INFINITY), 'invalid_canonical_json')
  })

  test('sha256, sha256Hex, and constantTimeEqual behave accurately', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256(new TextEncoder().encode('abc')).byteLength).toBe(32)
    expect(constantTimeEqual('hello', 'hello')).toBe(true)
    expect(constantTimeEqual('hello', 'hella')).toBe(false)
    expect(constantTimeEqual('hello', 'hell')).toBe(false)
  })
})
