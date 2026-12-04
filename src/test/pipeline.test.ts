process.env.SILICA_QUIET = "1";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { BudgetExceeded, HarnessError, Pipeline } from "../pipeline.js";
import { TaskSpec } from "../schemas.js";
import * as git from "../git.js";
import { FakeLLM, json, makePipeline, spec, step, tempDir, testConfig, type Call } from "./fake.js";
import type { Thinking } from "../types.js";

/** Executor behavior: create the file the step asks for, then report DONE. */
const doStep = (c: Call) => {
  // The step is rendered as compact Markdown: its instructions are a line of their own after the heading.
  const m = /^create ([\w]+\.[a-z]+)/m.exec(c.req.prompt.slice(c.req.prompt.indexOf("# YOUR STEP")));
  if (m) writeFileSync(join(c.req.cwd, m[1]!), "x");
  return "working…\nDONE: created " + (m?.[1] ?? "?");
};
const noop = () => "DONE: did nothing";

describe("pipeline: happy path", () => {
  test("polish → plan → executability Q&A → execute → verify, with ledger accounting", async () => {
    const cwd = tempDir();
    const fake = new FakeLLM({
      polish: () => json(spec()),
      plan: () => json({ summary: "two files", steps: [step("s1", "a.txt"), step("s2", "b.txt", { depends_on: ["s1"] })] }),
      check: () => json({ questions: [{ step: "s1", question: "Which encoding?" }] }),
      answer: () => json({ answers: [{ step: "s1", answer: "UTF-8" }] }),
      execute: doStep,
    });
    const p = makePipeline(cwd, fake);
    const s = await p.polish("make files", false);
    const plan = await p.plan(s);
    assert.match(plan.steps[0]!.notes.join("\n"), /Q: Which encoding\?\nA: UTF-8/);
    assert.equal(await p.execute(s, plan), true);
    assert.ok(existsSync(join(cwd, "a.txt")) && existsSync(join(cwd, "b.txt")));

    assert.deepEqual(fake.kinds(), ["polish", "plan", "check", "answer", "execute", "execute"]);
    // Roles: cheap model polishes/checks/executes, strong model plans/answers.
    // Helper calls (polish, check) run the executor with thinking off (policy.helper_thinking).
    assert.deepEqual(fake.trace("polish", "plan", "check", "answer"), ["polish@cheap:off", "plan@strong:high", "check@cheap:off", "answer@strong:high"]);
    // Ledger: one record per call, cost summed.
    assert.equal(p.ledger.records.length, 6);
    assert.ok(Math.abs(p.ledger.totalCost() - 0.006) < 1e-9);
    // Step 2 is told what step 1 did.
    const s2 = fake.calls.filter((c) => c.kind === "execute")[1]!;
    assert.match(s2.req.prompt, /s1 create a\.txt: created a\.txt/);
    // The executor runs lean with edit tools; planner calls run without tools.
    assert.equal(fake.calls[4]!.req.tools, "edit");
    assert.equal(fake.calls[4]!.req.lean, true);
    assert.equal(fake.calls[1]!.req.tools, "none");
  });

  test("trivial route skips the planner entirely", async () => {
    const cwd = tempDir();
    const fake = new FakeLLM({ polish: () => json(spec({ route: "trivial" })), execute: doStep });
    const p = makePipeline(cwd, fake, testConfig({ verify: ["test -f a.txt"] }));
    const s = await p.polish("x", false);
    const plan = await p.plan(s);
    assert.equal(plan.steps.length, 1);
    // trivial plan's instructions are the spec text, so the fake executor won't find a filename; create it here.
    writeFileSync(join(cwd, "a.txt"), "x");
    assert.equal(await p.execute(s, plan), true);
    assert.deepEqual(fake.kinds(), ["polish", "execute"]);
  });

  test("single low-difficulty step skips the executability check", async () => {
    const cwd = tempDir();
    const fake = new FakeLLM({
      plan: () => json({ summary: "one", steps: [step("s1", "a.txt", { difficulty: "low" })] }),
    });
    await makePipeline(cwd, fake).plan(TaskSpec.parse(spec()));
    assert.deepEqual(fake.kinds(), ["plan"]);
  });

  test("unanswered open questions become visible assumptions (non-interactive)", async () => {
    const fake = new FakeLLM({ polish: () => json(spec({ open_questions: ["Which DB?"] })) });
    const s = await makePipeline(tempDir(), fake).polish("x", true);
    assert.deepEqual(s.open_questions, []);
    assert.match(s.assumptions.join(), /UNANSWERED: Which DB\?/);
  });
});

