import type { z } from "zod";
import { adapters, runAdapter } from "./adapters/index.js";
import { withNoToolsNote } from "./adapters/runner.js";
import { capThinking, formatSpec, reviewerOf, type Config } from "./config.js";
import { buildContextPack, compactFileList, detectFastVerify, detectVerify, isGitRepo, listFiles, readFilesBlock } from "./context.js";
import * as git from "./git.js";
import { parseWith } from "./json.js";
import { formatReport, Ledger } from "./ledger.js";
import { render } from "./prompts.js";
import { compactJson, fence, renderPlan, renderSpec, renderStep } from "./render.js";
import { readJson, slugify, writeJson, type RunMeta } from "./runs.js";
import {
  CheckAnswers, CheckReply, Plan, PlannerReply, ReviewReply, Step, TaskSpec,
} from "./schemas.js";
import type { ModelSpec, Phase, Role, RunRequest, RunResult } from "./types.js";
import { color, confirm, interactive, log, ask } from "./ui.js";
import { formatFailures, isDangerous, runVerify } from "./verify.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { completionProblem, validatePlan } from "./checks.js";

export class BudgetExceeded extends Error {}
export class HarnessError extends Error {}
/** Quota/auth/model errors: retrying or escalating to the same model is pointless. */
export class FatalHarnessError extends Error {}

const POLISH_FILE_LIST_CHARS = 6000;

type CallReq = Omit<RunRequest, "spec" | "cwd" | "timeoutMs"> & { timeoutMs?: number };

export class Pipeline {
  readonly ledger: Ledger;
  private sharedCtx?: string;
  private defaultVerify: string[];
  private gitOn: boolean;
  /** Fast check for steps whose plan gave no verify commands (see baselineStepVerify). */
  private stepVerify: string[] = [];
  private checked = new WeakSet<Plan>();

  constructor(
    readonly cwd: string,
    readonly cfg: Config,
    readonly runDir: string,
    readonly meta: RunMeta,
  ) {
    this.ledger = new Ledger(join(runDir, "ledger.jsonl"), cfg.prices);
    this.defaultVerify = cfg.verify.length ? cfg.verify : detectVerify(cwd);
    this.gitOn = isGitRepo(cwd);
  }

  // ───────────────────────────── model calls ─────────────────────────────

  private async call(role: Role, phase: Phase, spec: ModelSpec, req: CallReq, step?: string): Promise<RunResult> {
    const adapter = adapters[spec.harness];
    const label = `${role} ${color.dim(formatSpec(spec))}`;
    log.dim(`${phase} → ${label}`);
    let stderr = "";
    const res = await runAdapter(
      adapter,
      {
        ...req,
        prompt: req.tools === "none" ? withNoToolsNote(req.prompt) : req.prompt,
        // Tool-less calls never need skills, prompt templates, MCP or context files: don't pay to send them.
        lean: req.lean ?? req.tools === "none",
        spec,
        cwd: this.cwd,
        timeoutMs: req.timeoutMs ?? this.cfg.budgets.planner_timeout_min * 60_000,
      },
      (e) => {
        if (e.type === "tool") log.dim(`  · ${e.name} ${e.summary}`);
        if (e.type === "stderr") stderr = e.text;
      },
    );
    const rec = this.ledger.add({
      phase, role, step, spec, usage: res.usage, durationMs: res.durationMs, toolCalls: res.toolCalls,
      ok: res.exitCode === 0 && !res.killedReason,
    });
    log.dim(
      `  ${Math.round(res.durationMs / 1000)}s · in ${res.usage.input + res.usage.cacheRead} (cached ${res.usage.cacheRead}) · out ${res.usage.output}` +
        (rec.costUsd ? ` · $${rec.costUsd.toFixed(4)}` : "") +
        (res.killedReason ? color.yellow(` · stopped: ${res.killedReason}`) : ""),
    );
    const total = this.ledger.totalCost();
    if (total > this.cfg.budgets.task_max_cost_usd) {
      throw new BudgetExceeded(`Task cost $${total.toFixed(3)} exceeded budget $${this.cfg.budgets.task_max_cost_usd}`);
    }
    if (res.fatalError) {
      throw new FatalHarnessError(`${formatSpec(spec)}: ${res.fatalError}`);
    }
    if (!res.finalText && !res.killedReason) {
      const why = res.error ?? (stderr.trim().slice(-800) || `exit code ${res.exitCode}, no output`);
      throw new HarnessError(`${formatSpec(spec)} returned no answer: ${why}`);
    }
    return res;
  }

