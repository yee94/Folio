import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve, relative, isAbsolute, sep } from "node:path";
import { Replica, generateIdentity, generateKey, type Table } from "../sdk";
import { directory, remote, sync } from "../sdk/sync";
import { digest } from "../sdk/wire";
import { MarkdownAdapter } from "../adapters/markdown";
import { SQLiteAdapter } from "../adapters/sqlite";

type Config = {
  scope: string;
  mode: "hosted" | "peer" | "journal";
  identity: ReturnType<typeof generateIdentity>;
  writers: string[];
  adapter: "markdown" | "sqlite";
  path: string;
  tables?: Table[];
  key: string;
  token: string;
  url?: string;
};
const parse = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const within = (parent: string, child: string) => {
  const rel = relative(parent, resolve(child));
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
};
const write = (path: string, v: unknown, create = false) =>
  writeFileSync(path, JSON.stringify(v, null, 2) + "\n", {
    mode: 0o600,
    flag: create ? "wx" : "w",
    flush: true,
  });
const usage = `folio 0.1.0-rc.1 — Bun + Blood
  init CONFIG SPACE markdown DIRECTORY [--join INVITATION_OR_LOCAL_CONFIG]
  init CONFIG SPACE sqlite DATABASE TABLES_JSON [--join INVITATION_OR_LOCAL_CONFIG]
  invite CONFIG PRIVATE_INVITATION_FILE
  trust CONFIG PEER_PUBLIC_JSON
  public CONFIG
  status|capture|conflicts CONFIG
  resolve CONFIG DECISION_JSON
  sync CONFIG EXCHANGE_DIRECTORY [--snapshot | --bootstrap HASH]
  sync CONFIG --server [--snapshot | --bootstrap HASH]
  provision CONFIG ADMIN_TOKEN_FILE [LOCAL_ADMIN_URL]
  capabilities
Paths in generated configs are absolute. Protect private configs and state.
An invitation contains a space key and token. Deliver it privately. Never send a device config.`;