describe("pipeline: escalation ladder", () => {
  const plan1 = () => json({ summary: "one", steps: [step("s1", "a.txt", { difficulty: "low" })] });

  test("retries → mid → planner amends → executor → planner executes", async () => {
    const cwd = tempDir();
    const fake = new FakeLLM({
      plan: plan1,
      amend: (c) => json({ ...step("s1", "a.txt"), instructions: "create a.txt (amended, be careful)" }),
      execute: (c) => (c.model.includes("strong") ? doStep(c) : noop()), // only the planner succeeds
    });
    const p = makePipeline(cwd, fake, testConfig({ mid: "pi:test/mid" }));
    const s = TaskSpec.parse(spec());
    assert.equal(await p.execute(s, await p.plan(s)), true);
    assert.deepEqual(fake.trace("execute", "amend"), [
      "execute@cheap", "execute@cheap", "execute@cheap", // 1 + executor_retries(2)
      "execute@mid",
      "amend@strong:high", "execute@cheap",              // planner rewrites, cheap model tries again
      "execute@strong:high",                             // last resort: planner does it
    ]);
    const execs = fake.calls.filter((c) => c.kind === "execute");
    assert.doesNotMatch(execs[0]!.req.prompt, /PREVIOUS ATTEMPT FAILED/);
    assert.match(execs[1]!.req.prompt, /PREVIOUS ATTEMPT FAILED[\s\S]*test -f a\.txt/); // verify output fed back
    assert.equal(execs.length, 6);
    assert.match(execs[4]!.req.prompt, /amended, be careful/);                         // amended step used
    assert.equal(execs[5]!.req.lean, false);                                           // planner runs with full tools
  });

  test("BLOCKED skips the remaining same-model retries", async () => {
    const cwd = tempDir();
    const fake = new FakeLLM({
      plan: plan1,
      execute: (c) => (c.model.includes("mid") ? doStep(c) : "BLOCKED: which encoding?"),
    });
    const p = makePipeline(cwd, fake, testConfig({ mid: "pi:test/mid" }));
    const s = TaskSpec.parse(spec());
    assert.equal(await p.execute(s, await p.plan(s)), true);
    assert.deepEqual(fake.trace("execute"), ["execute@cheap", "execute@mid"]);
    assert.match(fake.calls.at(-1)!.req.prompt, /Executor reported BLOCKED: which encoding\?/);
  });

  test("fatal provider error skips every rung that uses the same model", async () => {
    const cwd = tempDir();
    const fake = new FakeLLM({
      plan: plan1,
      execute: (c) => (c.model.includes("cheap") ? { finalText: "", fatalError: "usage limit reached" } : doStep(c)),
    });
    const p = makePipeline(cwd, fake); // no mid: next different model is the planner
    const s = TaskSpec.parse(spec());
    assert.equal(await p.execute(s, await p.plan(s)), true);
    assert.deepEqual(fake.trace("execute", "amend"), ["execute@cheap", "execute@strong:high"]);
  });

  test("a step that never passes fails the run after the whole ladder", async () => {
    const cwd = tempDir();
    const fake = new FakeLLM({ plan: plan1, amend: () => json(step("s1", "a.txt")), execute: noop });
    const p = makePipeline(cwd, fake);
    const s = TaskSpec.parse(spec());
    assert.equal(await p.execute(s, await p.plan(s)), false);
    assert.equal(fake.calls.filter((c) => c.kind === "execute").length, 5); // 3 cheap + amended cheap + planner
    assert.ok(existsSync(join(p.runDir, "failure-s1.json")));
  });

  test("tool-budget kill counts as a failed attempt", async () => {
    const cwd = tempDir();
    const fake = new FakeLLM({
      plan: plan1,
      execute: (_c, n) => (n === 0 ? { finalText: "partial", killedReason: "tool-budget" } : doStep(_c)),
    });
    const p = makePipeline(cwd, fake);
    const s = TaskSpec.parse(spec());
    assert.equal(await p.execute(s, await p.plan(s)), true);
    assert.match(fake.calls.at(-1)!.req.prompt, /stopped \(tool-budget\)/);
  });
});