  /**
   * Call and parse JSON. A reply with no JSON at all is asked for again (nothing to repair); malformed
   * or schema-invalid JSON is repaired once by the cheap executor.
   */
  private async callJson<T extends z.ZodTypeAny>(
    schema: T, role: Role, phase: Phase, spec: ModelSpec, req: CallReq, shape: string,
  ): Promise<z.infer<T>> {
    let res = await this.call(role, phase, spec, req); // throws on empty answers
    try {
      return parseWith(schema, res.finalText);
    } catch (first) {
      if (!/No valid JSON found/.test((first as Error).message)) {
        return this.repairJson(schema, phase, first as Error, res.finalText, shape);
      }
      // No JSON at all (e.g. the model tried to call a tool): there is nothing to repair, so ask again.
      log.warn(`no JSON in the ${role} reply, asking again`);
      res = await this.call(role, phase, spec, req);
    }
    try {
      return parseWith(schema, res.finalText);
    } catch (e) {
      return this.repairJson(schema, phase, e as Error, res.finalText, shape);
    }
  }

  /** Let the cheap executor fix malformed JSON (syntax or schema), once. */
  private async repairJson<T extends z.ZodTypeAny>(
    schema: T, phase: Phase, err: Error, text: string, shape: string,
  ): Promise<z.infer<T>> {
    log.warn(`invalid JSON, repairing with executor: ${err.message.slice(0, 160)}`);
    const fixed = await this.call("executor", phase, this.helperSpec(), {
      prompt: render("repair-json", { error: err.message, shape, text }),
      tools: "none",
      lean: true,
    });
    return parseWith(schema, fixed.finalText);
  }

  /** Executor model for small structured calls (polish, check, JSON repair), with thinking capped. */
  private helperSpec(): ModelSpec {
    return capThinking(this.cfg.executor, this.cfg.policy.helper_thinking);
  }

  private plannerRole(): string {
    return render("planner-role", { executor: formatSpec(this.cfg.executor) });
  }

  /** Stable prefix for every planner call → provider prompt caching can hit across calls. */
  private shared(spec: TaskSpec): string {
    if (!this.sharedCtx) {
      const pack = buildContextPack(this.cwd, [...spec.keywords, spec.goal], this.cfg.budgets.context_pack_tokens);
      log.dim(`context pack: ~${pack.tokens} tokens, ${pack.files.length} files in full`);
      this.sharedCtx = render("shared-context", {
        context: pack.text,
        spec: renderSpec(spec),
        verify: this.defaultVerify.join("\n") || "(none detected)",
      });
    }
    return this.sharedCtx;
  }

  // ───────────────────────────── phases ─────────────────────────────

