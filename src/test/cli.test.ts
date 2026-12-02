process.env.SILICA_QUIET = "1";

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { loadConfig } from "../config.js";
import * as git from "../git.js";
import { tempDir } from "./fake.js";

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));

/** Run the built CLI without a TTY, like a script or CI would. */
function silica(cwd: string, ...args: string[]) {
  const { SILICA_QUIET: _q, NODE_TEST_CONTEXT: _c, ...env } = process.env;
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...env, NO_COLOR: "1" }, input: "" });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function repoWithRunBranch() {
  const cwd = tempDir();
  const g = (...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" }).toString().trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(cwd, "README.md"), "hi\n");
  g("add", "-A");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  g("branch", "silica/feature-abcd");
  const runDir = join(cwd, ".silica", "runs", "20260101-000000-abcd");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "run.json"), JSON.stringify({
    id: "20260101-000000-abcd", request: "x", status: "done", createdAt: "", planner: "", executor: "",
    base: g("rev-parse", "HEAD"), baseBranch: "main", branch: "silica/feature-abcd",
  }));
  return cwd;
}

describe("cli", () => {
  test("init rejects a bad spec before probing harnesses", () => {
    const r = silica(tempDir(), "init", "--planner", "nonsense");
    assert.equal(r.code, 1);
    assert.match(r.out, /harness must be one of/);
    assert.doesNotMatch(r.out, /Detecting harnesses/);
  });

  test("placeholder models from `silica init` are rejected with an actionable message", () => {
    assert.throws(
      () => loadConfig(tempDir(), { planner: "pi:<provider>/<strong-model>:high", executor: "pi:deepseek/deepseek-flash" }),
      /planner is still the placeholder .*Edit \.silica\/config\.yaml/,
    );
    const r = silica(tempDir(), "doctor", "--planner", "pi:x/y", "--executor", "pi:<provider>/<cheap-model>");
    assert.equal(r.code, 1);
    assert.match(r.out, /executor is still the placeholder/);
  });

  test("undo without a terminal refuses and says how to confirm; --yes performs it", () => {
    const cwd = repoWithRunBranch();
    const refused = silica(cwd, "undo");
    assert.equal(refused.code, 0);
    assert.match(refused.out, /Pass --yes/);
    assert.ok(git.branchExists(cwd, "silica/feature-abcd"));

    const done = silica(cwd, "undo", "--yes");
    assert.equal(done.code, 0, done.out);
    assert.match(done.out, /deleted silica\/feature-abcd/);
    assert.equal(git.branchExists(cwd, "silica/feature-abcd"), false);
    assert.equal(git.currentBranch(cwd), "main");
  });

  test("unknown command and empty task exit 1", () => {
    assert.equal(silica(tempDir(), "frobnicate").code, 1);
    assert.equal(silica(tempDir(), "run", "--planner", "pi:a/b", "--executor", "pi:c/d").code, 1);
  });
});

describe("cli: bench argument validation", () => {
  const cfg = ["--planner", "pi:a/b", "--executor", "pi:c/d"];
  test("--reps / --concurrency must be whole numbers ≥ 1", () => {
    for (const args of [["--reps", "abc"], ["--reps", "0"], ["--concurrency", "0"], ["--reps", "1.5"]]) {
      const r = silica(tempDir(), "bench", ...cfg, ...args);
      assert.equal(r.code, 1, args.join(" "));
      assert.match(r.out, /must be a whole number/);
    }
  });
});
