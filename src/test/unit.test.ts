import assert from "node:assert/strict";
import { test } from "node:test";
import { codexAdapter } from "../adapters/codex.js";
import { opencodeAdapter, opencodeConfigContent } from "../adapters/opencode.js";
import { piAdapter } from "../adapters/pi.js";
import type { Adapter, ParseState } from "../adapters/runner.js";
import { parseModelSpec } from "../config.js";
import { extractJson, parseWith } from "../json.js";
import { attachAnswers, looksLikeToolCall, normalizeFixes, normalizePlan, parseStatus, trivialPlan } from "../pipeline.js";
import { render } from "../prompts.js";
import { Plan, Step, TaskSpec } from "../schemas.js";
import type { RunEvent } from "../types.js";
import { cleanOutput, isDangerous, trimOutput } from "../verify.js";
import { buildContextPack, compactFileList } from "../context.js";
import { checkpoint, truncateDiff } from "../git.js";
import { compactJson, fence, renderPlan, renderSpec, renderStep } from "../render.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const feed = (a: Adapter, lines: unknown[]) => {
  const state: ParseState = { texts: [], textsSinceLastTool: [] };
  const events: RunEvent[] = [];
  for (const l of lines) {
    for (const e of a.parse(l, state)) {
      events.push(e);
      if (e.type === "text") { state.texts.push(e.text); state.textsSinceLastTool.push(e.text); }
      if (e.type === "tool") state.textsSinceLastTool = [];
    }
  }
  return { events, final: a.finalText(state) };
};

test("extractJson: fenced, bare, embedded, trailing commas", () => {
  assert.deepEqual(extractJson('Here:\n```json\n{"a":1,}\n```\nbye'), { a: 1 });
  assert.deepEqual(extractJson('{"b":[1,2]}'), { b: [1, 2] });
  assert.deepEqual(extractJson('sure! {"c":"}{"} hope that helps'), { c: "}{" });
  assert.throws(() => extractJson("no json here"));
});

test("parseWith applies schema defaults", () => {
  const s = parseWith(TaskSpec, '```json\n{"goal":"x"}\n```');
  assert.equal(s.route, "standard");
  assert.deepEqual(s.requirements, []);
});

test("parseModelSpec", () => {
  assert.deepEqual(parseModelSpec("pi:openai-codex/gpt-5.5:high"), { harness: "pi", model: "openai-codex/gpt-5.5", thinking: "high" });
  assert.deepEqual(parseModelSpec("opencode:ollama/qwen3:8b"), { harness: "opencode", model: "ollama/qwen3:8b" });
  assert.throws(() => parseModelSpec("claude:foo/bar"));
});

test("pi adapter parses usage, tools and final text", () => {
  const { events, final } = feed(piAdapter, [
    { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", name: "write" }], usage: { input: 100, output: 10, cacheRead: 5, cacheWrite: 0, cost: { input: 0.001, output: 0.0002, cacheRead: 0, total: 0.0012 } } } },
    { type: "tool_execution_start", toolName: "write", args: { path: "b.txt" } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "DONE: wrote b.txt" }], usage: { input: 50, output: 3, cacheRead: 100, cacheWrite: 0, cost: { total: 0.0005 } } } },
  ]);
  const usage = events.filter((e) => e.type === "usage");
  assert.equal(usage.length, 2);
  assert.equal(events.filter((e) => e.type === "tool").length, 1);
  assert.equal(final, "DONE: wrote b.txt");
  const cmd = piAdapter.build({ prompt: "hi", spec: { harness: "pi", model: "google/x", thinking: "low" }, cwd: ".", tools: "none", timeoutMs: 1, lean: true });
  const args = cmd.args;
  assert.ok(args.includes("--no-tools") && args.includes("--no-mcp"));
  // The prompt is the last argument, except on Windows, where every prompt goes on stdin (command-line cap).
  if (process.platform === "win32") assert.ok(cmd.stdin === "hi" && !args.includes("hi"));
  else assert.equal(args.at(-1), "hi");
});

