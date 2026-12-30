import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkHealth } from "./healthcheck.ts";
import { loadConfig, PreflightError, validatePrerequisites } from "./smoke.ts";

const DEPLOY_DIR = import.meta.dir;

function readDeploy(name: string): string {
  return readFileSync(path.join(DEPLOY_DIR, name), "utf8");
}

describe("deploy/healthcheck.ts", () => {
  test("passes when GET /readyz returns 200", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/readyz") {
          return Response.json({ ok: true, ready: true }, { status: 200 });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    try {
      const res = await checkHealth(srv.url.toString());
      expect(res.ok).toBe(true);
    } finally {
      srv.stop(true);
    }
  });

  test("fails when GET /readyz returns 503 even if /healthz is 200", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/readyz") {
          return Response.json({ error: "not_ready" }, { status: 503 });
        }
        if (pathname === "/healthz") {
          return Response.json({ ok: true }, { status: 200 });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    try {
      const res = await checkHealth(srv.url.toString());
      expect(res.ok).toBe(false);
    } finally {
      srv.stop(true);
    }
  });

  test("falls back to GET /healthz when /readyz is 404", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/healthz") {
          return Response.json({ status: "ok" }, { status: 200 });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    try {
      const res = await checkHealth(srv.url.toString());
      expect(res.ok).toBe(true);
    } finally {
      srv.stop(true);
    }
  });

  test("fails when GET /healthz returns 503", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/readyz") {
          return Response.json({ error: "not found" }, { status: 404 });
        }
        return Response.json({ status: "not ready" }, { status: 503 });
      },
    });
    try {
      const res = await checkHealth(srv.url.toString());
      expect(res.ok).toBe(false);
    } finally {
      srv.stop(true);
    }
  });

  test("falls back to contract auth probe when /healthz is 404 and passes on 401 JSON", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/v1/spaces/_healthcheck/blocks") {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    try {
      const res = await checkHealth(srv.url.toString());
      expect(res.ok).toBe(true);
    } finally {
      srv.stop(true);
    }
  });

  test("fails closed when unauthenticated space probe unexpectedly returns 200", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/v1/spaces/_healthcheck/blocks") {
          return Response.json({ blocks: [] }, { status: 200 });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    try {
      const res = await checkHealth(srv.url.toString());
      expect(res.ok).toBe(false);
    } finally {
      srv.stop(true);
    }
  });

  test("fails when space probe returns 500 or non-JSON body", async () => {
    const srv500 = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/v1/spaces/_healthcheck/blocks") {
          return Response.json({ error: "internal" }, { status: 500 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const srvText = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/v1/spaces/_healthcheck/blocks") {
          return new Response("plain text unauthorized", { status: 401 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      expect((await checkHealth(srv500.url.toString())).ok).toBe(false);
      expect((await checkHealth(srvText.url.toString())).ok).toBe(false);
    } finally {
      srv500.stop(true);
      srvText.stop(true);
    }
  });

  test("fails when target port is unreachable", async () => {
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const deadUrl = srv.url.toString();
    srv.stop(true);
    const res = await checkHealth(deadUrl, 500);
    expect(res.ok).toBe(false);
  });
});

describe("deploy container & compose hardening contracts", () => {
  test("Dockerfile pins multi-arch Bun digest, runs non-root, and matches CONTRACT.md", () => {
    const df = readDeploy("Dockerfile");
    expect(df).toMatch(/^FROM oven\/bun:1\.5\.0-slim@sha256:[a-f0-9]{64}/m);
    expect(df).toContain("USER bun");
    expect(df).toContain("FOLIO_DIR=/data");
    expect(df).toContain("FOLIO_HOST=0.0.0.0");
    expect(df).toContain("FOLIO_PORT=8080");
    expect(df).not.toMatch(/^\s*ENV\b.*FOLIO_ADMIN_TOKEN_FILE=/m);
    expect(df).toContain("COPY --chown=root:root server/ /app/server/");
    expect(df).toContain("COPY --chown=root:root deploy/healthcheck.ts /app/deploy/healthcheck.ts");
    expect(df).toContain('CMD ["bun", "server/index.ts"]');
    expect(df).toContain("HEALTHCHECK");
    expect(df).not.toContain("npm install");
    expect(df).not.toContain("bun install");
  });

  test("Dockerfile.dockerignore allowlists only server sources and healthcheck", () => {
    const ignore = readDeploy("Dockerfile.dockerignore");
    expect(ignore).toContain("!server/**");
    expect(ignore).toContain("!deploy/healthcheck.ts");
    expect(ignore).toContain("server/**/*.test.ts");
    expect(ignore).toContain("server/**/*.secret");
  });

  test("compose.yaml is valid YAML and enforces loopback bind, hardened runtime, persistent volume, and no admin by default", () => {
    const raw = readDeploy("compose.yaml");
    const parsed = Bun.YAML.parse(raw) as {
      name: string;
      services: {
        folio: {
          image: string;
          ports: string[];
          environment: Record<string, string>;
          volumes: string[];
          read_only: boolean;
          tmpfs: string[];
          cap_drop: string[];
          security_opt: string[];
        };
      };
      volumes: { folio_data: { name: string } };
    };
    const svc = parsed.services.folio;
    expect(parsed.name).toBe("folio");
    expect(svc.image).not.toContain(":latest");
    expect(svc.ports).toEqual(["127.0.0.1:${FOLIO_BIND_PORT:-8080}:8080"]);
    expect(svc.read_only).toBe(true);
    expect(svc.cap_drop).toEqual(["ALL"]);
    expect(svc.security_opt).toContain("no-new-privileges:true");
    expect(svc.tmpfs[0]).toContain("/tmp:rw,noexec,nosuid");
    expect(svc.volumes).toContain("folio_data:/data");
    expect(svc.environment.FOLIO_ADMIN_TOKEN_FILE).toBeUndefined();
    expect(parsed.volumes.folio_data.name).toBe("${FOLIO_DATA_VOLUME:-folio-data}");
    expect(raw.toLowerCase()).not.toContain("tandem");
  });

  test("compose.admin.yaml and compose.build.yaml are valid YAML with expected contracts", () => {
    const admin = Bun.YAML.parse(readDeploy("compose.admin.yaml")) as {
      services: {
        folio: {
          ports: string[];
          environment: Record<string, string>;
          secrets: string[];
        };
      };
      secrets: { folio_admin_token: { file: string } };
    };
    expect(admin.services.folio.ports).toEqual(["127.0.0.1:${FOLIO_ADMIN_BIND_PORT:-8081}:8081"]);
    expect(admin.services.folio.environment.FOLIO_ADMIN_TOKEN_FILE).toBe(
      "/run/secrets/folio_admin_token",
    );
    expect(admin.services.folio.environment.FOLIO_ADMIN_PORT).toBe("8081");
    expect(admin.services.folio.secrets).toContain("folio_admin_token");
    expect(admin.secrets.folio_admin_token.file).toContain("folio-admin.secret");

    const buildOverlay = Bun.YAML.parse(readDeploy("compose.build.yaml")) as {
      services: { folio: { image: string; build: { context: string; dockerfile: string } } };
    };
    expect(buildOverlay.services.folio.image).not.toContain(":latest");
    expect(buildOverlay.services.folio.build.context).toBe("..");
    expect(buildOverlay.services.folio.build.dockerfile).toBe("deploy/Dockerfile");
  });

  test("smoke.ts preflight fails honestly when server/index.ts is absent", () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "folio-preflight-"));
    try {
      const cfg = loadConfig({ FOLIO_REPO_ROOT: tempRoot });
      expect(() => validatePrerequisites(cfg)).toThrow(PreflightError);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
