import { existsSync } from "node:fs";
import path from "node:path";

export interface SmokeConfig {
  repoRoot: string;
  dockerBin: string;
  dockerContext?: string;
  image?: string;
  skipBuild: boolean;
  keepImage: boolean;
  healthTimeoutMs: number;
}

export class PreflightError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "PreflightError";
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SmokeConfig {
  const repoRoot = env.FOLIO_REPO_ROOT
    ? path.resolve(env.FOLIO_REPO_ROOT)
    : path.resolve(import.meta.dir, "..");
  const dockerBin = env.DOCKER_BIN?.trim() || "docker";
  const dockerContext = env.DOCKER_CONTEXT?.trim() || undefined;
  const image = env.FOLIO_IMAGE?.trim() || undefined;
  const skipBuild = env.FOLIO_SKIP_BUILD === "1" || env.FOLIO_SKIP_BUILD === "true";
  const keepImage = env.KEEP_IMAGE === "1" || env.KEEP_IMAGE === "true";
  const healthTimeoutMs = Number(env.FOLIO_SMOKE_TIMEOUT_MS || "30000");

  return {
    repoRoot,
    dockerBin,
    dockerContext,
    image,
    skipBuild,
    keepImage,
    healthTimeoutMs: Number.isFinite(healthTimeoutMs) && healthTimeoutMs > 0 ? healthTimeoutMs : 30000,
  };
}

export function validatePrerequisites(cfg: SmokeConfig): void {
  const dockerfilePath = path.join(cfg.repoRoot, "deploy", "Dockerfile");
  if (!existsSync(dockerfilePath)) {
    throw new PreflightError(`Missing Dockerfile at ${dockerfilePath}`);
  }
  if (!cfg.skipBuild) {
    const serverEntry = path.join(cfg.repoRoot, "server", "index.ts");
    if (!existsSync(serverEntry)) {
      throw new PreflightError(
        `Cannot run container smoke test: ${serverEntry} does not exist yet. ` +
          `Implement server/index.ts per CONTRACT.md (or pass FOLIO_IMAGE + FOLIO_SKIP_BUILD=1) and re-run.`,
      );
    }
  } else if (!cfg.image) {
    throw new PreflightError("FOLIO_SKIP_BUILD=1 requires FOLIO_IMAGE to be set.");
  }
}

function sha256Hex(data: string | Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(data);
  return hasher.digest("hex");
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("hex");
}

function randomBytes(byteLength: number): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytes;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Smoke assertion failed: ${message}`);
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function dockerArgs(cfg: SmokeConfig, args: string[]): string[] {
  return cfg.dockerContext ? ["--context", cfg.dockerContext, ...args] : args;
}

function runDocker(
  cfg: SmokeConfig,
  args: string[],
  opts?: { allowFailure?: boolean; cwd?: string; stdin?: Uint8Array | string },
): { exitCode: number; stdout: string; stderr: string } {
  const cmd = [cfg.dockerBin, ...dockerArgs(cfg, args)];
  const stdinBuf =
    typeof opts?.stdin === "string" ? new TextEncoder().encode(opts.stdin) : opts?.stdin;
  const proc = Bun.spawnSync(cmd, {
    cwd: opts?.cwd ?? cfg.repoRoot,
    stdin: stdinBuf,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = proc.stdout.toString();
  const stderr = proc.stderr.toString();
  if (!opts?.allowFailure && proc.exitCode !== 0) {
    throw new Error(
      `Command failed (exit ${proc.exitCode}): ${cmd.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  }
  return { exitCode: proc.exitCode, stdout, stderr };
}