export async function main(args: string[]) {
  const [cmd, file, ...values] = args;
  if (!cmd || cmd === "--help" || cmd === "help") return usage;
  if (cmd === "capabilities")
    return {
      version: 1,
      adapters: ["markdown", "sqlite"],
      commands: [
        "init",
        "invite",
        "public",
        "trust",
        "capture",
        "status",
        "sync",
        "conflicts",
        "resolve",
        "provision",
      ],
      requires: "Bun + Blood native library",
    };
  if (!file) throw Error("config_required");
  if (cmd === "init") {
    const [scope, adapter, target] = values;
    if (
      !/^[A-Za-z0-9_-]{1,96}$/.test(scope) ||
      !["markdown", "sqlite"].includes(adapter) ||
      !target
    )
      throw Error("invalid_init");
    const path = resolve(target);
    if (adapter === "markdown" && within(path, file))
      throw Error("config_inside_source");
    if (
      !existsSync(path) ||
      statSync(path).isDirectory() !== (adapter === "markdown")
    )
      throw Error("target_missing_or_invalid");
    const n = adapter === "sqlite" ? 4 : 3;
    if (
      values.length !== n &&
      !(values.length === n + 2 && values[n] === "--join")
    )
      throw Error("invalid_init");
    const source: Config | undefined = values[n]
      ? parse(values[n + 1])
      : undefined;
    if (
      values[n] &&
      (!source ||
        ![source.identity?.publicKey, source.key, source.token].every(
          (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
        ))
    )
      throw Error("invalid_invitation");
    if (source && (source.scope !== scope || source.adapter !== adapter))
      throw Error("scope_or_adapter_mismatch");
    if (existsSync(file + ".db") || existsSync(file))
      throw Error("config_exists");
    const tables = adapter === "sqlite" ? parse(values[3]) : undefined;
    if (source && JSON.stringify(source.tables) !== JSON.stringify(tables))
      throw Error("table_mapping_mismatch");
    const identity = generateIdentity();
    const config = {
      scope,
      adapter,
      path,
      tables,
      identity,
      mode: "peer",
      writers: source ? [source.identity.publicKey] : [],
      key: source?.key ?? generateKey(),
      token: source?.token ?? generateKey(),
    };
    mkdirSync(dirname(resolve(file)), { recursive: true, mode: 0o700 });
    write(file, config, true);
    return { scope, publicKey: identity.publicKey };
  }
  const c: Config = parse(file);
  if (!["peer", "journal", "hosted"].includes(c.mode))
    throw Error("invalid_mode");
  if (cmd === "public")
    return { scope: c.scope, publicKey: c.identity.publicKey };
  if (cmd === "invite") {
    const dest = values[0];
    if (
      !dest ||
      values.length !== 1 ||
      (c.adapter === "markdown" && within(c.path, dest))
    )
      throw Error("invalid_invitation_path");
    const { scope, adapter, tables, key, token } = c;
    write(
      dest,
      {
        scope,
        adapter,
        tables,
        key,
        token,
        identity: { publicKey: c.identity.publicKey },
      },
      true,
    );
    return { scope, created: true, containsSecrets: true };
  }
  if (cmd === "trust") {
    const peer = parse(values[0]);
    if (
      peer.scope !== c.scope ||
      typeof peer.publicKey !== "string" ||
      !/^[a-f0-9]{64}$/.test(peer.publicKey)
    )
      throw Error("invalid_peer");
    if (!c.writers.includes(peer.publicKey)) {
      c.writers.push(peer.publicKey);
      write(file, c);
    }
    return { scope: c.scope, trusted: digest(peer.publicKey) };
  }
  if (cmd === "provision") {
    if (!c.url || c.mode === "peer") throw Error("server_config_required");
    const url = new URL(values[1] ?? c.url);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !["http:", "https:"].includes(url.protocol)
    )
      throw Error("local_admin_only");
    const token = readFileSync(values[0], "utf8").trim();
    const res = await fetch(new URL("/v1/spaces", url), {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        space: c.scope,
        tokenHash: digest(c.token),
        mode: c.mode,
        maxBytes: 128 * 1024 * 1024,
      }),
    });
    if (!res.ok) throw Error(`provision_${res.status}`);
    return { scope: c.scope, mode: c.mode, provisioned: true };
  }
  if (!["status", "capture", "conflicts", "resolve", "sync"].includes(cmd))
    throw Error("unknown_command");
  const adapter =
    c.adapter === "markdown"
      ? new MarkdownAdapter(c.path)
      : c.adapter === "sqlite" && c.tables
        ? new SQLiteAdapter(c.path, c.tables)
        : null;
  if (!adapter) throw Error("unknown_adapter");
  const r = new Replica({ ...c, adapter, file: file + ".db" });
  try {
    if (cmd === "status") return r.status();
    if (cmd === "capture") return { captured: r.capture(), ...r.status() };
    if (cmd === "conflicts")
      return r.conflicts().map(({ key, branches }) => ({ key, branches }));
    if (cmd === "resolve") {
      const choice = parse(values[0]);
      if (typeof choice.value !== "string" && choice.value !== null)
        throw Error("invalid_resolution");
      r.resolve(choice.key, choice.branches, choice.value);
      return r.status();
    }
    if (!values[0]) throw Error("destination_required");
    if (values[0] === "--server" && (!c.url || c.mode === "peer"))
      throw Error("server_config_required");
    if (
      values[0] !== "--server" &&
      c.adapter === "markdown" &&
      within(c.path, values[0])
    )
      throw Error("exchange_inside_source");
    const exchange =
      values[0] === "--server"
        ? remote(c.url!, c.scope, c.token)
        : directory(resolve(values[0], c.scope));
    if (
      values.length > 1 &&
      !(values[1] === "--snapshot" && values.length === 2) &&
      !(
        values[1] === "--bootstrap" &&
        values.length === 3 &&
        /^[a-f0-9]{64}$/.test(values[2])
      )
    )
      throw Error("invalid_sync_options");
    return await sync(r, exchange, {
      publishSnapshot: values[1] === "--snapshot",
      bootstrap: values[2],
    });
  } finally {
    r.close();
  }
}
if (import.meta.main) {
  try {
    const result = await main(process.argv.slice(2));
    console.log(typeof result === "string" ? result : JSON.stringify(result));
    if (
      typeof result === "object" &&
      result &&
      "missing" in result &&
      result.missing
    )
      process.exitCode = 2;
  } catch (e) {
    const reason = (e as Error).message;
    console.error(
      JSON.stringify({
        error: /^[a-z0-9_]{1,80}$/.test(reason) ? reason : "operation_failed",
      }),
    );
    process.exitCode = 1;
  }
}