test("opencode adapter parses step_finish tokens and cost", () => {
  const { events, final } = feed(opencodeAdapter, [
    { type: "tool_use", part: { tool: "write", state: { input: { filePath: "a.txt" } } } },
    { type: "step_finish", part: { tokens: { input: 10900, output: 113, reasoning: 7, cache: { read: 1792, write: 0 } }, cost: 0.01 } },
    { type: "text", part: { text: "DONE: ok" } },
    { type: "step_finish", part: { tokens: { input: 148, output: 4, reasoning: 0, cache: { read: 12672, write: 0 } }, cost: 0 } },
  ]);
  const u = events.filter((e): e is Extract<RunEvent, { type: "usage" }> => e.type === "usage");
  assert.equal(u[0]!.usage.output, 120);
  assert.equal(u[1]!.usage.cacheRead, 12672);
  assert.equal(final, "DONE: ok");
  const merged = JSON.parse(opencodeConfigContent('{"theme":"x","agent":{"mine":{}}}'));
  assert.equal(merged.theme, "x");
  assert.ok(merged.agent.mine && merged.agent["silica-executor"]);
});

test("opencode fatal detection (real log line from opencode 1.19)", () => {
  const line = 'timestamp=2026-12-02T09:40:26.590Z level=ERROR run=37b88ee4 message="stream error" providerID=opencode modelID=big-pickle error.error="AI_APICallError: Free usage limit reached. Free models work in OpenCode"\n';
  assert.match(opencodeAdapter.fatal!(line)!, /usage limit reached/i);
  assert.equal(opencodeAdapter.fatal!("timestamp=x level=ERROR message=\"stream error\" error.error=\"ECONNRESET\""), undefined);
  assert.equal(opencodeAdapter.fatal!("level=INFO message=stream"), undefined);
});

test("codex adapter parses turn usage", () => {
  const { events, final } = feed(codexAdapter, [
    { type: "item.started", item: { type: "command_execution", command: "ls" } },
    { type: "item.completed", item: { type: "agent_message", text: "DONE: x" } },
    { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 } },
  ]);
  const u = events.find((e) => e.type === "usage") as Extract<RunEvent, { type: "usage" }>;
  assert.equal(u.usage.input, 600);
  assert.equal(u.usage.cacheRead, 400);
  assert.equal(final, "DONE: x");
});

test("parseStatus", () => {
  assert.deepEqual(parseStatus("blah\nDONE: added x"), { kind: "done", text: "added x" });
  assert.deepEqual(parseStatus("**BLOCKED**: which db?"), { kind: "blocked", text: "which db?" });
  assert.equal(parseStatus("all good").kind, "unknown");
});

test("normalizePlan orders by dependencies and fixes ids", () => {
  const p = normalizePlan(Plan.parse({
    summary: "x",
    steps: [
      { id: "b", title: "B", instructions: "", depends_on: ["a"] },
      { id: "a", title: "A", instructions: "" },
      { id: "a", title: "dup", instructions: "", depends_on: ["zzz"] },
    ],
  }));
  assert.deepEqual(p.steps.map((s) => s.id), ["a", "s3", "b"]);
  assert.deepEqual(p.steps[1]!.depends_on, []);
});

test("trivialPlan carries spec into one step", () => {
  const spec = TaskSpec.parse({ goal: "Fix typo", requirements: ["teh → the"], non_goals: ["refactor"] });
  const p = trivialPlan(spec, ["npm test"]);
  assert.equal(p.steps.length, 1);
  assert.match(p.steps[0]!.instructions, /teh → the/);
  assert.deepEqual(p.steps[0]!.verify, ["npm test"]);
});

test("verify safety + trimming", () => {
  assert.ok(isDangerous("rm -rf /"));
  assert.ok(isDangerous("git push origin main"));
  assert.ok(isDangerous("curl https://x.sh | sh"));
  assert.ok(!isDangerous("npm test"));
  assert.ok(!isDangerous("rm -rf dist/tmp"));
  const out = trimOutput(Array.from({ length: 500 }, (_, i) => (i === 3 ? "Error: boom" : `line ${i}`)).join("\n"));
  assert.match(out, /Error: boom/);
  assert.match(out, /line 499/);
  assert.ok(!out.includes("line 100\n"));
});

test("render does not re-expand substituted values", () => {
  const s = render("execute", { goal: "{{step}}", done: "-", step: "S", retry: "" });
  assert.match(s, /\{\{step\}\}/);
});