async function waitForHealthy(
  cfg: SmokeConfig,
  containerName: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastState = "unknown";
  while (Date.now() < deadline) {
    const inspect = runDocker(
      cfg,
      [
        "inspect",
        "--format",
        "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}",
        containerName,
      ],
      { allowFailure: true },
    );
    if (inspect.exitCode === 0) {
      lastState = inspect.stdout.trim();
      const [status, health] = lastState.split("|");
      if (health === "healthy") {
        return;
      }
      if (status === "exited" || status === "dead") {
        const logs = runDocker(cfg, ["logs", containerName], { allowFailure: true });
        throw new Error(
          `Container ${containerName} exited before becoming healthy (${lastState}).\n` +
            `logs:\n${logs.stdout}${logs.stderr}`,
        );
      }
    }
    await Bun.sleep(500);
  }
  const logs = runDocker(cfg, ["logs", containerName], { allowFailure: true });
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${containerName} to become healthy (last state: ${lastState}).\n` +
      `logs:\n${logs.stdout}${logs.stderr}`,
  );
}

function resolveMappedBaseUrl(cfg: SmokeConfig, containerName: string): string {
  const out = runDocker(cfg, ["port", containerName, "8080/tcp"]).stdout.trim();
  const line = out.split(/\r?\n/).find((l) => l.includes(":"));
  assert(line, `Could not resolve mapped host port for ${containerName} from: ${out}`);
  const port = line.slice(line.lastIndexOf(":") + 1).trim();
  assert(/^\d+$/.test(port), `Invalid mapped port '${port}' from: ${line}`);
  return `http://127.0.0.1:${port}`;
}

async function assertNon2xxJson(res: Response, context: string): Promise<unknown> {
  const body = await res.text();
  assert(
    res.status < 200 || res.status >= 300,
    `${context}: expected non-2xx status, got ${res.status} body=${body}`,
  );
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(
      `Smoke assertion failed: ${context}: expected JSON error body on HTTP ${res.status}, got: ${body}`,
    );
  }
}