  async polish(request: string, allowQuestions: boolean): Promise<TaskSpec> {
    log.phase("Polishing request");
    // Grouped by directory: covers far more of the repo than one path per line, in fewer tokens.
    const files = compactFileList(listFiles(this.cwd), POLISH_FILE_LIST_CHARS) || "(empty project)";
    const spec = await this.callJson(TaskSpec, "executor", "polish", this.helperSpec(), {
      prompt: render("polish", { files, request }),
      tools: "none",
      lean: true,
    }, "A TaskSpec object as described.");

    if (spec.open_questions.length) {
      if (allowQuestions && interactive()) {
        for (const q of spec.open_questions) {
          const a = await ask(q);
          spec.clarifications.push({ q, a: a || "(no answer; use your best judgment)" });
        }
      } else {
        spec.assumptions.push(...spec.open_questions.map((q) => `UNANSWERED: ${q} (use best judgment)`));
      }
      spec.open_questions = [];
    }
    log.info(color.bold(spec.goal));
    for (const r of spec.requirements) log.info(`  • ${r}`);
    for (const a of spec.assumptions) log.info(color.yellow(`  ~ assume: ${a}`));
    log.info(`route: ${color.bold(spec.route)} ${color.dim(spec.route_reason)}`);
    writeJson(this.runDir, "spec.json", spec);
    return spec;
  }

  async plan(spec: TaskSpec): Promise<Plan> {
    let plan: Plan;
    if (spec.route === "trivial") {
      log.phase("Trivial task: skipping planner");
      plan = trivialPlan(spec, this.defaultVerify);
    } else {
      log.phase(`Planning (${spec.route})`);
      const hard_note = spec.route === "hard"
        ? "This task is HARD. Give code-level guidance (signatures, key logic) for every risky step and mark genuinely hard steps difficulty \"high\"."
        : "";
      const shape = "A plan object {summary, steps[], final_verify[], risks[]} or {need_files: string[]}.";
      let reply = await this.callJson(PlannerReply, "planner", "plan", this.cfg.planner, {
        systemAppend: this.plannerRole(),
        prompt: render("plan", { shared: this.shared(spec), hard_note }),
        tools: "none",
      }, shape);
      if ("need_files" in reply) {
        log.dim(`planner asked for: ${reply.need_files.join(", ")}`);
        this.sharedCtx =
          this.shared(spec) + "\n\n# ADDITIONAL FILES (requested by planner)\n" +
          readFilesBlock(this.cwd, reply.need_files, Math.floor(this.cfg.budgets.context_pack_tokens / 2));
        reply = await this.callJson(PlannerReply, "planner", "plan", this.cfg.planner, {
          systemAppend: this.plannerRole(),
          prompt: render("plan", { shared: this.sharedCtx, hard_note }) + "\n\n(You already received the extra files; reply with the plan now.)",
          tools: "none",
        }, shape);
        if ("need_files" in reply) throw new Error("Planner asked for files twice; aborting.");
      }
      plan = normalizePlan(reply);
      this.checkPlan(plan);
      // A short plan of easy steps rarely leaves real questions, and the answer round costs a planner call
      // that re-reads the whole context pack.
      const simple = plan.steps.length <= 2 && plan.steps.every((s) => s.difficulty === "low");
      if (this.cfg.policy.executability_check && !simple) plan = await this.executabilityCheck(spec, plan);
    }
    writeJson(this.runDir, "plan.json", plan);
    return plan;
  }

  /** Repair what can be repaired deterministically in a plan (paths, impossible verify commands); log the rest. */
  private checkPlan(plan: Plan): void {
    this.checked.add(plan);
    for (const w of validatePlan(plan, this.cwd, listFiles(this.cwd))) log.warn(`plan check: ${w}`);
  }

  /**
   * The fast check used after steps without verify commands, kept only if it passes on the untouched
   * code: otherwise every step would "fail" on errors Silica didn't cause.
   */
  private async baselineStepVerify(): Promise<string[]> {
    const cmds = (this.cfg.step_verify ?? detectFastVerify(this.cwd)).filter((c) => !isDangerous(c));
    if (!cmds.length) return [];
    const v = await runVerify(cmds, this.cwd);
    if (v.ok) {
      log.dim(`fast check after steps without verify commands: ${cmds.join(" && ")}`);
      return cmds;
    }
    log.warn(`fast check already fails before any change, so it is not used: ${v.failures.map((f) => f.cmd).join(", ")}`);
    return [];
  }