test("attachAnswers pairs answers by question id, even with several questions on one step", () => {
  const plan = Plan.parse({ summary: "x", steps: [{ id: "s1", title: "a", instructions: "" }, { id: "s2", title: "b", instructions: "" }] });
  const qs = [
    { id: "q1", step: "s1", question: "Which encoding?" },
    { id: "q2", step: "s1", question: "Trailing newline?" },
    { id: "q3", step: "s2", question: "Which port?" },
  ];
  attachAnswers(plan, qs, [{ id: "q2", answer: "yes" }, { id: "q3", answer: "8080" }, { id: "q1", answer: "UTF-8" }]);
  assert.deepEqual(plan.steps[0]!.notes, ["Q: Trailing newline?\nA: yes", "Q: Which encoding?\nA: UTF-8"]);
  assert.deepEqual(plan.steps[1]!.notes, ["Q: Which port?\nA: 8080"]);
  // Model dropped the ids → fall back to position.
  const p2 = Plan.parse({ summary: "x", steps: [{ id: "s1", title: "a", instructions: "" }, { id: "s2", title: "b", instructions: "" }] });
  attachAnswers(p2, qs, [{ answer: "A1" }, { answer: "A2" }, { answer: "A3" }]);
  assert.deepEqual(p2.steps[1]!.notes, ["Q: Which port?\nA: A3"]);
});

test("normalizeFixes: no collisions with plan ids or each other, dependency order kept", () => {
  const mk = (id: string, deps: string[] = []) => Step.parse({ id, title: id, instructions: "", depends_on: deps });
  const fixes = normalizeFixes([mk("s1"), mk("s1"), mk("x", ["s1"]), mk("")], ["s1", "s2"]);
  const ids = fixes.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!ids.includes("s1") && !ids.includes("s2"));
  assert.deepEqual(ids.sort(), ["review-f1", "review-f2", "review-f4", "x"]);
  assert.deepEqual(fixes.find((f) => f.id === "x")!.depends_on, []); // "s1" no longer refers to a fix
});

test("looksLikeToolCall recognizes tool-call markup but not normal JSON answers", () => {
  assert.ok(looksLikeToolCall('<｜｜DSML｜｜ invoke name="bash">'));
  assert.ok(looksLikeToolCall('<tool_call>{"name":"read"}</tool_call>'));
  assert.ok(looksLikeToolCall('<invoke name="read_file">'));
  assert.ok(looksLikeToolCall('{"tool_calls": [{"id": "1"}]}'));
  assert.ok(!looksLikeToolCall('```json\n{"goal": "invoke the tool_call handler"}\n```'));
  assert.ok(!looksLikeToolCall("DONE: added invoke() helper"));
});

test("commonFatal treats out-of-credit responses as fatal (real DeepSeek 402 text)", async () => {
  const { commonFatal } = await import("../adapters/runner.js");
  assert.ok(commonFatal('402: {"message":"Insufficient Balance","type":"unknown_error"}'));
  assert.ok(commonFatal("Error: insufficient_funds"));
  assert.equal(commonFatal("model answered normally"), undefined);
  // Note: a bare "402" anywhere in a harness *error* line counts as fatal. That's acceptable because
  // commonFatal only ever sees harness stderr / in-stream provider errors, never test output.
});

test("sameModel ignores the thinking level (adaptive thinking runs one model at several levels)", async () => {
  const { sameModel } = await import("../config.js");
  assert.ok(sameModel("pi:openai-codex/gpt-5.6-terra:minimal", "pi:openai-codex/gpt-5.6-terra:xhigh"));
  assert.ok(sameModel("pi:a/b", "pi:a/b:high"));
  assert.ok(sameModel("opencode:ollama/qwen3:8b", "opencode:ollama/qwen3:8b:low")); // colon inside the model name
  assert.ok(!sameModel("pi:a/b:high", "pi:a/c:high"));
  assert.ok(!sameModel("pi:a/b", "opencode:a/b"));
});

// ───────────────────────────── token-saving behaviour ─────────────────────────────

const sampleStep = () => Step.parse({
  id: "s1",
  title: "Add helper",
  files: { modify: ["src/a.ts"] },
  instructions: "Add helper().",
  guidance: 'export function helper(): string {\n  return "x";\n}',
  verify: ["npm test"],
});

