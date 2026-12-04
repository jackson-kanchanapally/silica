import type { z } from "zod";
import { adapters, runAdapter } from "./adapters/index.js";
import type { EventSink } from "./adapters/runner.js";
import { capThinking, formatSpec, reviewerOf, type Config } from "./config.js";
import { buildContextPack, compactFileList, detectFastVerify, detectVerify, isGitRepo, listFiles, readFilesBlock } from "./context.js";
import { focusKeywords } from "./focus.js";
import * as git from "./git.js";
import { parseWith } from "./json.js";
import { formatReport, Ledger } from "./ledger.js";
import { render } from "./prompts.js";
import { compactJson, fence, renderPlan, renderSpec, renderStep } from "./render.js";
import { readJson, slugify, writeJson, type RunMeta } from "./runs.js";
import {
  CheckAnswers, CheckReply, Plan, PlannerReply, ReviewReply, Step, TaskSpec,
} from "./schemas.js";
import { acceptedLevels, lighterThinking } from "./models.js";
import type { ModelSpec, Phase, Role, RunRequest, RunResult, Thinking } from "./types.js";
import { color, confirm, interactive, log, ask } from "./ui.js";
import { formatFailures, isDangerous, runVerify } from "./verify.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { completionProblem, validatePlan } from "./checks.js";

export class BudgetExceeded extends Error {}
export class HarnessError extends Error {}
/** Quota/auth/model errors: retrying or escalating to the same model is pointless. */
export class FatalHarnessError extends Error {}
/** The run finished but produced no answer (reasoning-only turn, dropped stream, transient 5xx). Worth one retry. */
export class EmptyAnswerError extends HarnessError {}

const POLISH_FILE_LIST_CHARS = 6000;

type CallReq = Omit<RunRequest, "spec" | "cwd" | "timeoutMs"> & { timeoutMs?: number };

/** Runs one model call. Injectable so the whole pipeline can be tested without real harnesses. */
export type ModelRunner = (req: RunRequest, onEvent: EventSink) => Promise<RunResult>;

export const defaultRunner: ModelRunner = (req, onEvent) => runAdapter(adapters[req.spec.harness], req, onEvent);

export interface PipelineOptions {
  runner?: ModelRunner;
  /** Thinking levels a model accepts (for adaptive thinking). Default: the harness catalog. */
  levels?: (spec: ModelSpec) => Promise<Thinking[] | undefined>;
}

export class Pipeline {
  readonly ledger: Ledger;
  private sharedCtx?: string;
  private defaultVerify: string[];
  private gitOn: boolean;
  private runner: ModelRunner;
  private levels: (spec: ModelSpec) => Promise<Thinking[] | undefined>;
  /** Set when any step needed more than one attempt or a final fix: the review then gets full thinking. */
  private escalated = false;
  /** Fast check for steps whose plan gave no verify commands (see baselineStepVerify). */
  private stepVerify: string[] = [];
  private checked = new WeakSet<Plan>();

  constructor(
    readonly cwd: string,
    readonly cfg: Config,
    readonly runDir: string,
    readonly meta: RunMeta,
    opts: PipelineOptions = {},
  ) {
    this.runner = opts.runner ?? defaultRunner;
    this.levels = opts.levels ?? acceptedLevels;
    this.ledger = new Ledger(join(runDir, "ledger.jsonl"), cfg.prices);
    this.defaultVerify = cfg.verify.length ? cfg.verify : detectVerify(cwd);
    this.gitOn = isGitRepo(cwd);
  }

  // ───────────────────────────── model calls ─────────────────────────────

