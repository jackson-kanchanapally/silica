#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import YAML from "yaml";
import { adapters, detect, runAdapter } from "./adapters/index.js";
import { execTool } from "./adapters/spawn.js";
import { formatSpec, loadConfig, parseModelSpec, type Config, type Overrides } from "./config.js";
import { detectVerify } from "./context.js";
import * as git from "./git.js";
import { formatReport, Ledger } from "./ledger.js";
import * as B from "./bench.js";
import { formatBriefPlan, formatBriefResult } from "./brief.js";
import * as M from "./models.js";
import * as S from "./skill.js";
import type { BenchConfigName } from "./bench.js";
import { BudgetExceeded, Pipeline } from "./pipeline.js";
import { newRunDir, readJson, resolveRun, type RunMeta } from "./runs.js";
import type { HarnessId, ModelSpec } from "./types.js";
import { color, confirm, interactive, log } from "./ui.js";

/** `--brief`: compact, agent-friendly output (see src/brief.ts). */
let briefMode = false;

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;

const HELP = `${color.bold("silica")} ${VERSION}: strong model plans, cheap model executes.

Usage
  silica init   [--planner SPEC] [--executor SPEC] [--mid SPEC] [--force]
                                     no SPEC → strongest available model plans, a cheap one executes
  silica models [--harness pi|opencode]  list the models you can use, ranked by strength
  silica skill install|uninstall [--codex] [--antigravity] [--project]
                                     add /silica (Antigravity) and $silica (Codex) to your agent's chat
  silica doctor [--ping]              check setup (--ping sends a tiny prompt to each model)
  silica run    "<task>"  [options]   polish → plan → execute → verify → review
  silica plan   "<task>"  [options]   stop after the plan (saved under .silica/runs/<id>/)
  silica exec   [run-id]  [options]   execute a saved (possibly hand-edited) plan
  silica report [run-id]              token & cost ledger (default: latest run)
  silica undo   [run-id] [--yes]     delete the run's branches and return to where the run started
  silica bench  [--tasks a,b] [--reps N] [--configs silica,strong,cheap] [--concurrency N] [--check]
                                     compare Silica vs the strong model alone vs the cheap model alone

SPEC = harness:provider/model[:thinking]
  harness  pi | opencode | codex
  thinking off | minimal | low | medium | high | xhigh | max
  Run \`silica models\` to see the models YOUR pi/opencode can use, ranked strongest first.
  \`silica init\` with no flags picks the strongest working model as planner automatically.

Options
  --planner SPEC     override planner     --executor SPEC   override executor
  --mid SPEC         mid-tier escalation  -y, --yes         skip plan approval
  --no-review        skip final review    --no-check        skip executability check
  -C, --cwd DIR      project directory    -f, --file PATH   read the task from a file (- = stdin)
  --brief            compact plan/result output for agents (used by the /silica skill)
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      planner: { type: "string" },
      executor: { type: "string" },
      mid: { type: "string" },
      yes: { type: "boolean", short: "y" },
      "no-review": { type: "boolean" },
      "no-check": { type: "boolean" },
      force: { type: "boolean" },
      ping: { type: "boolean" },
      tasks: { type: "string" },
      reps: { type: "string" },
      configs: { type: "string" },
      concurrency: { type: "string" },
      check: { type: "boolean" },
      brief: { type: "boolean" },
      codex: { type: "boolean" },
      antigravity: { type: "boolean" },
      project: { type: "boolean" },
      harness: { type: "string" },
      cwd: { type: "string", short: "C" },
      file: { type: "string", short: "f" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.version) return console.log(VERSION);
  const [cmd, ...rest] = positionals;
  if (values.help || !cmd) return console.log(HELP);

  const cwd = resolve(values.cwd ?? process.cwd());
  if (values.brief) {
    // For agents (Codex/Antigravity skills): no progress log, just a compact plan/result.
    briefMode = true;
    process.env.SILICA_QUIET = "1";
  }
  const overrides: Overrides = {
    planner: values.planner, executor: values.executor, mid: values.mid,
    yes: values.yes, noReview: values["no-review"], noCheck: values["no-check"],
  };

  switch (cmd) {
    case "init":
      return init(cwd, values.planner, values.executor, values.mid, values.force);
    case "models":
      return models(values.harness);
    case "skill":
      return skill(cwd, rest[0], { codex: values.codex, antigravity: values.antigravity, project: values.project, force: values.force });
    case "doctor":
      return doctor(cwd, overrides, values.ping);
    case "run":
    case "plan": {
      // `-f -` reads the task from stdin (what the Codex/Antigravity skill uses: no shell-quoting issues).
      const task = values.file ? readFileSync(values.file === "-" ? 0 : values.file, "utf8") : rest.join(" ");
      if (!task.trim()) throw new Error(`Usage: silica ${cmd} "<task description>"`);
      return runTask(cwd, loadConfig(cwd, overrides), task, cmd === "plan", !values.yes && !briefMode);
    }
    case "exec":
      return execSaved(cwd, overrides, rest[0]);
    case "report": {
      const { dir, id } = resolveRun(cwd, rest[0]);
      const meta = readJson<RunMeta>(dir, "run.json");
      const ledger = new Ledger(join(dir, "ledger.jsonl"));
      console.log(`${color.bold(id)} · ${meta.status} · ${meta.request.slice(0, 80)}\n`);
      return console.log(formatReport(ledger.records, meta.planner, ledger));
    }
    case "bench":
      return bench(cwd, overrides, {
        tasks: values.tasks?.split(",").filter(Boolean),
        reps: Number(values.reps ?? 1),
        configs: (values.configs ?? "silica,strong,cheap").split(",").filter(Boolean) as BenchConfigName[],
        concurrency: Number(values.concurrency ?? 3),
        check: values.check,
      });
    case "undo":
      return undo(cwd, rest[0], values.yes);
    default:
      throw new Error(`Unknown command "${cmd}". Run \`silica --help\`.`);
  }
}