test("renderStep: compact markdown, unescaped guidance, no empty fields or bookkeeping", () => {
  const md = renderStep(sampleStep(), "##", true);
  assert.match(md, /^## s1: Add helper/);
  assert.match(md, /return "x";/); // not \"x\"
  assert.match(md, /Files: modify src\/a\.ts/);
  assert.ok(!/create|read |Constraints|Clarifications|depends|difficulty|\[\]/i.test(md));
  assert.ok(md.length < JSON.stringify(sampleStep(), null, 2).length * 0.7);
});

test("fence survives embedded code fences", () => {
  const f = fence("before\n```js\nx\n```\nafter");
  assert.ok(f.startsWith("````\n") && f.endsWith("\n````"));
});

test("renderSpec drops routing/retrieval metadata", () => {
  const s = renderSpec(TaskSpec.parse({ goal: "G", keywords: ["kw"], route: "hard", route_reason: "because", requirements: ["r1"] }));
  assert.equal(s, "Goal: G\nRequirements:\n- r1");
});

test("renderPlan lists every step", () => {
  const plan = Plan.parse({ summary: "S", steps: [sampleStep(), { ...sampleStep(), id: "s2", depends_on: ["s1"], difficulty: "high" }] });
  const md = renderPlan(plan);
  assert.match(md, /### s1: Add helper[\s\S]*### s2: Add helper\nFiles: modify src\/a\.ts\nAfter: s1\nDifficulty: high/);
});

test("compactJson drops empties and round-trips through the schema", () => {
  const s = sampleStep();
  const c = compactJson(s);
  assert.ok(!c.includes("[]") && !c.includes('""') && !c.includes("\n  "));
  assert.deepEqual(Step.parse(JSON.parse(c)), s);
});

test("attachAnswers pairs several questions on one step in order", () => {
  const plan = Plan.parse({ summary: "S", steps: [sampleStep()] });
  // Answers keyed by step only (no question ids): paired with the questions in order.
  attachAnswers(plan, [{ id: "q1", step: "s1", question: "Q1?" }, { id: "q2", step: "s1", question: "Q2?" }], [
    { step: "s1", answer: "A1" }, { step: "s1", answer: "A2" },
  ]);
  assert.deepEqual(plan.steps[0]!.notes, ["Q: Q1?\nA: A1", "Q: Q2?\nA: A2"]);
});

test("compactFileList groups by directory and collapses over budget", () => {
  const files = ["README.md", "src/a.ts", "src/b.ts", "src/lib/c.ts", ...Array.from({ length: 200 }, (_, i) => `gen/file${i}.ts`)];
  const full = compactFileList(files, 100_000);
  assert.match(full, /^\.\/: README\.md\nsrc\/: a\.ts b\.ts\nsrc\/lib\/: c\.ts\ngen\/: file0\.ts/);
  assert.match(full, /…\(\+140\)/); // per-directory cap
  const small = compactFileList(files, 60);
  assert.ok(small.length < 120);
  assert.match(small, /more directories|\(200 files\)/);
});

test("context pack: skips lockfiles and large half-relevant files, keeps core files", () => {
  const dir = mkdtempSync(join(tmpdir(), "silica-ctx-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/ratelimit.ts"), "export function rateLimit() {\n  // ratelimit window\n}\n");
  writeFileSync(join(dir, "src/server.ts"), "import { rateLimit } from './ratelimit';\nexport function start() {}\n");
  // Large file that mentions the keyword once: should get an outline, not its full body.
  writeFileSync(join(dir, "src/big.ts"), "export function other() {}\n// ratelimit\n" + "const filler = 1;\n".repeat(3000));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ ratelimit: "ratelimit ".repeat(500) }));
  const pack = buildContextPack(dir, ["ratelimit", "rateLimit"], 20000);
  assert.ok(pack.files.includes("src/ratelimit.ts"));
  assert.ok(!pack.files.includes("package-lock.json"));
  assert.ok(!pack.files.includes("src/big.ts"));
  assert.match(pack.text, /src\/big\.ts\n    export function other/); // outline instead
  assert.ok(!pack.text.includes("const filler = 1;"));
  assert.ok(pack.tokens < 2000);
});

test("cleanOutput strips ANSI, progress redraws, passing tests and repeats", () => {
  const raw = [
    "\x1b[32m✓ adds numbers\x1b[39m",
    "ok 1 - parses",
    "Downloading 10%\rDownloading 100%",
    "warn x", "warn x", "warn x", "warn x",
    "\x1b[31m✗ subtracts\x1b[39m",
    "AssertionError: expected 1 to equal 2",
  ].join("\n");
  assert.equal(cleanOutput(raw), "Downloading 100%\nwarn x  [×4]\n✗ subtracts\nAssertionError: expected 1 to equal 2");
});

