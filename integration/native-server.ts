// Test fixture only. The SDK talks to the same executable shipped to operators.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

export async function startServer(opts: { dir: string; adminToken: string }) {
  const tokenFile = opts.dir + ".admin";
  writeFileSync(tokenFile, opts.adminToken, { mode: 0o600 });
  const exe = resolve(
    import.meta.dir,
    "../build/folio-server" + (process.platform === "win32" ? ".exe" : ""),
  );
  const child = spawn(exe, [], {
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      PATH: "",
      FOLIO_DIR: opts.dir,
      FOLIO_ADMIN_TOKEN_FILE: tokenFile,
      FOLIO_PORT: "0",
      FOLIO_HOST: "127.0.0.1",
      FOLIO_ADMIN_PORT: "",
      FOLIO_REQUIRE_EXISTING_IDENTITY: "0",
    },
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      closed.then(() => {
        throw Error("Server exited before ready");
      }),
    ]);
    const { url } = JSON.parse(line);
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
      throw Error("Invalid server endpoint");
    return {
      url: url as string,
      async stop() {
        if (child.exitCode === null) child.kill();
        await closed;
      },
    };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}
