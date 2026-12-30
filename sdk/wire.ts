import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { sealSignedBatch, openSignedBatch, actorId } from "../crypto";
import type { Op, State } from "./types";

export const digest = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
export { actorId };
export type Identity = { publicKey: string; privateKey: string };
export type Credentials = {
  scope: string;
  key: string;
  identity: Identity;
  writers: string[];
};
export type Packet =
  | { kind: "journal"; ops: Op[] }
  | { kind: "snapshot"; state: State; covered: string[] };
export const limit = 64 * 1024 * 1024;

// The signature authenticates compressed bytes, including scope and packet type.
// Check it before decompression. No writer identity is exposed on the wire.
export function pack(c: Credentials, packet: Packet) {
  const raw = Buffer.from(JSON.stringify({ v: 1, scope: c.scope, packet }));
  if (raw.length > limit) throw Error("batch_too_large");
  const body = gzipSync(raw, { level: 3 });
  const encrypted = sealSignedBatch({
    key: c.key,
    scope: c.scope,
    identity: c.identity,
    contentType: packet.kind,
    payload: body,
  });
  return Buffer.concat([
    Buffer.of(packet.kind === "snapshot" ? 1 : 0),
    encrypted,
  ]);
}

export function unpack(c: Credentials, wire: Uint8Array): Packet {
  if (wire.length > limit + 1024 * 1024) throw Error("block_too_large");
  if (wire[0] !== 0 && wire[0] !== 1) throw Error("invalid_kind");
  const contentType = wire[0] ? "snapshot" : "journal";
  const { actorId: actor, payload: body } = openSignedBatch({
    key: c.key,
    scope: c.scope,
    wire: wire.subarray(1),
    contentType,
    trustedWriters: [c.identity.publicKey, ...c.writers],
  });
  const data = JSON.parse(
    gunzipSync(body, { maxOutputLength: limit }).toString("utf8"),
  );
  if (data.v !== 1 || data.scope !== c.scope)
    throw Error("incompatible_packet");
  const p: Packet = data.packet;
  if (p.kind !== contentType) throw Error("invalid_kind");
  if (p.kind === "journal") {
    if (
      !Array.isArray(p.ops) ||
      !p.ops.length ||
      p.ops.some((o) => o.actor !== actor || o.scope !== c.scope)
    )
      throw Error("invalid_journal");
  } else if (p.kind !== "snapshot" || p.state?.scope !== c.scope)
    throw Error("invalid_snapshot");
  return p;
}