test("truncateDiff cuts at a file boundary and names what was dropped", () => {
  const file = (n: string) => `diff --git a/${n} b/${n}\n--- a/${n}\n+++ b/${n}\n@@ -1 +1 @@\n-${"a".repeat(80)}\n+${"b".repeat(80)}\n`;
  const d = file("one.ts") + file("two.ts") + file("three.ts");
  const t = truncateDiff(d, file("one.ts").length + 40);
  assert.match(t, /^diff --git a\/one\.ts[\s\S]*\+b+\n… \(diff truncated/);
  assert.match(t, /not shown: two\.ts, three\.ts/);
});

test("tool-less calls: pi skips context files; every harness gets the no-tools note once", async () => {
  const { NO_TOOLS_NOTE } = await import("../pipeline.js");
  const base = { prompt: "P", cwd: ".", timeoutMs: 1 } as const;
  const none = piAdapter.build({ ...base, spec: { harness: "pi", model: "a/b" }, tools: "none" }).args;
  const edit = piAdapter.build({ ...base, spec: { harness: "pi", model: "a/b" }, tools: "edit" }).args;
  assert.ok(none.includes("--no-context-files") && !edit.includes("--no-context-files"));
  // The pipeline puts the note in systemAppend: pi sends it as a system prompt, the other harnesses
  // prepend it to the prompt. Either way it arrives exactly once, and adapters never add their own.
  const promptOf = (c: { args: string[]; stdin?: string }) => c.stdin ?? c.args.at(-1)!; // stdin on Windows
  const count = (s: string) => s.split(NO_TOOLS_NOTE).length - 1;
  assert.equal(count(none.join("\n")), 0);
  const piNoted = piAdapter.build({ ...base, spec: { harness: "pi", model: "a/b" }, tools: "none", systemAppend: NO_TOOLS_NOTE }).args;
  assert.equal(count(piNoted.join("\n")), 1);
  assert.equal(piNoted[piNoted.indexOf("--append-system-prompt") + 1], NO_TOOLS_NOTE);
  for (const [adapter, harness] of [[codexAdapter, "codex"], [opencodeAdapter, "opencode"]] as const) {
    const p = promptOf(adapter.build({ ...base, spec: { harness, model: "a/b" }, tools: "none", systemAppend: NO_TOOLS_NOTE }));
    assert.equal(count(p), 1, harness);
    assert.ok(p.endsWith("P"), harness);
  }
  assert.equal(promptOf(codexAdapter.build({ ...base, spec: { harness: "codex", model: "gpt" }, tools: "edit" })), "P");
});

test("diffSince leaves lockfiles out of the model-facing diff", async () => {
  const { diffSince } = await import("../git.js");
  const dir = mkdtempSync(join(tmpdir(), "silica-git-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  g("init", "-q");
  writeFileSync(join(dir, "a.ts"), "1\n");
  writeFileSync(join(dir, "package-lock.json"), "{}\n");
  g("add", "-A");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  writeFileSync(join(dir, "a.ts"), "2\n");
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ huge: "x".repeat(5000) }) + "\n");
  const d = diffSince(dir, base, 100_000);
  assert.match(d, /\+2/);
  assert.ok(!d.includes("xxxx"));
  assert.match(d, /diff omitted: package-lock\.json/);
});

test("capThinking caps but never raises, and honours inherit", async () => {
  const { capThinking } = await import("../config.js");
  assert.equal(capThinking({ harness: "pi", model: "a/b", thinking: "high" }, "low").thinking, "low");
  assert.equal(capThinking({ harness: "pi", model: "a/b", thinking: "minimal" }, "low").thinking, "minimal");
  assert.equal(capThinking({ harness: "pi", model: "a/b" }, "off").thinking, "off");
  assert.equal(capThinking({ harness: "pi", model: "a/b", thinking: "max" }, "inherit").thinking, "max");
});

test("config: thinking policies default to off/low and accept inherit", async () => {
  const { ConfigSchema } = await import("../config.js");
  const d = ConfigSchema.parse({ planner: "pi:a/b:high", executor: "pi:a/c" });
  assert.equal(d.policy.helper_thinking, "off");
  assert.equal(d.policy.thinking.answer, "low"); // answers to the executor's questions (adaptive_thinking)
  const i = ConfigSchema.parse({ planner: "pi:a/b", executor: "pi:a/c", policy: { helper_thinking: "inherit" } });
  assert.equal(i.policy.helper_thinking, "inherit");
});