describe("pipeline: structured-output failures", () => {
  test("killed planner run throws instead of 'repairing' truncated JSON", async () => {
    const fake = new FakeLLM({ plan: () => ({ finalText: '{"summary": "half', killedReason: "timeout" }) });
    await assert.rejects(makePipeline(tempDir(), fake).plan(TaskSpec.parse(spec())), HarnessError);
    assert.deepEqual(fake.kinds(), ["plan"]); // no repair call was made
  });

  test("empty answer is retried once, then throws without a repair call", async () => {
    const fake = new FakeLLM({ plan: () => ({ finalText: "", error: "upstream 503" }) });
    await assert.rejects(makePipeline(tempDir(), fake).plan(TaskSpec.parse(spec())), /upstream 503/);
    assert.deepEqual(fake.kinds(), ["plan", "plan"]);
  });

  test("a transient empty answer (e.g. reasoning-only turn) recovers on the retry", async () => {
    const fake = new FakeLLM({
      plan: (_c, n) => (n === 0 ? "" : json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low" })] })),
    });
    const plan = await makePipeline(tempDir(), fake).plan(TaskSpec.parse(spec()));
    assert.equal(plan.steps[0]!.id, "s1");
    assert.deepEqual(fake.kinds(), ["plan", "plan"]);
  });

  test("a stalled planner call (provider went silent) is retried once", async () => {
    const fake = new FakeLLM({
      plan: (_c, n) => (n === 0 ? { finalText: "", killedReason: "stalled" } : json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low" })] })),
    });
    const plan = await makePipeline(tempDir(), fake).plan(TaskSpec.parse(spec()));
    assert.equal(plan.steps.length, 1);
    assert.deepEqual(fake.kinds(), ["plan", "plan"]);
  });

  test("fatal provider errors are not retried", async () => {
    const fake = new FakeLLM({ plan: () => ({ finalText: "", fatalError: "Insufficient Balance" }) });
    await assert.rejects(makePipeline(tempDir(), fake).plan(TaskSpec.parse(spec())), /Insufficient Balance/);
    assert.deepEqual(fake.kinds(), ["plan"]);
  });

  test("malformed JSON is repaired once by the cheap model", async () => {
    const good = { summary: "one", steps: [step("s1", "a.txt", { difficulty: "low" })] };
    const fake = new FakeLLM({ plan: () => "Here is the plan: {summary: oops", repair: () => json(good) });
    const plan = await makePipeline(tempDir(), fake).plan(TaskSpec.parse(spec()));
    assert.equal(plan.steps[0]!.id, "s1");
    assert.deepEqual(fake.trace(), ["plan@strong:high", "repair@cheap:off"]); // repair: helper call, thinking off
  });

  test("need_files: one extra round, then the files are part of the planner context", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "extra.ts"), "export const SECRET_SAUCE = 42;");
    const fake = new FakeLLM({
      plan: (_c, n) => (n === 0 ? json({ need_files: ["extra.ts", "../../etc/passwd"] }) : json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low" })] })),
    });
    await makePipeline(cwd, fake).plan(TaskSpec.parse(spec()));
    const second = fake.calls[1]!.req.prompt;
    assert.match(second, /SECRET_SAUCE = 42/);
    assert.match(second, /\.\.\/\.\.\/etc\/passwd\n\((refused|not found)/);
  });

  test("tool-less calls carry the no-tools note; edit calls don't", async () => {
    const cwd = tempDir();
    const fake = new FakeLLM({
      polish: () => json(spec()),
      plan: () => json({ summary: "one", steps: [step("s1", "a.txt", { difficulty: "low" })] }),
      execute: doStep,
    });
    const p = makePipeline(cwd, fake);
    const s = await p.polish("x", false);
    await p.execute(s, await p.plan(s));
    const [polish, plan, exec] = fake.calls;
    assert.match(polish!.req.systemAppend!, /You have NO tools/);
    assert.match(plan!.req.systemAppend!, /You have NO tools[\s\S]*You are the PLANNER/); // note + planner role
    assert.doesNotMatch(exec!.req.systemAppend!, /NO tools/);
  });

  test("a tool call emitted as text (DeepSeek DSML) is retried on the same model, not 'repaired'", async () => {
    const dsml = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="bash">\n<｜｜DSML｜｜ parameter name="command" string="true">cat src/cart.js</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
    const fake = new FakeLLM({ polish: (_c, n) => (n === 0 ? dsml : json(spec())) });
    const s = await makePipeline(tempDir(), fake).polish("x", false);
    assert.equal(s.goal, "Create the files");
    assert.deepEqual(fake.trace(), ["polish@cheap:off", "polish@cheap:off"]); // no repair call
    assert.match(fake.calls[1]!.req.prompt, /previous reply tried to call a tool/);
  });

  test("a model that keeps calling tools fails clearly instead of producing a fabricated spec", async () => {
    const fake = new FakeLLM({ polish: () => '<tool_call>{"name":"read","arguments":{"path":"x"}}</tool_call>' });
    await assert.rejects(makePipeline(tempDir(), fake).polish("x", false), /keeps trying to call tools/);
    assert.deepEqual(fake.kinds(), ["polish", "polish"]);
  });

  test("task cost budget aborts the run", async () => {
    const fake = new FakeLLM({ polish: () => json(spec()) }, { costUsd: 2 });
    const p = makePipeline(tempDir(), fake, testConfig({ budgets: { task_max_cost_usd: 1 } }));
    await assert.rejects(p.polish("x", false), BudgetExceeded);
  });
});

describe("pipeline: git", () => {
  const repo = () => {
    const cwd = tempDir();
    const g = (...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" }).toString().trim();
    g("init", "-q", "-b", "main");
    writeFileSync(join(cwd, "README.md"), "hi\n");
    g("add", "-A");
    g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    return { cwd, g };
  };
  const plan1 = () => json({ summary: "one", steps: [step("s1", "a.txt", { difficulty: "low" })] });

  test("branch + checkpoint commit; re-exec gets a unique branch and remembers the old one", async () => {
    const { cwd, g } = repo();
    const fake = new FakeLLM({ plan: plan1, execute: doStep, review: () => json({ verdict: "approve", summary: "ok" }) });
    const p = makePipeline(cwd, fake);
    const s = TaskSpec.parse(spec());
    const plan = await p.plan(s);
    assert.equal(await p.execute(s, plan), true);
    const first = p.meta.branch!;
    assert.match(first, /^silica\/create-the-files-test$/);
    assert.match(g("log", "--oneline", "-1"), /silica\(s1\): create a\.txt/);
    assert.equal(p.meta.baseBranch, "main");

    // `silica exec` again on the same run, from main
    g("checkout", "-q", "main");
    assert.equal(await p.execute(s, plan), true);
    assert.equal(p.meta.branch, first + "-2");
    assert.deepEqual(p.meta.previousBranches, [first]);
  });

  test("re-exec while standing on the previous attempt's branch keeps the original base; undo returns to main", async () => {
    const { cwd, g } = repo();
    const mainSha = g("rev-parse", "main");
    const fake = new FakeLLM({ plan: plan1, execute: doStep, review: () => json({ verdict: "approve" }) });
    const p = makePipeline(cwd, fake);
    const s = TaskSpec.parse(spec());
    const plan = await p.plan(s);
    assert.equal(await p.execute(s, plan), true);
    const first = p.meta.branch!;

    // still on `first` → exec again
    assert.equal(git.currentBranch(cwd), first);
    assert.equal(await p.execute(s, plan), true);
    assert.equal(p.meta.branch, `${first}-2`);
    assert.deepEqual(p.meta.previousBranches, [first]);
    assert.equal(p.meta.baseBranch, "main"); // NOT `first`
    assert.equal(p.meta.base, mainSha);

    // a third exec from the second branch still remembers main, and doesn't duplicate history
    assert.equal(await p.execute(s, plan), true);
    assert.deepEqual(p.meta.previousBranches, [first, `${first}-2`]);
    assert.equal(p.meta.baseBranch, "main");

    const all = [...p.meta.previousBranches!, p.meta.branch!];
    const target = git.undoTarget(cwd, all, p.meta.baseBranch, p.meta.base);
    assert.equal(target, "main");
    const results = git.undoAll(cwd, all, target!);
    assert.deepEqual(results.map((r) => r.deleted), [true, true, true]);
    assert.equal(results.at(-1)!.branch, `${first}-3`); // the branch we stood on goes last
    assert.equal(git.currentBranch(cwd), "main");
    for (const b of all) assert.equal(git.branchExists(cwd, b), false);
  });

  test("undoTarget never picks a run branch (legacy run.json with baseBranch = a run branch)", () => {
    const { cwd, g } = repo();
    g("branch", "silica/a");
    const sha = g("rev-parse", "HEAD");
    assert.equal(git.undoTarget(cwd, ["silica/a"], "silica/a", sha), sha);
    assert.equal(git.undoTarget(cwd, ["silica/a"], "deleted-branch", sha), sha);
    assert.equal(git.undoTarget(cwd, ["silica/a"], "main", sha), "main");
    assert.throws(() => git.undoAll(cwd, ["silica/a"], "silica/a"), /refusing/);
  });

  test("detached HEAD: base is the commit sha, and undo returns to it", async () => {
    const { cwd, g } = repo();
    const sha = g("rev-parse", "HEAD");
    g("checkout", "-q", "--detach");
    const fake = new FakeLLM({ plan: plan1, execute: doStep, review: () => json({ verdict: "approve" }) });
    const p = makePipeline(cwd, fake);
    const s = TaskSpec.parse(spec());
    assert.equal(await p.execute(s, await p.plan(s)), true);
    assert.equal(p.meta.baseBranch, undefined);
    assert.equal(p.meta.base, sha);

    const r = git.undoBranch(cwd, p.meta.branch!, p.meta.base!);
    assert.deepEqual(r, { deleted: true, movedTo: sha });
    assert.equal(git.currentBranch(cwd), undefined);
    assert.equal(g("rev-parse", "HEAD"), sha);
    assert.equal(git.branchExists(cwd, p.meta.branch!), false);
  });

  test("undo never touches the user's checkout when they are on another branch", async () => {
    const { cwd, g } = repo();
    g("branch", "silica/old");
    writeFileSync(join(cwd, "README.md"), "user's uncommitted work\n");
    const r = git.undoBranch(cwd, "silica/old", "main");
    assert.deepEqual(r, { deleted: true });
    assert.equal(git.currentBranch(cwd), "main");
    assert.match(g("diff"), /user's uncommitted work/); // still there
  });

  test("dirty tree is refused before anything runs", async () => {
    const { cwd } = repo();
    writeFileSync(join(cwd, "README.md"), "dirty\n");
    const fake = new FakeLLM({ plan: plan1 });
    const p = makePipeline(cwd, fake);
    const s = TaskSpec.parse(spec());
    await assert.rejects(p.execute(s, await p.plan(s)), /uncommitted changes/);
    assert.deepEqual(fake.kinds(), ["plan"]);
  });

  test("final review requesting changes runs the fix steps", async () => {
    const { cwd } = repo();
    const fake = new FakeLLM({
      plan: plan1,
      execute: doStep,
      review: () => json({ verdict: "changes", summary: "missing b", fixes: [step("f1", "b.txt")] }),
    });
    const p = makePipeline(cwd, fake);
    const s = TaskSpec.parse(spec());
    assert.equal(await p.execute(s, await p.plan(s)), true);
    assert.ok(existsSync(join(cwd, "b.txt")));
    assert.deepEqual(fake.kinds(), ["plan", "execute", "review", "execute"]);
    assert.match(fake.calls[2]!.req.prompt, /\+x/); // reviewer saw the diff
  });
});

describe("pipeline: token efficiency", () => {
  const TERRA: Thinking[] = ["minimal", "xhigh", "max"]; // real catalog entry: no low/medium/high
  const strongCfg = (over: Record<string, unknown> = {}) =>
    testConfig({ planner: "pi:test/strong:xhigh", verify: ["test -f a.txt"], ...over });
  const thinkingOf = (fake: FakeLLM, kind: string) => fake.calls.filter((c) => c.kind === kind).map((c) => c.req.spec.thinking);

  test("standard task: same planner model, lighter reasoning for plan/answers/review", async () => {
    const { cwd } = gitRepo();
    const fake = new FakeLLM({
      plan: () => json({ summary: "two", steps: [step("s1", "a.txt"), step("s2", "b.txt")] }),
      check: () => json({ questions: [{ step: "s1", question: "?" }] }),
      answer: () => json({ answers: [{ id: "q1", answer: "!" }] }),
      execute: doStep, // clean first-try passes
      review: () => json({ verdict: "approve" }),
    });
    const p = makePipeline(cwd, fake, strongCfg(), TERRA);
    const s = TaskSpec.parse(spec());
    assert.equal(await p.execute(s, await p.plan(s)), true);
    assert.deepEqual(thinkingOf(fake, "plan"), ["minimal"]);   // medium wanted → nearest accepted at/below
    assert.deepEqual(thinkingOf(fake, "answer"), ["minimal"]);
    assert.deepEqual(thinkingOf(fake, "review"), ["minimal"]); // review still runs, lightly
    assert.ok(fake.calls.filter((c) => c.kind === "plan").every((c) => c.model.includes("strong")), "planner model unchanged");
  });

  test("hard task and failure recovery keep the full configured thinking", async () => {
    const { cwd } = gitRepo();
    const fake = new FakeLLM({
      plan: () => json({ summary: "one", steps: [step("s1", "a.txt", { difficulty: "low" })] }),
      amend: () => json(step("s1", "a.txt")),
      execute: (c) => (c.model.includes("strong") ? doStep(c) : noop()),
      review: () => json({ verdict: "approve" }),
    });
    const p = makePipeline(cwd, fake, strongCfg(), TERRA);
    const s = TaskSpec.parse(spec({ route: "hard" }));
    assert.equal(await p.execute(s, await p.plan(s)), true);
    assert.deepEqual(thinkingOf(fake, "plan"), ["xhigh"]);
    assert.deepEqual(thinkingOf(fake, "amend"), ["xhigh"]);
    assert.deepEqual(thinkingOf(fake, "review"), ["xhigh"]);
    assert.equal(fake.calls.filter((c) => c.kind === "execute").at(-1)!.req.spec.thinking, "xhigh"); // planner rung
  });

  test("adaptive_thinking: false keeps the configured level everywhere", async () => {
    const fake = new FakeLLM({ plan: () => json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low" })] }) });
    await makePipeline(tempDir(), fake, strongCfg({ policy: { approve_plan: false, adaptive_thinking: false } }), TERRA).plan(TaskSpec.parse(spec()));
    assert.deepEqual(thinkingOf(fake, "plan"), ["xhigh"]);
  });

  test("unknown model capabilities: thinking is left alone rather than guessed", async () => {
    const fake = new FakeLLM({ plan: () => json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low" })] }) });
    await makePipeline(tempDir(), fake, strongCfg(), undefined).plan(TaskSpec.parse(spec()));
    assert.deepEqual(thinkingOf(fake, "plan"), ["xhigh"]);
  });

  test("a step that needed escalation gets a full-thinking review", async () => {
    const { cwd } = gitRepo();
    const fake = new FakeLLM({
      plan: () => json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low" })] }),
      execute: (c, n) => (n === 0 ? noop() : doStep(c)),
      review: () => json({ verdict: "approve" }),
    });
    const p = makePipeline(cwd, fake, strongCfg(), TERRA);
    const s = TaskSpec.parse(spec());
    assert.equal(await p.execute(s, await p.plan(s)), true);
    assert.deepEqual(thinkingOf(fake, "review"), ["xhigh"]);
  });

  test("final_review auto reviews standard tasks even when the executor's own tests pass", async () => {
    const { cwd } = gitRepo();
    const fake = new FakeLLM({
      plan: () => json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low" })] }),
      execute: doStep, review: () => json({ verdict: "approve" }),
    });
    const p = makePipeline(cwd, fake, strongCfg(), TERRA);
    const s = TaskSpec.parse(spec());
    assert.equal(await p.execute(s, await p.plan(s)), true);
    assert.deepEqual(fake.kinds(), ["plan", "execute", "review"]);
  });

  // Regression (real Codex run): a minimal-thinking plan paraphrased the spec, the executor never
  // saw "ORD-0001" or "Cart is empty", its own tests passed, and 4/6 hidden tests failed.
  test("the executor gets the spec's exact requirements even when the plan paraphrases them", async () => {
    const fake = new FakeLLM({
      plan: () => json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low", instructions: "create a.txt (orders with ids)" })] }),
      execute: doStep,
    });
    const p = makePipeline(tempDir(), fake);
    const s = TaskSpec.parse(spec({
      requirements: ["Order ids are ORD-0001, ORD-0002, …", 'Empty cart throws Error("Cart is empty")'],
      acceptance: ["npm test passes"], non_goals: ["no persistence"],
    }));
    await p.execute(s, await p.plan(s));
    const prompt = fake.calls.find((c) => c.kind === "execute")!.req.prompt;
    assert.match(prompt, /TASK REQUIREMENTS \(authoritative\)[\s\S]*ORD-0001, ORD-0002[\s\S]*Cart is empty/);
    assert.match(prompt, /Out of scope:\n- no persistence/);
  });

  test("final_review always still reviews a clean run", async () => {
    const { cwd } = gitRepo();
    const fake = new FakeLLM({
      plan: () => json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low" })] }),
      execute: doStep, review: () => json({ verdict: "approve" }),
    });
    const p = makePipeline(cwd, fake, strongCfg({ policy: { approve_plan: false, final_review: "always" } }), TERRA);
    const s = TaskSpec.parse(spec());
    await p.execute(s, await p.plan(s));
    assert.deepEqual(fake.kinds(), ["plan", "execute", "review"]);
  });

  test("the step prompt carries the current contents of the files it modifies or reads", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "lib.js"), "export const MARKER_OLD = 1;\n");
    writeFileSync(join(cwd, ".env"), "SECRET=1");
    const fake = new FakeLLM({
      plan: () => json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low", files: { modify: ["lib.js"], read: [".env"] } })] }),
      execute: doStep,
    });
    const p = makePipeline(cwd, fake);
    const s = TaskSpec.parse(spec());
    await p.execute(s, await p.plan(s));
    const prompt = fake.calls.find((c) => c.kind === "execute")!.req.prompt;
    assert.match(prompt, /CURRENT CONTENTS[\s\S]*### lib\.js[\s\S]*MARKER_OLD/);
    assert.doesNotMatch(prompt, /SECRET=1/); // containment/sensitivity rules still apply
  });
});

function gitRepo() {
  const cwd = tempDir();
  const g = (...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" }).toString().trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(cwd, "README.md"), "hi\n");
  g("add", "-A");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return { cwd, g };
}

describe("pipeline: the user's words survive every hop", () => {
  // Regression (real Codex run): polish paraphrased `{ id, lines, total, status }` as "cart subtotal";
  // planner, executor and reviewer all worked from the paraphrase and the order got `subtotal`.
  const REQUEST = "checkout(cart) returns an order `{ id, lines, total, status }` where total is cart.subtotal()";

  test("original request is stored verbatim and reaches planner, executor and reviewer", async () => {
    const { cwd } = gitRepo();
    const fake = new FakeLLM({
      polish: () => json(spec({ requirements: ["return the order with the cart subtotal"] })), // the paraphrase
      plan: () => json({ summary: "s", steps: [step("s1", "a.txt", { difficulty: "low" })] }),
      execute: doStep,
      review: () => json({ verdict: "approve" }),
    });
    const p = makePipeline(cwd, fake);
    const s = await p.polish(REQUEST, false);
    assert.equal(s.original_request, REQUEST);
    await p.execute(s, await p.plan(s));
    for (const kind of ["plan", "execute", "review"]) {
      const prompt = fake.calls.find((c) => c.kind === kind)!.req.prompt;
      assert.ok(prompt.includes("`{ id, lines, total, status }`"), `${kind} prompt lacks the verbatim request`);
    }
    // the verbatim request appears once in the planner prompt (not duplicated inside the spec JSON)
    const planPrompt = fake.calls.find((c) => c.kind === "plan")!.req.prompt;
    assert.equal(planPrompt.split("{ id, lines, total, status }").length - 1, 1);
  });

  test("runs saved before original_request existed fall back to run.json's request", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "spec.json"), JSON.stringify({ goal: "g" }));
    writeFileSync(join(dir, "plan.json"), JSON.stringify({ summary: "s", steps: [{ id: "s1", title: "t", instructions: "i" }] }));
    writeFileSync(join(dir, "run.json"), JSON.stringify({ id: "x", request: REQUEST, status: "planned", createdAt: "", planner: "", executor: "" }));
    assert.equal(Pipeline.loadSaved(dir).spec.original_request, REQUEST);
  });
});