  private async call(role: Role, phase: Phase, spec: ModelSpec, req: CallReq, step?: string): Promise<RunResult> {
    const label = `${role} ${color.dim(formatSpec(spec))}`;
    log.dim(`${phase} → ${label}`);
    let stderr = "";
    // Tool-less calls must say so explicitly: models trained for agents otherwise "call" a tool
    // anyway and the call comes back as raw markup text instead of an answer.
    const systemAppend = req.tools === "none"
      ? [NO_TOOLS_NOTE, req.systemAppend].filter(Boolean).join("\n\n")
      : req.systemAppend;
    const res = await this.runner(
      {
        ...req,
        systemAppend,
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
      throw new EmptyAnswerError(`${formatSpec(spec)} returned no answer: ${why}`);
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
    let res: RunResult;
    try {
      res = complete(await this.call(role, phase, spec, req), spec); // throws on empty/killed
    } catch (e) {
      if (!(e instanceof EmptyAnswerError)) throw e; // killed runs and fatal errors are not retried
      log.warn(`${role} gave no answer, retrying once: ${e.message.slice(0, 120)}`);
      res = complete(await this.call(role, phase, spec, req), spec);
    }
    const toolCall = looksLikeToolCall(res.finalText);
    if (toolCall || !res.finalText.includes("{")) {
      // Not malformed JSON but an attempted tool call, or no JSON at all: repair can't recover content
      // that was never written, so ask the same model again with a firm reminder.
      log.warn(`${role} ${toolCall ? "tried to call a tool in a tool-less step" : "replied without any JSON"}; asking again`);
      res = complete(await this.call(role, phase, spec, { ...req, prompt: req.prompt + "\n\n" + (toolCall ? TOOL_RETRY_NOTE : NO_JSON_RETRY_NOTE) }), spec);
    }
    try {
      return parseWith(schema, res.finalText);
    } catch (e) {
      if (looksLikeToolCall(res.finalText)) {
        throw new HarnessError(`${formatSpec(spec)} keeps trying to call tools instead of answering (tools are disabled for ${phase})`);
      }
      return this.repairJson(schema, phase, e as Error, res.finalText, shape);
    }
  }

  /** Let the cheap executor fix malformed JSON (syntax or schema), once. */
  private async repairJson<T extends z.ZodTypeAny>(
    schema: T, phase: Phase, err: Error, text: string, shape: string,
  ): Promise<z.infer<T>> {
    log.warn(`invalid JSON, repairing with executor: ${err.message.slice(0, 160)}`);
    const helper = this.helperSpec();
    const fixed = complete(
      await this.call("executor", phase, helper, {
        prompt: render("repair-json", { error: err.message, shape, text }),
        tools: "none",
        lean: true,
      }),
      helper,
    );
    return parseWith(schema, fixed.finalText);
  }

  /**
   * Executor model for small structured calls (polish, executability check, JSON repair): reasoning is
   * billed as output and these calls rarely gain from it, so thinking is capped (policy.helper_thinking).
   */
  private helperSpec(): ModelSpec {
    if (!this.cfg.policy.adaptive_thinking) return this.cfg.executor;
    return capThinking(this.cfg.executor, this.cfg.policy.helper_thinking);
  }

  /**
   * Same model, lighter reasoning for routine phases. `want` undefined = keep the configured level
   * (hard tasks, failure recovery). Only ever lowers; unknown model capabilities = unchanged.
   */
  private async light(spec: ModelSpec, want: Thinking | undefined): Promise<ModelSpec> {
    if (!want || !this.cfg.policy.adaptive_thinking || !spec.thinking) return spec;
    const t = lighterThinking(await this.levels(spec).catch(() => undefined), spec.thinking, want);
    if (t === spec.thinking) return spec;
    log.dim(`thinking ${spec.thinking} → ${t} for this phase (adaptive_thinking)`);
    return { ...spec, thinking: t };
  }

  private plannerRole(): string {
    return render("planner-role", { executor: formatSpec(this.cfg.executor) });
  }

  /** Stable prefix for every planner call → provider prompt caching can hit across calls. */
  private shared(spec: TaskSpec): string {
    if (!this.sharedCtx) {
      const focusOn = focusKeywords(spec.keywords, [spec.goal, ...spec.requirements, spec.original_request]);
      const pack = buildContextPack(this.cwd, [...spec.keywords, spec.goal], this.cfg.budgets.context_pack_tokens, focusOn);
      log.dim(`context pack: ~${pack.tokens} tokens, ${pack.files.length} files in full${pack.focused.length ? `, ${pack.focused.length} focused` : ""}`);
      this.sharedCtx = render("shared-context", {
        context: pack.text,
        request: originalRequest(spec),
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
    spec.original_request = request;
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
      // Hard tasks get the planner's full configured thinking; standard ones a lighter level.
      const planSpec = await this.light(this.cfg.planner, spec.route === "hard" ? undefined : this.cfg.policy.thinking.plan_standard);
      let reply = await this.callJson(PlannerReply, "planner", "plan", planSpec, {
        systemAppend: this.plannerRole(),
        prompt: render("plan", { shared: this.shared(spec), hard_note }),
        tools: "none",
      }, shape);
      if ("need_files" in reply) {
        log.dim(`planner asked for: ${reply.need_files.join(", ")}`);
        this.sharedCtx =
          this.shared(spec) + "\n\n# ADDITIONAL FILES (requested by planner)\n" +
          readFilesBlock(this.cwd, reply.need_files, Math.floor(this.cfg.budgets.context_pack_tokens / 2));
        reply = await this.callJson(PlannerReply, "planner", "plan", planSpec, {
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
    const numbered = questions.map((q, i) => ({ id: `q${i + 1}`, ...q }));
    for (const q of numbered) log.info(`${q.id} (${q.step}): ${q.question}`);
    // Answering questions about a plan it just wrote needs little reasoning (billed as output): lighter thinking.
    const ans = await this.callJson(CheckAnswers, "planner", "check", await this.light(this.cfg.planner, this.cfg.policy.thinking.answer), {
      systemAppend: this.plannerRole(),
      prompt: render("answer", {
        shared: this.shared(spec),
        plan: renderPlan(plan),
        questions: numbered.map((q) => `${q.id} [${q.step}] ${q.question}`).join("\n"),
      }),
      tools: "none",
    }, '{"answers": [{"id": "q1", "answer": string}]}');
    attachAnswers(plan, numbered, ans.answers);
    log.ok(`planner answered ${ans.answers.length}/${numbered.length} question(s); answers attached to steps`);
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
      const current = git.currentBranch(this.cwd);
      // Re-running `silica exec` on a run that already made a branch: keep the old one (it may
      // hold useful partial work) and start a fresh, uniquely named branch from the current HEAD.
      const prev = this.meta.previousBranches ?? [];
      if (this.meta.branch && git.branchExists(this.cwd, this.meta.branch) && !prev.includes(this.meta.branch)) {
        this.meta.previousBranches = [...prev, this.meta.branch];
      }
      const runBranches = [...(this.meta.previousBranches ?? []), ...(this.meta.branch ? [this.meta.branch] : [])];
      const onOwnBranch = current !== undefined && runBranches.includes(current);
      if (onOwnBranch && this.meta.base) {
        // Building on a previous attempt: keep the ORIGINAL starting point, so the review diff covers
        // everything and `undo` returns to where the user actually started (never to a run branch).
        log.warn(`you are on this run's previous branch ${current}; the new attempt builds on top of it`);
      } else {
        this.meta.base = git.headSha(this.cwd);
        this.meta.baseBranch = current; // undefined on a detached HEAD: `base` (a sha) is used instead
        if (!current) log.dim(`detached HEAD at ${this.meta.base?.slice(0, 8) ?? "(no commits)"}`);
      }
      this.meta.branch = undefined;
      if (this.cfg.policy.git_branch && this.meta.base) {
        const branch = git.uniqueBranchName(this.cwd, `silica/${slugify(spec.goal, 30)}-${this.meta.id.slice(-4)}`);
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

    // Strong-model review of the diff against the SPEC. Passing tests don't replace it: the executor
    // writes those tests itself, so they agree with its own misreadings (measured: a run passed its
    // own tests but failed 4/6 hidden ones on exact messages and id formats). Standard tasks get a
    // light-thinking review (see review()); hard ones the full level.
    const policy = this.cfg.policy.final_review;
    const reviewOn = policy === "always" || (policy === "auto" && spec.route !== "trivial");
    if (reviewOn && this.gitOn) {
      const fixes = await this.review(spec, finalCmds, plan.steps.map((s) => s.id));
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
    this.escalated = true;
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

  private async review(spec: TaskSpec, cmds: string[], planIds: string[]): Promise<Step[]> {
    log.phase("Final review (strong model reviews the diff)");
    const diff = git.diffSince(this.cwd, this.meta.base, 120_000);
    if (!diff.trim()) {
      log.warn("empty diff; nothing to review");
      return [];
    }
    // Full thinking for hard tasks or when something already went wrong; otherwise a light review.
    const deep = spec.route === "hard" || this.escalated;
    const reviewer = await this.light(reviewerOf(this.cfg), deep ? undefined : this.cfg.policy.thinking.review);
    const r = await this.callJson(ReviewReply, "reviewer", "review", reviewer, {
      prompt: render("review", {
        request: originalRequest(spec),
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
    // Review fixes get the same checks against the repo as plan steps (missing paths, bad verify commands).
    const fixes = normalizeFixes(r.fixes, planIds);
    this.checkPlan({ summary: "", steps: fixes, final_verify: [], risks: [] });
    return fixes;
  }

  /**
   * Current contents of the files a step reads or modifies, put straight into its prompt. Each
   * step is a fresh executor session; without this it spends turns (each re-sending the whole
   * conversation) re-discovering and re-reading files the plan already names. Re-read on every
   * attempt so retries see the previous attempt's edits.
   *
   * Files the step only reads are shown as a focused view when large (the parts that match the step,
   * signatures for the rest); files it modifies are always whole, since an edit needs the exact text.
   */
  private inlineFiles(step: Step, spec: TaskSpec): string {
    const budget = this.cfg.policy.inline_files_tokens;
    const paths = [...new Set([...step.files.modify, ...step.files.read])];
    if (budget <= 0 || !paths.length) return "";
    const modified = new Set([...step.files.modify, ...step.files.create]);
    const focus = {
      keywords: focusKeywords(spec.keywords, [step.title, step.instructions, ...step.acceptance], [step.guidance]),
      only: new Set(step.files.read.filter((f) => !modified.has(f))),
      minTokens: READ_FOCUS_MIN_TOKENS,
    };
    return (
      "# CURRENT CONTENTS OF THE STEP'S FILES\n" +
      "Already up to date: don't spend tool calls re-reading them unless your edit tool requires it.\n\n" +
      readFilesBlock(this.cwd, paths, budget, 20, focus)
    );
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
            requirements: specRequirements(spec),
            files: this.inlineFiles(current, spec),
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
        failure = res.killedReason === "stalled"
          ? "The previous attempt got no response from the model provider (stalled) and was stopped. Continue the step."
          : `The run was stopped (${res.killedReason}) before finishing. Be more direct: fewer exploratory tool calls.`;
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
      if (i > 0) this.escalated = true;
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

  /** The project's test/verify commands (configured or auto-detected). */
  get verifyCommands(): string[] {
    return this.defaultVerify;
  }

  report(): string {
    return formatReport(this.ledger.records, this.meta.planner, this.ledger);
  }

  static loadSaved(dir: string): { spec: TaskSpec; plan: Plan; meta: RunMeta } {
    const meta = readJson<RunMeta>(dir, "run.json");
    const spec = TaskSpec.parse(readJson(dir, "spec.json"));
    if (!spec.original_request) spec.original_request = meta.request; // runs saved before the field existed
    return { spec, plan: normalizePlan(Plan.parse(readJson(dir, "plan.json"))), meta };
  }
}

export const NO_TOOLS_NOTE =
  "You have NO tools in this conversation: you cannot read files, list directories or run commands. " +
  "Everything you need is in the message. Answer directly in text, in the requested format.";
const TOOL_RETRY_NOTE =
  "IMPORTANT: your previous reply tried to call a tool. Tools are not available here. " +
  "Do not request files or commands. Reply now with ONLY the requested JSON, using the information above.";
const NO_JSON_RETRY_NOTE =
  "IMPORTANT: your previous reply contained no JSON. Reply now with ONLY the requested JSON in a ```json block.";

/** Tool-call markup emitted as plain text (DeepSeek DSML, XML-style invokes, OpenAI-style JSON calls…). */
export function looksLikeToolCall(text: string): boolean {
  return /DSML|<\s*\/?\s*(tool_call|function_call|invoke|function_calls)\b|<\|tool_call|"tool_calls"\s*:|^\s*<tool_use>/im.test(text);
}

/**
 * A structured answer is only usable if the run finished on its own. Text from a run that was
 * killed (timeout / tool budget) is truncated: "repairing" it would invent the missing part.
 */
function complete(res: RunResult, spec: ModelSpec): RunResult {
  if (res.killedReason === "stalled") {
    // The provider went silent: like an empty answer, worth one retry.
    throw new EmptyAnswerError(`${formatSpec(spec)} stopped responding (no output for the idle timeout)`);
  }
  if (res.killedReason) {
    throw new HarnessError(`${formatSpec(spec)} was stopped (${res.killedReason}) before finishing its answer`);
  }
  if (!res.finalText.trim()) throw new EmptyAnswerError(`${formatSpec(spec)} returned an empty answer`);
  return res;
}

/** The user's own words for prompts; falls back to the goal for specs without one. */
export function originalRequest(spec: TaskSpec): string {
  return spec.original_request.trim() || spec.goal;
}

/**
 * The spec's binding details for the executor. Plans paraphrase (more so at low thinking), and a
 * paraphrase loses exact strings: an id format, an error message. The executor gets them verbatim.
 */
export function specRequirements(spec: TaskSpec): string {
  const list = (title: string, xs: string[]) => (xs.length ? `${title}:\n${xs.map((x) => "- " + x).join("\n")}` : "");
  return [
    spec.original_request && `The user's original request, verbatim (wins over any paraphrase below or in your step):\n<<<\n${spec.original_request.trim()}\n>>>`,
    list("Requirements", spec.requirements),
    list("Acceptance", spec.acceptance),
    list("Out of scope", spec.non_goals),
    list("Assumptions", spec.assumptions),
    list("Clarifications", spec.clarifications.map((c) => `${c.q} → ${c.a}`)),
  ].filter(Boolean).join("\n\n") || "(see the step)";
}

/** Each answered question costs a planner call's output tokens and lands in an executor prompt. */
const MAX_CHECK_QUESTIONS = 5;

/** Read-only step files above this size are shown to the executor as a focused view. */
const READ_FOCUS_MIN_TOKENS = 1500;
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

/**
 * Pair each answer with its question by id (falling back to position when the model drops ids)
 * and attach "Q/A" notes to the question's step.
 */
export function attachAnswers(
  plan: Plan,
  questions: Array<{ id: string; step: string; question: string }>,
  answers: Array<{ id?: string; step?: string; answer: string }>,
): void {
  answers.forEach((a, i) => {
    const q = (a.id && questions.find((x) => x.id === a.id)) || (!a.id ? questions[i] : undefined);
    const stepId = q?.step ?? a.step;
    const s = plan.steps.find((x) => x.id === stepId) ?? plan.steps[0]!;
    s.notes.push(q ? `Q: ${q.question}\nA: ${a.answer}` : a.answer);
  });
}

/** Review fixes get the same id/dependency/order normalization as plans, and never reuse a plan step id. */
export function normalizeFixes(fixes: Step[], planIds: string[]): Step[] {
  const taken = new Set(planIds);
  const renamed = fixes.map((f, i) => {
    const id = !f.id || taken.has(f.id) ? `review-f${i + 1}` : f.id;
    taken.add(id);
    return { ...f, id, depends_on: f.depends_on.filter((d) => d !== id) };
  });
  return normalizePlan({ summary: "review fixes", steps: renamed, final_verify: [], risks: [] }).steps;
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
