process.env.SILICA_QUIET = "1";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { formatBriefPlan, formatBriefResult } from "../brief.js";
import { Plan, TaskSpec } from "../schemas.js";
import { MARKER, SKILL_SOURCE } from "../skill.js";
import { tempDir } from "./fake.js";

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));
function silica(cwd: string, args: string[], opts: { home?: string; input?: string } = {}) {
  const { SILICA_QUIET: _q, NODE_TEST_CONTEXT: _c, CODEX_HOME: _h, ...env } = process.env;
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd, encoding: "utf8", input: opts.input ?? "",
    // Windows resolves homedir() from USERPROFILE, not HOME: set both so the test never touches the real home.
    env: { ...env, NO_COLOR: "1", ...(opts.home ? { HOME: opts.home, USERPROFILE: opts.home } : {}) },
  });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

describe("the silica skill file", () => {
  const text = readFileSync(SKILL_SOURCE, "utf8");
  test("frontmatter uses only keys both Codex and Antigravity accept, with a name", () => {
    const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    const keys = fm.split("\n").map((l) => /^([\w-]+):/.exec(l)?.[1]).filter(Boolean);
    assert.deepEqual(keys, ["name", "description"]); // Codex allows: name, description, license, allowed-tools, metadata
    assert.match(fm, /^name: silica$/m);
  });
  test("instructs the agent to delegate, stay out of the sandbox, use --brief and stdin, and ask before executing", () => {
    assert.ok(text.includes(MARKER));
    assert.match(text, /Don't do the task yourself/);
    assert.match(text, /outside the sandbox/);
    assert.match(text, /silica plan --brief -f - <<'SILICA_TASK'/);
    assert.match(text, /Execute this plan\?/);
    assert.match(text, /silica exec <run-id> --yes --brief/);
  });
});

describe("silica skill install / uninstall", () => {
  test("installs for Codex and Antigravity under HOME, idempotently, and uninstalls cleanly", () => {
    const home = tempDir();
    const codexPath = join(home, ".codex", "skills", "silica", "SKILL.md");
    const agyPath = join(home, ".gemini", "config", "skills", "silica", "SKILL.md");
    let r = silica(tempDir(), ["skill", "install", "--codex", "--antigravity"], { home });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /codex: created/);
    assert.match(r.out, /\$silica <your task>/);
    assert.match(r.out, /\/silica <your task>/);
    assert.equal(readFileSync(codexPath, "utf8"), readFileSync(SKILL_SOURCE, "utf8"));
    assert.ok(existsSync(agyPath));
    r = silica(tempDir(), ["skill", "install", "--codex"], { home });
    assert.match(r.out, /codex: unchanged/);
    r = silica(tempDir(), ["skill", "uninstall", "--codex", "--antigravity"], { home });
    assert.match(r.out, /codex: removed/);
    assert.ok(!existsSync(codexPath) && !existsSync(agyPath));
  });

  test("never overwrites or deletes a silica skill it didn't install", () => {
    const home = tempDir();
    const p = join(home, ".codex", "skills", "silica", "SKILL.md");
    mkdirSync(join(home, ".codex", "skills", "silica"), { recursive: true });
    writeFileSync(p, "---\nname: silica\ndescription: someone else's\n---\nmine");
    let r = silica(tempDir(), ["skill", "install", "--codex"], { home });
    assert.match(r.out, /wasn't installed by Silica; left alone/);
    assert.match(readFileSync(p, "utf8"), /someone else's/);
    r = silica(tempDir(), ["skill", "uninstall", "--codex"], { home });
    assert.match(readFileSync(p, "utf8"), /someone else's/);
    r = silica(tempDir(), ["skill", "install", "--codex", "--force"], { home });
    assert.match(r.out, /codex: updated/);
  });

  test("--project installs into the repo's .agents/skills", () => {
    const cwd = tempDir();
    const r = silica(cwd, ["skill", "install", "--project"], { home: tempDir() });
    assert.equal(r.code, 0, r.out);
    assert.ok(existsSync(join(cwd, ".agents", "skills", "silica", "SKILL.md")));
  });

  test("bad subcommand explains usage", () => {
    const r = silica(tempDir(), ["skill", "frob"], { home: tempDir() });
    assert.equal(r.code, 1);
    assert.match(r.out, /Usage: silica skill install\|uninstall/);
  });
});

describe("--brief output", () => {
  test("errors still reach the calling agent (progress output is silenced)", () => {
    const r = silica(tempDir(), ["plan", "--brief", "-f", "-"], { input: "add a thing", home: tempDir() });
    assert.equal(r.code, 1);
    assert.match(r.out, /^SILICA RESULT: failed\nerror: No planner\/executor configured/m);
  });

  test("-f - reads the task from stdin", () => {
    const r = silica(tempDir(), ["plan", "--brief", "-f", "-"], { input: "   ", home: tempDir() });
    assert.match(r.out, /Usage: silica plan/); // empty stdin → usage error, proving stdin was read
  });

  const spec = TaskSpec.parse({ goal: "Add coupons", route: "standard", assumptions: ["codes are case-insensitive"] });
  const plan = Plan.parse({
    summary: "s",
    steps: [{ id: "s1", title: "Coupon module", instructions: "i", files: { create: ["src/coupons.js"], modify: ["src/cart.js"] }, verify: ["npm test"] }],
    risks: ["rounding"],
  });
  const rec = (model: string, n: number, costUsd: number) => ({ model, usage: { input: n, output: 0, cacheRead: 0, cacheWrite: 0, costUsd }, costUsd });

  test("plan: id, goal, assumptions, numbered steps with files, cost and the exact next command", () => {
    const out = formatBriefPlan({ id: "R1" }, spec, plan, [rec("pi:a/strong:minimal", 5000, 0.02), rec("pi:a/cheap", 1000, 0.001)], "pi:a/strong:high");
    assert.match(out, /^SILICA PLAN R1 \(route: standard\)/);
    assert.match(out, /- codes are case-insensitive/);
    assert.match(out, /1\. Coupon module  \[\+src\/coupons\.js ~src\/cart\.js\]  verify: npm test/);
    assert.match(out, /\$0\.0210 .*strong model 5\.0k tokens · cheap model 1\.0k tokens/);
    assert.match(out, /execute: silica exec R1 --yes --brief/);
  });

  test("result: branch, changed files, tests, cost and keep/discard commands; failures say how to retry", () => {
    const ok = formatBriefResult({
      meta: { id: "R1", status: "done", branch: "silica/coupons-r1", baseBranch: "main", base: "abc" }, ok: true,
      records: [rec("codex:gpt-6-luna", 2000, 0)], plannerSpec: "codex:gpt-5.6-terra:high",
      diffStat: " src/coupons.js | 20 ++++\n 1 file changed, 20 insertions(+)", verify: ["npm test"],
    });
    assert.match(ok, /^SILICA RESULT: done/);
    assert.match(ok, /changed:\n  src\/coupons\.js \| 20 \+\+\+\+/);
    assert.match(ok, /tests: passed \(npm test\)/);
    assert.match(ok, /cost not reported by the harness/);
    assert.match(ok, /keep: git checkout main && git merge silica\/coupons-r1/);
    assert.match(ok, /discard: silica undo R1 --yes/);
    const bad = formatBriefResult({
      meta: { id: "R2", status: "failed" }, ok: false, error: "step s1 failed\nmore", records: [], plannerSpec: "x", verify: [],
      failures: ["/r/failure-s1.json"],
    });
    assert.match(bad, /^SILICA RESULT: failed\nrun: R2\nerror: step s1 failed$/m);
    assert.match(bad, /failure details: \/r\/failure-s1\.json/);
    assert.match(bad, /retry after fixing: silica exec R2 --yes --brief/);
  });

  test("a failed PLAN doesn't suggest executing a plan that was never saved", () => {
    const out = formatBriefResult({ meta: { id: "R3", status: "failed" }, ok: false, error: "EPERM", records: [], plannerSpec: "x", verify: [], stage: "plan" });
    assert.match(out, /retry after fixing: run the same request again/);
    assert.doesNotMatch(out, /silica exec/);
  });

  test("the skill strips the invocation word and never runs silica inside the sandbox", () => {
    const text = readFileSync(SKILL_SOURCE, "utf8");
    assert.match(text, /Drop the `\/silica` or `\$silica` word itself/);
    assert.match(text, /Never run `silica plan` or `silica exec` inside the sandbox/);
    assert.match(text, /"\$SHELL" -ic 'silica --version'/);
  });
});