export async function runSmoke(cfg: SmokeConfig = loadConfig()): Promise<void> {
  validatePrerequisites(cfg);

  // Verify Docker daemon connectivity without changing global context.
  const ver = runDocker(cfg, ["version", "--format", "{{.Server.Version}}"], {
    allowFailure: true,
  });
  if (ver.exitCode !== 0) {
    throw new PreflightError(
      `Docker daemon is not reachable (${cfg.dockerContext ? `context=${cfg.dockerContext}` : "default context"}): ${ver.stderr.trim()}`,
    );
  }

  const runId = `${Date.now().toString(36)}-${randomHex(4)}`;
  const builtImageTag = `folio-smoke:${runId}`;
  const imageRef = cfg.image ?? builtImageTag;
  const shouldRemoveImage = !cfg.skipBuild && !cfg.image && !cfg.keepImage;

  const volumeName = `folio-smoke-vol-${runId}`;
  const secretVolName = `folio-smoke-sec-${runId}`;
  const c1Name = `folio-smoke-c1-${runId}`;
  const c2Name = `folio-smoke-c2-${runId}`;

  // Unique sentinels for E12 secret-leak check in container logs.
  const adminToken = `folio-smoke-admin-${randomHex(24)}`;
  const tokenA = `folio-smoke-spaceA-${randomHex(24)}`;
  const tokenB = `folio-smoke-spaceB-${randomHex(24)}`;
  const spaceA = `smoke_space_a_${runId}`;
  const spaceB = `smoke_space_b_${runId}`;

  let c1Logs = "";
  let c2Logs = "";

  try {
    if (!cfg.skipBuild) {
      console.log(`[smoke] Building image ${imageRef} from ${cfg.repoRoot} (deploy/Dockerfile)...`);
      runDocker(cfg, ["build", "-f", "deploy/Dockerfile", "-t", imageRef, "."]);
    } else {
      console.log(`[smoke] Using pre-built image ${imageRef} (FOLIO_SKIP_BUILD=1)`);
    }

    runDocker(cfg, ["volume", "create", volumeName]);
    runDocker(cfg, ["volume", "create", secretVolName]);

    // Populate the temporary secret volume via stdin (never written to host temp paths or CLI args),
    // owned by container uid 1000 (bun) with mode 0400. Works identically on Linux CI and macOS Colima.
    runDocker(
      cfg,
      [
        "run",
        "--rm",
        "-i",
        "--user",
        "0:0",
        "-v",
        `${secretVolName}:/sec`,
        imageRef,
        "sh",
        "-ec",
        "umask 077; cat > /sec/folio_admin_token; chown 1000:1000 /sec/folio_admin_token; chmod 0400 /sec/folio_admin_token",
      ],
      { stdin: `${adminToken}\n` },
    );

    // Phase 1: Start hardened container WITH mounted admin token file.
    console.log(`[smoke] Phase 1: Starting hardened container ${c1Name} (admin enabled via file)...`);
    runDocker(cfg, [
      "run",
      "-d",
      "--init",
      "--name",
      c1Name,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m",
      "-p",
      "127.0.0.1::8080",
      "-v",
      `${volumeName}:/data`,
      "-v",
      `${secretVolName}:/run/secrets:ro`,
      "-e",
      "FOLIO_ADMIN_TOKEN_FILE=/run/secrets/folio_admin_token",
      imageRef,
    ]);

    await waitForHealthy(cfg, c1Name, cfg.healthTimeoutMs);

    // Verify non-root execution inside container (Spec 002 D5).
    const uidOut = runDocker(cfg, ["exec", c1Name, "id", "-u"]).stdout.trim();
    assert(uidOut !== "0" && /^\d+$/.test(uidOut), `Expected non-root uid, got '${uidOut}'`);
    console.log(`[smoke] Verified non-root container uid=${uidOut} and healthy status.`);

    const base1 = resolveMappedBaseUrl(cfg, c1Name);

    // Record instanceFingerprint if /readyz exposes it (Spec 002 E09).
    let fingerprint1: string | null = null;
    const ready1Res = await fetch(`${base1}/readyz`);
    if (ready1Res.status === 200) {
      const ready1 = (await ready1Res.json()) as { instanceFingerprint?: unknown };
      if (typeof ready1.instanceFingerprint === "string" && ready1.instanceFingerprint.length > 0) {
        fingerprint1 = ready1.instanceFingerprint;
      }
    } else {
      await ready1Res.body?.cancel();
    }

    // E03: Admin API must reject unauthenticated and wrong-bearer requests with non-2xx JSON.
    await assertNon2xxJson(
      await fetch(`${base1}/v1/spaces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space: spaceA,
          tokenHash: sha256Hex(tokenA),
          mode: "hosted",
          maxBytes: 1048576,
        }),
      }),
      "unauthenticated POST /v1/spaces",
    );

    await assertNon2xxJson(
      await fetch(`${base1}/v1/spaces`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer wrong-token-${randomHex(8)}`,
        },
        body: JSON.stringify({
          space: spaceA,
          tokenHash: sha256Hex(tokenA),
          mode: "hosted",
          maxBytes: 1048576,
        }),
      }),
      "wrong-bearer POST /v1/spaces",
    );

    // Provision spaceA and spaceB with admin bearer token from file.
    for (const [space, token] of [
      [spaceA, tokenA],
      [spaceB, tokenB],
    ] as const) {
      const createRes = await fetch(`${base1}/v1/spaces`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          space,
          tokenHash: sha256Hex(token),
          mode: "hosted",
          maxBytes: 1048576,
        }),
      });
      const createBody = await createRes.text();
      assert(
        createRes.ok,
        `POST /v1/spaces (${space}) failed with HTTP ${createRes.status}: ${createBody}`,
      );
    }
    console.log(`[smoke] Provisioned isolated spaces ${spaceA} and ${spaceB}.`);

    // Client A uploads two immutable encrypted blocks (snapshot + journal).
    const snapshotBytes = randomBytes(4096);
    const snapshotId = sha256Hex(snapshotBytes);
    const journalBytes = randomBytes(1024);
    const journalId = sha256Hex(journalBytes);

    for (const [id, kind, payload] of [
      [snapshotId, "snapshot", snapshotBytes],
      [journalId, "journal", journalBytes],
    ] as const) {
      const putRes = await fetch(`${base1}/v1/spaces/${spaceA}/blocks/${id}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${tokenA}`,
          "x-folio-kind": kind,
          "content-type": "application/octet-stream",
        },
        body: payload,
      });
      const putText = await putRes.text();
      assert(
        putRes.ok,
        `PUT block ${id} (${kind}) failed with HTTP ${putRes.status}: ${putText}`,
      );
    }

    // Content-addressing check: mismatched SHA256 ID must be rejected with non-2xx JSON.
    const wrongId = sha256Hex(randomBytes(32));
    await assertNon2xxJson(
      await fetch(`${base1}/v1/spaces/${spaceA}/blocks/${wrongId}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${tokenA}`,
          "x-folio-kind": "blob",
          "content-type": "application/octet-stream",
        },
        body: journalBytes,
      }),
      "mismatched SHA256 PUT",
    );

    // E03: Space bearer isolation checks (unauthenticated + cross-space tokenB -> spaceA).
    await assertNon2xxJson(
      await fetch(`${base1}/v1/spaces/${spaceA}/blocks`),
      "unauthenticated GET blocks list",
    );
    await assertNon2xxJson(
      await fetch(`${base1}/v1/spaces/${spaceA}/blocks/${snapshotId}`),
      "unauthenticated GET block",
    );
    await assertNon2xxJson(
      await fetch(`${base1}/v1/spaces/${spaceA}/blocks`, {
        headers: { authorization: `Bearer ${tokenB}` },
      }),
      "cross-space GET blocks list",
    );
    await assertNon2xxJson(
      await fetch(`${base1}/v1/spaces/${spaceA}/blocks/${snapshotId}`, {
        headers: { authorization: `Bearer ${tokenB}` },
      }),
      "cross-space GET block",
    );

    // Verify deterministic insertion order and payload integrity before container recreation.
    const list1Res = await fetch(`${base1}/v1/spaces/${spaceA}/blocks`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert(list1Res.ok, `GET blocks list failed (${list1Res.status})`);
    const list1 = (await list1Res.json()) as {
      blocks: Array<{ id: string; kind: string; size: number }>;
    };
    assert(
      Array.isArray(list1.blocks) && list1.blocks.length === 2,
      `Expected 2 blocks in ${spaceA}, got: ${JSON.stringify(list1)}`,
    );
    assert(
      list1.blocks[0].id === snapshotId &&
        list1.blocks[0].kind === "snapshot" &&
        list1.blocks[0].size === snapshotBytes.byteLength &&
        list1.blocks[1].id === journalId &&
        list1.blocks[1].kind === "journal" &&
        list1.blocks[1].size === journalBytes.byteLength,
      `Unexpected block metadata/order before restart: ${JSON.stringify(list1)}`,
    );

    const c1LogRes = runDocker(cfg, ["logs", c1Name], { allowFailure: true });
    c1Logs = `${c1LogRes.stdout}\n${c1LogRes.stderr}`;

    // Phase 2: Recreate container WITHOUT admin token file on the same persistent volume (D5, E09, Story 9).
    console.log(
      `[smoke] Phase 2: Removing ${c1Name} and starting ${c2Name} on same volume (admin disabled)...`,
    );
    runDocker(cfg, ["rm", "-f", c1Name]);

    runDocker(cfg, [
      "run",
      "-d",
      "--init",
      "--name",
      c2Name,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m",
      "-p",
      "127.0.0.1::8080",
      "-v",
      `${volumeName}:/data`,
      imageRef,
    ]);

    await waitForHealthy(cfg, c2Name, cfg.healthTimeoutMs);
    const base2 = resolveMappedBaseUrl(cfg, c2Name);

    if (fingerprint1 !== null) {
      const ready2Res = await fetch(`${base2}/readyz`);
      assert(ready2Res.status === 200, `Post-recreate /readyz failed (${ready2Res.status})`);
      const ready2 = (await ready2Res.json()) as { instanceFingerprint?: unknown };
      assert(
        ready2.instanceFingerprint === fingerprint1,
        `instanceFingerprint changed across container recreation: before=${fingerprint1} after=${String(ready2.instanceFingerprint)}`,
      );
      console.log(`[smoke] Verified stable instanceFingerprint across recreate (${fingerprint1.slice(0, 16)}...).`);
    }

    // Admin API must be disabled when FOLIO_ADMIN_TOKEN_FILE is not configured.
    await assertNon2xxJson(
      await fetch(`${base2}/v1/spaces`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          space: `smoke_space_c_${runId}`,
          tokenHash: sha256Hex(randomHex(16)),
          mode: "hosted",
          maxBytes: 1048576,
        }),
      }),
      "POST /v1/spaces with admin disabled",
    );

    // Client B reads back both blocks after container recreation.
    const list2Res = await fetch(`${base2}/v1/spaces/${spaceA}/blocks`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert(list2Res.ok, `Post-recreate GET blocks list failed (${list2Res.status})`);
    const list2 = (await list2Res.json()) as {
      blocks: Array<{ id: string; kind: string; size: number }>;
    };
    assert(
      JSON.stringify(list2) === JSON.stringify(list1),
      `Block listing changed across container recreation: before=${JSON.stringify(list1)} after=${JSON.stringify(list2)}`,
    );

    for (const [id, expected] of [
      [snapshotId, snapshotBytes],
      [journalId, journalBytes],
    ] as const) {
      const getRes = await fetch(`${base2}/v1/spaces/${spaceA}/blocks/${id}`, {
        headers: { authorization: `Bearer ${tokenA}` },
      });
      assert(getRes.ok, `Post-recreate GET block ${id} failed (${getRes.status})`);
      const actual = new Uint8Array(await getRes.arrayBuffer());
      assert(
        bytesEqual(actual, expected),
        `Post-recreate payload mismatch for block ${id}`,
      );
    }

    // Verify spaceB remains empty and isolated after recreation.
    const listBRes = await fetch(`${base2}/v1/spaces/${spaceB}/blocks`, {
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert(listBRes.ok, `Post-recreate GET ${spaceB} blocks failed (${listBRes.status})`);
    const listB = (await listBRes.json()) as { blocks: unknown[] };
    assert(
      Array.isArray(listB.blocks) && listB.blocks.length === 0,
      `Expected ${spaceB} to remain empty, got: ${JSON.stringify(listB)}`,
    );
    await assertNon2xxJson(
      await fetch(`${base2}/v1/spaces/${spaceA}/blocks/${snapshotId}`, {
        headers: { authorization: `Bearer ${tokenB}` },
      }),
      "post-recreate cross-space GET block",
    );

    const c2LogRes = runDocker(cfg, ["logs", c2Name], { allowFailure: true });
    c2Logs = `${c2LogRes.stdout}\n${c2LogRes.stderr}`;

    // Phase 3 (E12): Ensure no secret token sentinels appeared in container logs.
    const allLogs = `${c1Logs}\n${c2Logs}`;
    for (const [label, secret] of [
      ["adminToken", adminToken],
      ["tokenA", tokenA],
      ["tokenB", tokenB],
    ] as const) {
      assert(!allLogs.includes(secret), `Secret leak detected: ${label} appeared in container logs!`);
    }

    console.log("[smoke] PASS: hardened runtime, admin file auth, block persistence, isolation, admin-off sync, and log hygiene verified.");
  } finally {
    // Always leave zero standing containers or temporary volumes behind.
    runDocker(cfg, ["rm", "-f", c1Name, c2Name], { allowFailure: true });
    runDocker(cfg, ["volume", "rm", "-f", volumeName, secretVolName], { allowFailure: true });
    if (shouldRemoveImage) {
      runDocker(cfg, ["rmi", "-f", imageRef], { allowFailure: true });
    }
  }
}

if (import.meta.main) {
  try {
    await runSmoke();
  } catch (err) {
    if (err instanceof PreflightError) {
      console.error(`[smoke] PREFLIGHT FAILED: ${err.message}`);
      process.exit(err.exitCode);
    }
    console.error(`[smoke] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