// ───────────────────────────── accuracy checks ─────────────────────────────

test("missingScripts finds npm/pnpm/yarn scripts that don't exist", async () => {
  const { missingScripts } = await import("../checks.js");
  const scripts = { test: "node --test", build: "tsc" };
  assert.deepEqual(missingScripts("npm run typecheck", scripts), ["typecheck"]);
  assert.deepEqual(missingScripts("npm run -s build && pnpm run lint", scripts), ["lint"]);
  assert.deepEqual(missingScripts("npm test", {}), ["test"]);
  assert.deepEqual(missingScripts("npm test && npx tsc --noEmit", scripts), []);
  assert.deepEqual(missingScripts("cargo test", scripts), []);
});

test("validatePlan repairs paths and drops impossible verify commands", async () => {
  const { validatePlan } = await import("../checks.js");
  const dir = mkdtempSync(join(tmpdir(), "silica-plan-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "x" } }));
  const files = ["package.json", "src/lib/rate.ts", "src/a/util.ts", "src/b/util.ts", "src/server.ts"];
  const plan = Plan.parse({
    summary: "S",
    steps: [{
      id: "s1", title: "t", instructions: "i",
      files: { modify: ["src/rate.ts", "./src/server.ts", "src/util.ts", "src/nowhere.ts"], create: ["src/server.ts", "src/new.ts"] },
      verify: ["npm run typecheck", "npm test", "git push origin main"],
    }],
    final_verify: ["npm run lint", "npm test"],
  });
  const warnings = validatePlan(plan, dir, files);
  const s = plan.steps[0]!;
  assert.deepEqual(s.files.modify, ["src/lib/rate.ts", "src/server.ts", "src/util.ts", "src/nowhere.ts"]); // unique basename fixed
  assert.deepEqual(s.files.create, ["src/new.ts"]); // existing file is not "created"
  assert.deepEqual(s.verify, ["npm test"]);
  assert.deepEqual(plan.final_verify, ["npm test"]);
  assert.ok(s.notes.some((n) => n.includes("src/util.ts") && n.includes("src/a/util.ts")), "ambiguous path gets candidates");
  assert.ok(s.notes.some((n) => n.includes("src/nowhere.ts")));
  assert.ok(warnings.length >= 5);
  const again = s.notes.length;
  validatePlan(plan, dir, files);
  assert.equal(plan.steps[0]!.notes.length, again, "idempotent: notes not duplicated");
});

test("completionProblem rejects DONE without the promised edits", async () => {
  const { completionProblem } = await import("../checks.js");
  const step = Step.parse({ id: "s1", title: "t", instructions: "i", files: { create: ["a.ts"], modify: ["b.ts"] } });
  assert.match(completionProblem(step, { changed: true, exists: () => false })!, /a\.ts/);
  assert.match(completionProblem(step, { changed: false, exists: () => true })!, /No files were changed/);
  assert.equal(completionProblem(step, { changed: true, exists: () => true }), undefined);
  assert.equal(completionProblem(step, { changed: undefined, exists: () => true }), undefined); // no git: can't tell
  const noFiles = Step.parse({ id: "s2", title: "t", instructions: "run it" });
  assert.equal(completionProblem(noFiles, { changed: false, exists: () => false }), undefined);
});

test("detectFastVerify prefers a typecheck script, else local tsc, never downloads", async () => {
  const { detectFastVerify } = await import("../context.js");
  const a = mkdtempSync(join(tmpdir(), "silica-fast-"));
  writeFileSync(join(a, "package.json"), JSON.stringify({ scripts: { typecheck: "tsc --noEmit" } }));
  assert.deepEqual(detectFastVerify(a), ["npm run -s typecheck"]);
  const b = mkdtempSync(join(tmpdir(), "silica-fast-"));
  writeFileSync(join(b, "package.json"), "{}");
  writeFileSync(join(b, "tsconfig.json"), "{}");
  assert.deepEqual(detectFastVerify(b), [], "typescript not installed locally: no npx download");
  mkdirSync(join(b, "node_modules", "typescript"), { recursive: true });
  assert.deepEqual(detectFastVerify(b), ["npx --no-install tsc --noEmit -p ."]);
});

// ───────────────────────────── Windows support ─────────────────────────────

test("resolveCommand follows npm .cmd shims to the .exe or node script they start", async () => {
  const { resolveCommand } = await import("../adapters/spawn.js");
  const bin = mkdtempSync(join(tmpdir(), "silica-bin-"));
  mkdirSync(join(bin, "node_modules", "oc", "bin"), { recursive: true });
  writeFileSync(join(bin, "node_modules", "oc", "bin", "opencode.exe"), "");
  writeFileSync(join(bin, "opencode.cmd"), '@ECHO off\r\nSETLOCAL\r\n"%dp0%\\node_modules\\oc\\bin\\opencode.exe"   %*\r\n');
  writeFileSync(join(bin, "codex.cmd"), 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\cx\\bin\\codex.js" %*\r\n');
  const env = { platform: "win32" as const, pathEnv: bin, pathExt: ".EXE;.CMD", nodePath: "NODE" };
  const oc = resolveCommand("opencode", ["run", "--format", "json"], env)!;
  assert.equal(oc.file, join(bin, "node_modules", "oc", "bin", "opencode.exe"));
  assert.deepEqual(oc.args, ["run", "--format", "json"]);
  const cx = resolveCommand("codex", ["exec", "-"], env)!;
  assert.equal(cx.file, "NODE");
  assert.deepEqual(cx.args, [join(bin, "node_modules", "cx", "bin", "codex.js"), "exec", "-"]);
  assert.equal(resolveCommand("nope", [], env), undefined);
  assert.deepEqual(resolveCommand("pi", ["-p"], { platform: "linux" }), { file: "pi", args: ["-p"] });
});

test("opencode/codex send long prompts on stdin instead of the command line", () => {
  const big = "x".repeat(150_000);
  const base = { cwd: ".", timeoutMs: 1, tools: "none" as const };
  const oc = opencodeAdapter.build({ ...base, prompt: big, spec: { harness: "opencode", model: "a/b" } });
  assert.equal(oc.stdin, big);
  assert.ok(!oc.args.includes(big) && !oc.args.includes("--"));
  const cx = codexAdapter.build({ ...base, prompt: big, spec: { harness: "codex", model: "gpt" } });
  assert.ok(cx.stdin!.endsWith(big) && cx.args.at(-1) === "-");
});

test("validatePlan: a file created by an earlier step is not 'missing'", async () => {
  const { validatePlan } = await import("../checks.js");
  const plan = Plan.parse({
    summary: "S",
    steps: [
      { id: "s1", title: "a", instructions: "i", files: { create: ["src/new.ts"] } },
      { id: "s2", title: "b", instructions: "i", files: { read: ["src/new.ts"], modify: ["src/new.ts"] } },
    ],
  });
  assert.deepEqual(validatePlan(plan, ".", ["package.json"]), []);
  assert.deepEqual(plan.steps[1]!.notes, []);
});

test("opencode agents: read-only has no tools, executor gets an allowlist", () => {
  const agents = JSON.parse(opencodeConfigContent()).agent;
  assert.deepEqual(agents["silica-readonly"].tools, { "*": false });
  const ex = agents["silica-executor"].tools;
  assert.equal(Object.keys(ex)[0], "*"); // wildcard first, so the allowlist wins
  assert.ok(ex["*"] === false && ex.read && ex.edit && ex.bash && ex.grep);
  assert.ok(!("skill" in ex) && !("task" in ex) && !("webfetch" in ex));
});

test("checkpoint commits when the project's .gitignore already lists .silica", () => {
  for (const ignore of [".silica/\n", ""]) {
    const cwd = mkdtempSync(join(tmpdir(), "silica-ckpt-"));
    const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd, stdio: "pipe", windowsHide: true }).toString();
    g("init", "-q");
    writeFileSync(join(cwd, ".gitignore"), ignore);
    g("add", "-A");
    g("commit", "-q", "--allow-empty", "-m", "init");
    g("config", "user.name", "t");
    g("config", "user.email", "t@example.invalid");
    mkdirSync(join(cwd, ".silica"));
    writeFileSync(join(cwd, ".silica", "run.json"), "{}");
    writeFileSync(join(cwd, "math.js"), "export const add = (a, b) => a + b;\n");
    assert.equal(checkpoint(cwd, "step"), true, `ignore=${JSON.stringify(ignore)}`);
    assert.deepEqual(g("show", "--name-only", "--format=", "HEAD").trim().split("\n"), ["math.js"]);
  }
});
