import { expect, test } from "bun:test";
import { generateIdentity, generateKey } from "../crypto";
import { actorId, pack, unpack, type Credentials, type Packet } from "./wire";

test("encrypted packets bind sender, scope and content kind", () => {
  const a: Credentials = {
    scope: "scope_a",
    identity: generateIdentity(),
    key: generateKey(),
    writers: [],
  };
  const b = {
    ...a,
    identity: generateIdentity(),
    writers: [a.identity.publicKey],
  };
  const op = {
    scope: a.scope,
    actor: actorId(a.identity.publicKey),
    seq: 1,
    deps: {},
    key: "secrets.md",
    kind: "put" as const,
    value: "hello secret",
  };
  const packet: Packet = { kind: "journal", ops: [op] };
  const data = pack(a, packet);
  expect(unpack(b, data)).toEqual(packet);
  expect(Buffer.from(data).includes("secrets.md")).toBe(false);
  expect(() => unpack({ ...b, scope: "scope_b" }, data)).toThrow();
  expect(() => unpack({ ...b, writers: [] }, data)).toThrow();
  expect(() =>
    unpack(
      b,
      pack(a, {
        kind: "journal",
        ops: [{ ...op, actor: actorId(b.identity.publicKey) }],
      }),
    ),
  ).toThrow("invalid_journal");
  data[0] ^= 1;
  expect(() => unpack(b, data)).toThrow();
});