async function runTask(cwd: string, cfg: Config, task: string, planOnly: boolean, allowQuestions: boolean) {
  const { id, dir } = newRunDir(cwd);
  const meta: RunMeta = {
    id, request: task, status: "planning", createdAt: new Date().toISOString(),
    planner: formatSpec(cfg.planner), executor: formatSpec(cfg.executor),
  };
  const p = new Pipeline(cwd, cfg, dir, meta);
  p.saveMeta();
  log.info(color.dim(`run ${id} · planner ${meta.planner} · executor ${meta.executor}`));
  await guard(p, async () => {
    const spec = await p.polish(task, allowQuestions);
    const plan = await p.plan(spec);
    p.saveMeta("planned");
    if (planOnly) {
      if (briefMode) console.log(formatBriefPlan(meta, spec, plan, p.ledger.records, meta.planner));
      else {
        await p.approve(plan, true);
        log.info(`\nSaved. Execute with: ${color.bold(`silica exec ${id}`)}`);
      }
      return true;
    }
    if (!(await p.approve(plan))) {
      p.saveMeta("aborted", "plan rejected by user");
      log.info(`Plan saved. Edit ${join(dir, "plan.json")} and run \`silica exec ${id}\`.`);
      return true;
    }
    return p.execute(spec, plan);
  }, planOnly);
}

async function execSaved(cwd: string, o: Overrides, runId?: string) {
  const { dir } = resolveRun(cwd, runId);
  const { spec, plan, meta } = Pipeline.loadSaved(dir);
  const cfg = loadConfig(cwd, o);
  meta.planner = formatSpec(cfg.planner);
  meta.executor = formatSpec(cfg.executor);
  const p = new Pipeline(cwd, cfg, dir, meta);
  await guard(p, async () => {
    if (!(await p.approve(plan))) {
      p.saveMeta("aborted", "plan rejected by user");
      return true;
    }
    return p.execute(spec, plan);
  });
}