  private async executabilityCheck(spec: TaskSpec, plan: Plan): Promise<Plan> {
    log.phase("Executability check (executor reviews the plan)");
    const check = await this.callJson(CheckReply, "executor", "check", this.helperSpec(), {
      prompt: render("check", { spec: renderSpec(spec), plan: renderPlan(plan) }),
      tools: "none",
      lean: true,
    }, '{"questions": [{"step": string, "question": string}]}');
    const questions = check.questions.filter((q) => q.question.trim()).slice(0, MAX_CHECK_QUESTIONS);
    if (!questions.length) {
      log.ok("no questions; plan is clear to the executor");
      return plan;
    }
    for (const q of questions) log.info(`${q.step}: ${q.question}`);
    // Answering questions about a plan it just wrote needs little reasoning: cap thinking (billed as output).
    const answerer = capThinking(this.cfg.planner, this.cfg.policy.answer_thinking);
    const ans = await this.callJson(CheckAnswers, "planner", "check", answerer, {
      systemAppend: this.plannerRole(),
      prompt: render("answer", {
        shared: this.shared(spec),
        plan: renderPlan(plan),
        questions: questions.map((q, i) => `${i + 1}. [${q.step}] ${q.question}`).join("\n"),
      }),
      tools: "none",
    }, '{"answers": [{"step": string, "answer": string}]}');
    attachAnswers(plan, questions, ans.answers);
    log.ok(`planner answered ${ans.answers.length} question(s); answers attached to steps`);
    return plan;
  }

  async approve(plan: Plan, printOnly = false): Promise<boolean> {
    log.phase("Plan");
    log.info(plan.summary);
    for (const s of plan.steps) {
      const files = [...s.files.create.map((f) => "+" + f), ...s.files.modify.map((f) => "~" + f)].join(" ");
      log.info(`${color.bold(s.id)} ${s.title} ${color.dim(`[${s.difficulty}] ${files}`)}`);
      for (const v of s.verify) log.dim(`    verify: ${isDangerous(v) ? color.red(v + " (will be refused)") : v}`);
    }
    if (plan.final_verify.length) log.dim(`final verify: ${plan.final_verify.join(" && ")}`);
    for (const r of plan.risks) log.dim(`risk: ${r}`);
    log.dim(`plan file: ${join(this.runDir, "plan.json")} (edit it and use \`silica exec ${this.meta.id}\` to run a modified plan)`);
    if (printOnly || !this.cfg.policy.approve_plan) return true;
    if (!interactive()) throw new Error("Plan approval needed but no terminal is attached. Re-run with --yes to skip approval.");
    return confirm("Execute this plan?", true);
  }

  async execute(spec: TaskSpec, plan: Plan): Promise<boolean> {
    // Git safety: branch + checkpoints.
    if (this.gitOn) {
      if (this.cfg.policy.require_clean_tree && !git.isClean(this.cwd)) {
        throw new Error("Working tree has uncommitted changes. Commit or stash them first (or set policy.require_clean_tree: false).");
      }
      this.meta.base = git.headSha(this.cwd);
      this.meta.baseBranch = git.currentBranch(this.cwd);
      if (this.cfg.policy.git_branch && this.meta.base) {
        const branch = `silica/${slugify(spec.goal, 30)}-${this.meta.id.slice(-4)}`;
        git.createBranch(this.cwd, branch);
        this.meta.branch = branch;
        log.dim(`working on branch ${branch}`);
      }
    } else {
      log.warn("not a git repository: no checkpoints, no `silica undo`, and no diff for the final review");
    }
    this.saveMeta("executing");
    if (!this.checked.has(plan)) this.checkPlan(plan); // a saved plan may have been hand-edited
    this.stepVerify = await this.baselineStepVerify();

    const done: string[] = [];
    for (const step of plan.steps) {
      if (!(await this.runStep(step, spec, done))) return false;
    }

    // Final verification across the whole change.
    const finalCmds = [...new Set([...plan.final_verify, ...this.defaultVerify])];
    if (!(await this.finalVerify(finalCmds, spec, done))) return false;

    // Strong-model review of the diff.
    const reviewOn = this.cfg.policy.final_review === "always" ||
      (this.cfg.policy.final_review === "auto" && spec.route !== "trivial");
    if (reviewOn && this.gitOn) {
      const fixes = await this.review(spec, finalCmds);
      if (fixes.length) {
        for (const f of fixes) if (!(await this.runStep(f, spec, done))) return false;
        if (!(await this.finalVerify(finalCmds, spec, done, false))) return false;
      }
    }
    return true;
  }

