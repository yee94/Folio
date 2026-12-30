import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Only run the two checked-in, local sandbox recipes. No deployment commands.
const text = readFileSync("README.md", "utf8");
const recipes = [
  ...text.matchAll(/```sh\n(demo=\$\(mktemp -d\)\n[\s\S]*?)\n```/g),
];
if (recipes.length !== 2) throw Error("Expected two local README recipes");
const sandbox = mkdtempSync(join(tmpdir(), "folio-readme-"));
try {
  for (const [, script] of recipes) {
    const p = Bun.spawnSync(["bash", "-eu", "-c", script], {
      env: { ...process.env, TMPDIR: sandbox },
    });
    if (p.exitCode !== 0) throw Error(p.stderr.toString());
    const stdout = p.stdout.toString().trim();
    if (script.includes("sqlite3") && !stdout.endsWith("n1|Folio|"))
      throw Error("unexpected SQLite example result");
    console.log(
      `README ${script.includes("sqlite3") ? "SQLite" : "Markdown"} verified`,
    );
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