/** Common error/budget handling + final report. */
async function guard(p: Pipeline, fn: () => Promise<boolean>, planOnly = false) {
  let ok = false;
  let error: string | undefined;
  try {
    ok = await fn();
    if (!planOnly && p.meta.status !== "aborted") p.saveMeta(ok ? "done" : "failed");
  } catch (e) {
    error = (e as Error).message;
    if (e instanceof BudgetExceeded) {
      p.saveMeta("budget-exceeded", e.message);
      log.err(e.message);
    } else {
      p.saveMeta("failed", (e as Error).message);
      log.err((e as Error).message);
    }
  }
  if (!ok) process.exitCode = 1; // includes `silica plan` failures, so scripts/CI can tell
  if (briefMode) {
    // The plan was already printed on success; everything else gets the compact result.
    if (planOnly && ok) return;
    const failures = existsSync(p.runDir) ? readdirSync(p.runDir).filter((f) => f.startsWith("failure-")) : [];
    console.log(formatBriefResult({
      meta: p.meta, ok, error, records: p.ledger.records, plannerSpec: p.meta.planner,
      diffStat: p.meta.branch ? git.diffStat(p.cwd, p.meta.base) : "",
      verify: p.verifyCommands, failures: failures.map((f) => join(p.runDir, f)),
      stage: planOnly ? "plan" : "exec",
    }));
    return;
  }
  if (p.ledger.records.length) {
    log.phase("Token & cost report");
    console.log(p.report());
  }
  if (!planOnly && p.meta.branch) {
    console.log(
      "\n" + (ok ? color.green("✓ done") : color.red("✗ not finished")) +
        ` on branch ${color.bold(p.meta.branch)}. Review with \`git diff ${p.meta.baseBranch ?? p.meta.base?.slice(0, 12)}...${p.meta.branch}\`, ` +
        `merge it yourself, or discard with \`silica undo ${p.meta.id}\`.`,
    );
  }
}

async function undo(cwd: string, runId?: string, yes?: boolean) {
  const { dir, id } = resolveRun(cwd, runId);
  const meta = readJson<RunMeta>(dir, "run.json");
  const all = [...(meta.previousBranches ?? []), ...(meta.branch ? [meta.branch] : [])];
  const branches = [...new Set(all)].filter((b) => git.branchExists(cwd, b));
  if (!branches.length) throw new Error(`Run ${id} has no branches left to undo.`);
  const target = git.undoTarget(cwd, all, meta.baseBranch, meta.base);
  if (!target) throw new Error(`Run ${id} has no recorded starting point; delete ${branches.join(", ")} manually.`);
  const targetLabel = target === meta.baseBranch ? target : `${target.slice(0, 8)} (detached)`;
  const current = git.currentBranch(cwd);
  console.log(`This will DELETE ${branches.map((b) => color.bold(b)).join(", ")}.`);
  if (current && branches.includes(current)) {
    console.log(`You are on ${current}: its uncommitted changes are discarded and you'll be moved to ${color.bold(targetLabel)}.`);
  }
  if (!yes) {
    if (!interactive()) return console.log("Cancelled: no terminal to confirm. Pass --yes to undo from a script.");
    if (!(await confirm("Continue?"))) return console.log("Cancelled.");
  }
  for (const r of git.undoAll(cwd, branches, target)) {
    if (r.movedTo) log.ok(`moved to ${targetLabel}`);
    if (r.deleted) log.ok(`deleted ${r.branch}`);
  }
}

