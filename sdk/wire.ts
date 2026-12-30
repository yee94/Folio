import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { seal, open, sign, verify } from "../crypto";
import type { Op, State } from "./types";

export const digest = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
export const actorId = (publicKey: string) => digest(publicKey);
export type Identity = { publicKey: string; privateKey: string };
export type Credentials = {
  scope: string;
  key: string;
  identity: Identity;
  writers: string[];
};
export type Packet =
  | { kind: "journal"; ops: Op[] }
  | { kind: "snapshot"; state: State };
export const limit = 64 * 1024 * 1024;

// The signature authenticates compressed bytes, including scope and packet type.
// Check it before decompression. No writer identity is exposed on the wire.
export function pack(c: Credentials, packet: Packet) {
  const raw = Buffer.from(JSON.stringify({ v: 1, scope: c.scope, packet }));
  if (raw.length > limit) throw Error("batch_too_large");
  const body = gzipSync(raw, { level: 3 });
  const signature = sign(c.identity.privateKey, body);
  if (signature.length !== 64) throw Error("invalid_signature_size");
  const header = Buffer.from(actorId(c.identity.publicKey), "hex");
  return seal(c.key, c.scope, Buffer.concat([header, signature, body]));
}

export function unpack(c: Credentials, wire: Uint8Array): Packet {
  if (wire.length > limit + 1024 * 1024) throw Error("block_too_large");
  const bytes = open(c.key, c.scope, wire);
  const actor = Buffer.from(bytes.subarray(0, 32)).toString("hex");
  const pub = [c.identity.publicKey, ...c.writers].find(
    (k) => actorId(k) === actor,
  );
  const body = bytes.subarray(96);
  if (!pub || !verify(pub, body, bytes.subarray(32, 96)))
    throw Error("untrusted_writer");
  const data = JSON.parse(
    gunzipSync(body, { maxOutputLength: limit }).toString("utf8"),
  );
  if (data.v !== 1 || data.scope !== c.scope)
    throw Error("incompatible_packet");
  const p: Packet = data.packet;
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
