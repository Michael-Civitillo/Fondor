/**
 * The scripts beside the app are plain JavaScript that nothing compiles: a
 * mistake in one is found when somebody runs it. The end-to-end suite once
 * declared a name twice and could not be started at all, which went unseen
 * because no check that runs by itself ever loaded it. So each is parsed here.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const root = process.cwd();

function scripts(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // What a build leaves behind is not ours to check.
      if (!["node_modules", "dist", "build", ".cache"].includes(entry.name)) scripts(at, found);
    } else if (/\.(mjs|cjs)$/.test(entry.name)) found.push(at);
  }
  return found;
}

describe("the scripts beside the app", () => {
  const all = [...scripts("scripts"), ...scripts("packaging")].sort();

  it("are found", () => {
    assert.ok(all.includes(path.join("scripts", "e2e", "run.mjs")), all.join(", "));
    assert.ok(all.includes(path.join("packaging", "smoke.mjs")), all.join(", "));
  });

  it("can each be parsed", () => {
    const broken: string[] = [];
    for (const file of all) {
      const checked = spawnSync(process.execPath, ["--check", path.join(root, file)], { encoding: "utf-8" });
      if (checked.status !== 0) broken.push(`${file}: ${(checked.stderr || "").split("\n").find((l) => /Error/.test(l)) ?? checked.status}`);
    }
    assert.deepEqual(broken, []);
  });
});