async function bench(
  cwd: string,
  o: Overrides,
  opts: { tasks?: string[]; reps: number; configs: BenchConfigName[]; concurrency: number; check?: boolean },
) {
  const tasks = B.loadTasks(opts.tasks);
  if (opts.check) {
    log.phase("Checking benchmark tasks (hidden tests must fail before, pass with the reference)");
    const res = B.checkTasks(tasks);
    for (const r of res) log.info(`${r.ok ? color.green("✓") : color.red("✗")} ${r.task.padEnd(10)} before ${r.before}  after ${r.after}`);
    if (res.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }
  const bad = opts.configs.filter((c) => !["silica", "strong", "cheap"].includes(c));
  if (bad.length) throw new Error(`Unknown config(s): ${bad.join(", ")} (use silica, strong, cheap)`);
  for (const [flag, v] of [["--reps", opts.reps], ["--concurrency", opts.concurrency]] as const) {
    if (!Number.isInteger(v) || v < 1) throw new Error(`${flag} must be a whole number ≥ 1`);
  }
  if (!opts.configs.length) throw new Error("--configs is empty (use silica, strong, cheap)");
  const cfg = loadConfig(cwd, { ...o, yes: true });
  // A provider failure (out of credit, auth) poisons every later run: stop scheduling new ones.
  let abort: string | undefined;
  const jobs: Array<() => Promise<B.BenchResult | undefined>> = [];
  for (let rep = 1; rep <= opts.reps; rep++)
    for (const t of tasks) for (const c of opts.configs) jobs.push(async () => (abort ? undefined : B.runOne(t, c, rep, cfg)));
  log.phase(`Benchmark: ${tasks.map((t) => t.id).join(", ")} × ${opts.configs.join(", ")} × ${opts.reps} rep(s) = ${jobs.length} runs`);
  log.info(color.dim(`strong: ${formatSpec(cfg.planner)} · cheap: ${formatSpec(cfg.executor)} · concurrency ${opts.concurrency}`));
  const prevQuiet = process.env.SILICA_QUIET;
  process.env.SILICA_QUIET = "1"; // pipeline logs from parallel runs would interleave
  let done = 0;
  let all: Array<B.BenchResult | undefined>;
  try {
    all = await B.pool(jobs, opts.concurrency, (r) => {
      if (!r) return;
      console.log(`  [${++done}/${jobs.length}] ${B.formatLine(r)}`);
      if (r.infraError && !abort) {
        abort = r.error;
        // console, not log: the benchmark's own messages must not be silenced by SILICA_QUIET.
        console.error(color.red(`  ✗ provider error, stopping the benchmark: ${r.error?.slice(0, 160)}`));
      }
    });
  } finally {
    if (prevQuiet === undefined) delete process.env.SILICA_QUIET;
    else process.env.SILICA_QUIET = prevQuiet;
  }
  const ran = all.filter((r): r is B.BenchResult => Boolean(r));
  const results = ran.filter((r) => !r.infraError); // infra failures say nothing about quality
  if (results.length < jobs.length) {
    log.warn(`${jobs.length - results.length} of ${jobs.length} runs excluded (provider errors or not started); the report covers completed runs only`);
  }
  if (!results.length) process.exitCode = 1; // nothing measured: don't report success
  const report = B.formatReport(results, cfg);
  const outDir = join(cwd, ".silica", "bench", new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "results.json"), JSON.stringify(ran, null, 2));
  writeFileSync(join(outDir, "report.md"), report + "\n");
  console.log("\n" + report + `\n\nSaved: ${outDir}`);
}

async function skill(
  cwd: string, action: string | undefined, o: { codex?: boolean; antigravity?: boolean; project?: boolean; force?: boolean },
) {
  if (action !== "install" && action !== "uninstall") {
    throw new Error("Usage: silica skill install|uninstall [--codex] [--antigravity] [--project] [--force]");
  }
  let targets: S.SkillTarget[] = [
    ...(o.codex ? ["codex" as const] : []), ...(o.antigravity ? ["antigravity" as const] : []), ...(o.project ? ["project" as const] : []),
  ];
  if (!targets.length) {
    targets = S.defaultTargets({ codex: (await detect("codex")).installed, antigravity: (await detect("antigravity")).installed });
    if (!targets.length) throw new Error("Neither Codex nor Antigravity is set up here. Pass --codex, --antigravity or --project to install anyway.");
  }
  for (const t of targets) {
    if (action === "install") {
      const r = S.installSkill(t, cwd, o.force);
      if (r.action === "skipped: not ours") log.warn(`${t}: ${r.path} exists and wasn't installed by Silica; left alone (use --force to replace)`);
      else {
        log.ok(`${t}: ${r.action} ${r.path}`);
        log.info(color.dim(`  ${S.HOW_TO_INVOKE[t]}`));
      }
    } else {
      const r = S.uninstallSkill(t, cwd);
      if (r.action === "skipped: not ours") log.warn(`${t}: ${r.path} wasn't installed by Silica; left alone`);
      else log.ok(`${t}: ${r.action === "removed" ? "removed" : "not installed"} ${r.path}`);
    }
  }
}