  private async finalVerify(cmds: string[], spec: TaskSpec, done: string[], allowFix = true): Promise<boolean> {
    if (!cmds.length) return true;
    log.phase("Final verification");
    const v = await runVerify(cmds, this.cwd);
    if (v.ok) {
      log.ok(cmds.join(" && "));
      return true;
    }
    log.warn("final verification failed");
    if (!allowFix) {
      log.err(formatFailures(v.failures).slice(0, 2000));
      return false;
    }
    const fix = Step.parse({
      id: "final-fix",
      title: "Make the full verification pass",
      instructions:
        "All plan steps are done, but the full verification fails (output below). Find the root cause and fix the code. " +
        "Change tests only if they contradict the task spec.\n\n" + formatFailures(v.failures),
      verify: cmds,
      acceptance: ["All verify commands exit 0"],
    });
    return this.runStep(fix, spec, done);
  }

  private async review(spec: TaskSpec, cmds: string[]): Promise<Step[]> {
    log.phase("Final review (strong model reviews the diff)");
    const diff = git.diffSince(this.cwd, this.meta.base, 120_000);
    if (!diff.trim()) {
      log.warn("empty diff; nothing to review");
      return [];
    }
    const reviewer = reviewerOf(this.cfg);
    const r = await this.callJson(ReviewReply, "reviewer", "review", reviewer, {
      prompt: render("review", {
        spec: renderSpec(spec),
        verify: cmds.length ? `PASSED: ${cmds.join(" && ")}` : "no verify commands configured",
        diff,
      }),
      tools: "none",
    }, '{"verdict": "approve"|"changes", "summary": string, "fixes": Step[]}');
    if (r.verdict === "approve" || !r.fixes.length) {
      log.ok(`approved: ${r.summary}`);
      return [];
    }
    log.warn(`changes requested: ${r.summary}`);
    const fixes = r.fixes.map((f, i) => ({ ...f, id: f.id || `f${i + 1}` }));
    this.checkPlan({ summary: "", steps: fixes, final_verify: [], risks: [] });
    return fixes;
  }