const HARNESSES: HarnessId[] = ["pi", "opencode", "codex", "antigravity"];

async function init(cwd: string, planner?: string, executor?: string, mid?: string, force?: boolean) {
  const path = join(cwd, ".silica", "config.yaml");
  if (existsSync(path) && !force) throw new Error(`${path} exists (use --force to overwrite).`);
  for (const s of [planner, executor, mid]) if (s) parseModelSpec(s); // validate before slow harness probes
  log.phase("Detecting harnesses");
  const found: HarnessId[] = [];
  for (const h of HARNESSES) {
    const d = await detect(h);
    if (d.installed) found.push(h);
    log.info(`${d.installed ? color.green("✓") : color.dim("·")} ${h} ${color.dim(d.version ?? "not found")}`);
  }
  if (!found.length) throw new Error("None of pi, opencode or codex is installed.");

  if (!planner || !executor) {
    const auto = await autoSelect(cwd, found, planner, executor);
    planner ??= auto.planner;
    executor ??= auto.executor;
  }

  const verify = detectVerify(cwd);
  const h = found[0]!;
  const doc = {
    planner: planner ?? `${h}:<provider>/<strong-model>:high`,
    executor: executor ?? `${h}:<provider>/<cheap-model>`,
    ...(mid ? { mid } : {}),
    budgets: { context_pack_tokens: 20000, step_max_tool_calls: 40, step_timeout_min: 10, task_max_cost_usd: 5 },
    policy: {
      approve_plan: true, executability_check: true, helper_thinking: "off",
      final_review: "auto", executor_retries: 2,
      lean_executor: true, git_branch: true, checkpoint_commits: true, require_clean_tree: true,
    },
    verify,
  };
  mkdirSync(dirname(path), { recursive: true });
  const header =
    "# Silica config. Role format: harness:provider/model[:thinking]\n" +
    "# See every model you can use, ranked strongest first: `silica models`.\n" +
    "# Optional: mid: <spec> for an escalation tier; reviewer: <spec> (defaults to planner)\n" +
    "# Optional price table (USD per 1M tokens) for harnesses that don't report cost:\n" +
    "# prices:\n#   <model-id>: { input: 1.25, output: 10, cacheRead: 0.125 }\n";
  writeFileSync(path, header + YAML.stringify(doc));
  if (!existsSync(join(cwd, ".silica", ".gitignore"))) writeFileSync(join(cwd, ".silica", ".gitignore"), "runs/\n");
  log.ok(`wrote ${path}`);
  if (!planner || !executor) log.warn("no working model found for every role: edit planner/executor in the config, then run `silica doctor --ping`");
  log.info(`verify: ${verify.length ? verify.join(", ") : color.yellow("none detected; add commands under `verify:`")}`);
}

/**
 * Pick the planner (strongest model the user can actually run) and the executor (cheap, same
 * provider family first). Every pick is verified with a real one-line prompt; models the account
 * can't use (quota, plan restrictions, auth) are skipped.
 */
async function autoSelect(
  cwd: string, harnesses: HarnessId[], planner?: string, executor?: string,
): Promise<{ planner?: string; executor?: string }> {
  log.phase("Finding the best models you can use");
  const catalog = await M.discover(harnesses);
  const ranked = M.rankByStrength(catalog);
  if (!ranked.length) {
    log.warn("couldn't read a model list from pi/opencode; pass --planner and --executor");
    return {};
  }
  log.dim(`${ranked.length} usable models found; verifying picks with a one-line prompt each`);
  const ping: M.Pinger = (spec) => pingModel(cwd, spec);
  const onAttempt = (m: M.CatalogModel, err: string | undefined) => {
    if (err) log.dim(`  ✗ ${m.harness}:${m.model}  ${err.replace(/^ping failed: /, "").replace(/\s+/g, " ").slice(0, 110)}`);
  };

  let plannerModel: M.CatalogModel | undefined;
  let plannerSpec = planner;
  if (!planner) {
    log.info("planner: trying the strongest models first…");
    const pick = await M.firstWorking(ranked, ping, { thinking: M.plannerThinking, onAttempt });
    if (pick.model) {
      plannerModel = pick.model;
      plannerSpec = formatSpec(M.toSpec(pick.model, M.plannerThinking(pick.model)));
      const rank = ranked.indexOf(pick.model) + 1;
      log.ok(`planner:  ${plannerSpec}  ${color.dim(`${priceLabel(pick.model)} · #${rank} of ${ranked.length} by strength, strongest that answered`)}`);
    } else log.warn(`no planner candidate answered (${pick.tried.length} tried)`);
  } else {
    const p = parseModelSpec(planner);
    plannerModel = catalog.find((m) => m.harness === p.harness && m.model === p.model);
  }

  let executorSpec = executor;
  if (!executor) {
    const anchor = plannerModel ?? ranked[0]!;
    log.info("executor: trying the cheapest models first…");
    const pick = await M.firstWorking(M.executorCandidates(catalog, anchor), ping, { onAttempt });
    if (pick.model) {
      executorSpec = formatSpec(M.toSpec(pick.model));
      const same = pick.model.provider === anchor.provider ? " from the same provider" : "";
      log.ok(`executor: ${executorSpec}  ${color.dim(priceLabel(pick.model) + " · cheapest working model" + same)}`);
    } else log.warn(`no executor candidate answered (${pick.tried.length} tried)`);
  }
  return { planner: plannerSpec, executor: executorSpec };
}

const priceLabel = (m: M.CatalogModel) =>
  m.costIn === undefined && m.costOut === undefined ? "price unknown" : `$${m.costIn ?? 0}/$${m.costOut ?? 0} per 1M in/out`;

async function models(harness?: string) {
  if (harness && !HARNESSES.includes(harness as HarnessId)) throw new Error(`--harness must be one of ${HARNESSES.join(", ")}`);
  const wanted = harness ? [harness as HarnessId] : HARNESSES;
  const installed: HarnessId[] = [];
  for (const h of wanted) if ((await detect(h)).installed) installed.push(h);
  if (!installed.length) throw new Error(`None of ${wanted.join(", ")} is installed.`);
  const catalog = await M.discover(installed);
  const ranked = M.rankByStrength(catalog);
  if (!ranked.length) throw new Error("No models found. Log in to a provider in pi/opencode first.");
  const planner = ranked[0]!;
  const executor = M.executorCandidates(catalog, planner)[0];
  const rows = ranked.map((m, i) => [
    String(i + 1),
    `${m.harness}:${m.model}`,
    m.costIn === undefined ? "?" : `$${m.costIn}`,
    m.costOut === undefined ? "?" : `$${m.costOut}`,
    m.reasoning ? (m.thinkingLevels.length ? m.thinkingLevels.join(",") : "yes") : "-",
    m === planner ? "← planner" : m === executor ? "← executor" : "",
  ]);
  const head = ["#", "spec", "in/1M", "out/1M", "thinking", ""];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  console.log(head.map((h, i) => h.padEnd(w[i]!)).join("  "));
  for (const r of rows) console.log(r.map((c, i) => c.padEnd(w[i]!)).join("  "));
  const hidden = catalog.length - ranked.length;
  console.log(
    color.dim(
      `\nRanked by price (providers price their strongest models highest). ${hidden ? hidden + " special-purpose models hidden. " : ""}` +
        "Suggestions aren't verified yet: `silica init` pings them and skips models your account can't use.",
    ),
  );
}

/** execFile for harness CLIs: follows Windows npm shims (pi.cmd, opencode.cmd), no console window. */
const execP = execTool;

async function doctor(cwd: string, o: Overrides, ping?: boolean) {
  log.phase("Harnesses");
  const installed = new Map<HarnessId, boolean>();
  for (const h of HARNESSES) {
    const d = await detect(h);
    installed.set(h, d.installed);
    log.info(`${d.installed ? color.green("✓") : color.dim("·")} ${h} ${color.dim(d.version ?? "not found")}`);
  }
  log.phase("Config");
  let cfg: Config;
  try {
    cfg = loadConfig(cwd, o);
  } catch (e) {
    log.err((e as Error).message);
    process.exitCode = 1;
    return;
  }
  const roles: Array<[string, ModelSpec | undefined]> = [
    ["planner", cfg.planner], ["executor", cfg.executor], ["mid", cfg.mid], ["reviewer", cfg.reviewer],
  ];
  let bad = false;
  for (const [name, spec] of roles) {
    if (!spec) continue;
    let problem = !installed.get(spec.harness) ? `${spec.harness} not installed` : await checkModel(spec);
    if (!problem && ping) problem = await pingModel(cwd, spec);
    if (problem) bad = true;
    log.info(`${problem ? color.red("✗") : color.green("✓")} ${name.padEnd(8)} ${formatSpec(spec)} ${problem ? color.red(problem) : ""}`);
  }
  log.info(`verify: ${(cfg.verify.length ? cfg.verify : detectVerify(cwd)).join(", ") || color.yellow("none")}`);
  if (bad) process.exitCode = 1;
}

/** Send a tiny real prompt: catches "model not available on this account" before a run does. */
async function pingModel(cwd: string, spec: ModelSpec): Promise<string | undefined> {
  const once = () =>
    runAdapter(adapters[spec.harness], { prompt: "Reply with exactly: PONG", spec, cwd, tools: "none", lean: true, timeoutMs: 120_000 });
  let res = await once();
  // An empty reply is usually transient (a reasoning-only turn, a dropped stream): try once more.
  if (!res.fatalError && !res.finalText.trim()) res = await once();
  if (res.fatalError || (res.error && !res.finalText)) return `ping failed: ${(res.fatalError ?? res.error)!.slice(0, 160)}`;
  if (!res.finalText.trim()) return `ping failed: empty reply twice (the model may be answering with reasoning only)`;
  if (!/PONG/i.test(res.finalText)) return `ping failed: ${res.killedReason ?? "unexpected reply"}: ${res.finalText.slice(0, 80)}`;
  return undefined;
}

async function checkModel(spec: ModelSpec): Promise<string | undefined> {
  const [provider] = spec.model.split("/");
  try {
    if (spec.harness === "pi") {
      const { stdout } = await execP("pi", ["auth", "check", "--provider", provider!], { timeout: 30000 });
      if (!/ready/i.test(stdout)) return `pi provider "${provider}" not ready: ${stdout.trim().slice(0, 100)}`;
      const id = spec.model.split("/").slice(1).join("/");
      const list = await execP("pi", ["--list-models", id], { timeout: 30000 });
      const exact = list.stdout.split("\n").some((l) => {
        const [p, m] = l.trim().split(/\s+/);
        return p === provider && m === id;
      });
      if (!exact) return "model not found in `pi --list-models`";
    } else if (spec.harness === "opencode") {
      const { stdout } = await execP("opencode", ["models", provider!], { timeout: 60000 });
      if (!stdout.split("\n").some((l) => l.trim() === spec.model)) return "model not found in `opencode models`";
    } else {
      // codex (~/.codex/models_cache.json) and antigravity (`agy models`): check the harness catalog.
      const catalog = await M.discover([spec.harness]);
      const where = spec.harness === "codex" ? "Codex's model list" : "`agy models`";
      if (!catalog.length) return spec.harness === "codex" ? "no Codex model cache yet: run `codex` once, or verify with --ping" : `couldn't read ${where}`;
      const id = spec.model.replace(/^openai\//, "");
      if (!catalog.some((m) => m.model === id)) return `model not found in ${where} (see \`silica models\`)`;
    }
  } catch (e) {
    return `check failed: ${String((e as any).stderr || (e as Error).message).trim().slice(0, 120)}`;
  }
  return undefined;
}

main().catch((e) => {
  if (briefMode) console.log(`SILICA RESULT: failed\nerror: ${(e as Error).message}`);
  else log.err((e as Error).message);
  process.exitCode = 1;
});