  /** Execute one step with retries and the escalation ladder. */
  private async runStep(step: Step, spec: TaskSpec, done: string[]): Promise<boolean> {
    const { cfg } = this;
    const base = step.difficulty === "high" && cfg.mid ? cfg.mid : cfg.executor;
    const ladder: Array<{ role: Role; spec: ModelSpec; amend?: boolean }> = [];
    for (let i = 0; i <= cfg.policy.executor_retries; i++) ladder.push({ role: base === cfg.mid ? "mid" : "executor", spec: base });
    if (cfg.mid && base !== cfg.mid) ladder.push({ role: "mid", spec: cfg.mid });
    ladder.push({ role: "executor", spec: base, amend: true });
    ladder.push({ role: "planner", spec: cfg.planner });

    log.phase(`Step ${step.id}: ${step.title}`);
    let failure = "";
    let current = step;
    for (let i = 0; i < ladder.length; i++) {
      const rung = ladder[i]!;
      if (rung.amend) {
        log.info(color.magenta("escalating: planner rewrites the step"));
        try {
          const amended = await this.callJson(Step, "planner", "amend", cfg.planner, {
            systemAppend: this.plannerRole(),
            prompt: render("amend", {
              shared: this.shared(spec),
              step: compactJson(current),
              failure,
              diff: this.gitOn ? git.uncommittedDiff(this.cwd, 30_000) || "(none)" : "(not a git repo)",
            }),
            tools: "none",
          }, "A single Step object.");
          current = { ...amended, id: step.id };
          this.checkPlan({ summary: "", steps: [current], final_verify: [], risks: [] });
        } catch (e) {
          if (e instanceof BudgetExceeded) throw e;
          log.warn(`amend failed: ${(e as Error).message}`);
        }
      } else if (i > 0) {
        log.info(color.magenta(`attempt ${i + 1}: ${rung.role} ${color.dim(formatSpec(rung.spec))}`));
      }

      const retry = failure
        ? "\n# PREVIOUS ATTEMPT FAILED\nThe working tree still contains the previous attempt's changes. Fix forward.\n" + fence(failure)
        : "";
      let res: RunResult;
      try {
        res = await this.call(rung.role, "execute", rung.spec, {
          systemAppend: render("execute-role", {}),
          prompt: render("execute", {
            goal: spec.goal,
            done: done.length ? done.map((d) => "- " + d).join("\n") : "(none)",
            step: renderStep(current, "##", true),
            retry,
          }),
          tools: "edit",
          lean: rung.role !== "planner" && cfg.policy.lean_executor,
          maxToolCalls: cfg.budgets.step_max_tool_calls,
          timeoutMs: cfg.budgets.step_timeout_min * 60_000,
        }, step.id);
      } catch (e) {
        if (e instanceof BudgetExceeded) throw e;
        failure = `harness error: ${(e as Error).message}`;
        log.warn(failure);
        if (e instanceof FatalHarnessError) {
          // Same model will fail again: jump to the next rung that uses a different model.
          while (i + 1 < ladder.length && (ladder[i + 1]!.amend || ladder[i + 1]!.spec === rung.spec)) i++;
          failure = "";
        }
        continue;
      }

      const status = parseStatus(res.finalText);
      if (res.killedReason) {
        failure = `The run was stopped (${res.killedReason}) before finishing. Be more direct: fewer exploratory tool calls.`;
        log.warn(failure);
        continue;
      }
      if (status.kind === "blocked") {
        failure = `Executor reported BLOCKED: ${status.text}`;
        log.warn(failure);
        // Retrying the same model on a blocker is wasteful: skip to the next different rung.
        while (i + 1 < ladder.length && !ladder[i + 1]!.amend && ladder[i + 1]!.spec === rung.spec) i++;
        continue;
      }
      // Never accept a step on the model's word alone: the step's own checks, else the fast check.
      const problem = completionProblem(current, {
        changed: this.gitOn ? git.hasChanges(this.cwd) : undefined,
        exists: (f) => existsSync(join(this.cwd, f)),
      });
      if (problem) {
        failure = `${status.kind === "done" ? "You reported DONE, but the step is not done. " : ""}${problem}`;
        log.warn(problem);
        continue;
      }
      const v = await runVerify(current.verify.length ? current.verify : this.stepVerify, this.cwd);
      if (!v.ok) {
        failure = formatFailures(v.failures);
        log.warn(`verify failed: ${v.failures.map((f) => f.cmd).join(", ")}`);
        if (v.failures.every((f) => f.code === 127 || f.code === -1)) {
          // The verify command itself is missing or refused: another executor attempt can't fix that,
          // so skip straight to the rung where the planner rewrites the step (and its verify commands).
          while (i + 1 < ladder.length && !ladder[i + 1]!.amend) i++;
        }
        continue;
      }
      if (v.ran.length) log.ok(`verified: ${v.ran.join(" && ")}`);
      // Summaries are re-sent to every later step: keep them to one line.
      const summary = (status.text || current.title).split("\n")[0]!.slice(0, 200);
      log.ok(summary);
      done.push(`${step.id} ${current.title}: ${summary}`);
      if (this.gitOn && cfg.policy.checkpoint_commits && this.meta.branch) {
        try {
          git.checkpoint(this.cwd, `silica(${step.id}): ${current.title}`);
        } catch (e) {
          log.warn(`checkpoint failed: ${(e as Error).message}`);
        }
      }
      return true;
    }
    log.err(`step ${step.id} failed after ${ladder.length} attempts`);
    writeJson(this.runDir, `failure-${step.id}.json`, { step: current, failure });
    return false;
  }

  // ───────────────────────────── bookkeeping ─────────────────────────────

  saveMeta(status?: RunMeta["status"], note?: string): void {
    if (status) this.meta.status = status;
    if (note) this.meta.note = note;
    writeJson(this.runDir, "run.json", this.meta);
  }

  report(): string {
    return formatReport(this.ledger.records, this.meta.planner, this.ledger);
  }

  static loadSaved(dir: string): { spec: TaskSpec; plan: Plan; meta: RunMeta } {
    return {
      spec: TaskSpec.parse(readJson(dir, "spec.json")),
      plan: normalizePlan(Plan.parse(readJson(dir, "plan.json"))),
      meta: readJson<RunMeta>(dir, "run.json"),
    };
  }
}

/** Each answered question costs a planner call's output tokens and lands in an executor prompt. */
const MAX_CHECK_QUESTIONS = 5;

/** Attach answers to their steps, pairing the n-th answer for a step with the n-th question asked about it. */
export function attachAnswers(
  plan: Plan,
  questions: Array<{ step: string; question: string }>,
  answers: Array<{ step: string; answer: string }>,
): void {
  const pending = new Map<string, string[]>();
  for (const q of questions) pending.set(q.step, [...(pending.get(q.step) ?? []), q.question]);
  for (const a of answers) {
    const s = plan.steps.find((x) => x.id === a.step) ?? plan.steps[0]!;
    const q = pending.get(a.step)?.shift();
    s.notes.push(q ? `Q: ${q} A: ${a.answer}` : a.answer);
  }
}

export function parseStatus(text: string): { kind: "done" | "blocked" | "unknown"; text: string } {
  const lines = text.trim().split("\n").reverse();
  for (const l of lines) {
    const m = /^\W*(DONE|BLOCKED)\W*:?\s*(.*)$/.exec(l.trim());
    if (m) return { kind: m[1] === "DONE" ? "done" : "blocked", text: m[2]!.trim() };
  }
  return { kind: "unknown", text: lines[0]?.trim().slice(0, 200) ?? "" };
}

export function trivialPlan(spec: TaskSpec, verify: string[]): Plan {
  // Non-goals and acceptance have their own step fields; the rest of the spec is the instruction.
  const instructions = renderSpec({ ...spec, non_goals: [], acceptance: [] }).replace(/^Goal: /, "");
  return Plan.parse({
    summary: spec.goal,
    steps: [{
      id: "s1",
      title: spec.goal.slice(0, 80),
      instructions,
      constraints: spec.non_goals.map((n) => `Do not: ${n}`),
      acceptance: spec.acceptance,
      verify,
    }],
  });
}

/** Unique ids, valid dependencies, dependency order. */
export function normalizePlan(plan: Plan): Plan {
  const seen = new Set<string>();
  plan.steps.forEach((s, i) => {
    if (!s.id || seen.has(s.id)) s.id = `s${i + 1}`;
    seen.add(s.id);
  });
  for (const s of plan.steps) s.depends_on = s.depends_on.filter((d) => seen.has(d) && d !== s.id);
  const ordered: Step[] = [];
  const placed = new Set<string>();
  let guard = plan.steps.length + 1;
  while (ordered.length < plan.steps.length && guard-- > 0) {
    for (const s of plan.steps) {
      if (!placed.has(s.id) && s.depends_on.every((d) => placed.has(d))) {
        ordered.push(s);
        placed.add(s.id);
      }
    }
  }
  for (const s of plan.steps) if (!placed.has(s.id)) ordered.push(s); // cycles: keep original order
  return { ...plan, steps: ordered };
}
