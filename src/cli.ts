#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import YAML from "yaml";
import { adapters, detect, runAdapter } from "./adapters/index.js";
import { resolveCommand } from "./adapters/spawn.js";
import { formatSpec, loadConfig, parseModelSpec, type Config, type Overrides } from "./config.js";
import { detectVerify } from "./context.js";
import * as git from "./git.js";
import { formatReport, Ledger } from "./ledger.js";
import { BudgetExceeded, Pipeline } from "./pipeline.js";
import { newRunDir, readJson, resolveRun, type RunMeta } from "./runs.js";
import type { HarnessId, ModelSpec } from "./types.js";
import { color, confirm, interactive, log } from "./ui.js";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;

const HELP = `${color.bold("silica")} ${VERSION}: strong model plans, cheap model executes.

Usage
  silica init   [--planner SPEC] [--executor SPEC] [--mid SPEC] [--force]
  silica doctor [--ping]              check setup (--ping sends a tiny prompt to each model)
  silica run    "<task>"  [options]   polish → plan → execute → verify → review
  silica plan   "<task>"  [options]   stop after the plan (saved under .silica/runs/<id>/)
  silica exec   [run-id]  [options]   execute a saved (possibly hand-edited) plan
  silica report [run-id]              token & cost ledger (default: latest run)
  silica undo   [run-id]              delete the run's branch and return to the base branch

SPEC = harness:provider/model[:thinking]
  harness  pi | opencode | codex
  thinking off | minimal | low | medium | high | xhigh | max
  e.g.  pi:openai-codex/gpt-5.5:high   opencode:opencode/big-pickle   codex:gpt-5.5:high

Options
  --planner SPEC     override planner     --executor SPEC   override executor
  --mid SPEC         mid-tier escalation  -y, --yes         skip plan approval
  --no-review        skip final review    --no-check        skip executability check
  -C, --cwd DIR      project directory    -f, --file PATH   read the task from a file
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
  const overrides: Overrides = {
    planner: values.planner, executor: values.executor, mid: values.mid,
    yes: values.yes, noReview: values["no-review"], noCheck: values["no-check"],
  };

  switch (cmd) {
    case "init":
      return init(cwd, values.planner, values.executor, values.mid, values.force);
    case "doctor":
      return doctor(cwd, overrides, values.ping);
    case "run":
    case "plan": {
      const task = values.file ? readFileSync(values.file, "utf8") : rest.join(" ");
      if (!task.trim()) throw new Error(`Usage: silica ${cmd} "<task description>"`);
      return runTask(cwd, loadConfig(cwd, overrides), task, cmd === "plan", !values.yes);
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
    case "undo":
      return undo(cwd, rest[0]);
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
      await p.approve(plan, true);
      log.info(`\nSaved. Execute with: ${color.bold(`silica exec ${id}`)}`);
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
  try {
    ok = await fn();
    if (!planOnly && p.meta.status !== "aborted") p.saveMeta(ok ? "done" : "failed");
  } catch (e) {
    if (e instanceof BudgetExceeded) {
      p.saveMeta("budget-exceeded", e.message);
      log.err(e.message);
    } else {
      p.saveMeta("failed", (e as Error).message);
      log.err((e as Error).message);
    }
  }
  if (p.ledger.records.length) {
    log.phase("Token & cost report");
    console.log(p.report());
  }
  if (!planOnly && p.meta.branch) {
    console.log(
      "\n" + (ok ? color.green("✓ done") : color.red("✗ not finished")) +
        ` on branch ${color.bold(p.meta.branch)}. Review with \`git diff ${p.meta.baseBranch}...${p.meta.branch}\`, ` +
        `merge it yourself, or discard with \`silica undo ${p.meta.id}\`.`,
    );
  }
  if (!ok && !planOnly) process.exitCode = 1;
}

async function undo(cwd: string, runId?: string) {
  const { dir, id } = resolveRun(cwd, runId);
  const meta = readJson<RunMeta>(dir, "run.json");
  if (!meta.branch || !meta.baseBranch) throw new Error(`Run ${id} did not create a branch; nothing to undo.`);
  console.log(`This will discard uncommitted changes, check out ${color.bold(meta.baseBranch)} and DELETE branch ${color.bold(meta.branch)}.`);
  if (!interactive() || !(await confirm("Continue?"))) return console.log("Cancelled.");
  git.checkoutAndDelete(cwd, meta.baseBranch, meta.branch);
  log.ok(`back on ${meta.baseBranch}; deleted ${meta.branch}`);
}

const HARNESSES: HarnessId[] = ["pi", "opencode", "codex"];

async function init(cwd: string, planner?: string, executor?: string, mid?: string, force?: boolean) {
  const path = join(cwd, ".silica", "config.yaml");
  if (existsSync(path) && !force) throw new Error(`${path} exists (use --force to overwrite).`);
  log.phase("Detecting harnesses");
  const found: HarnessId[] = [];
  for (const h of HARNESSES) {
    const d = await detect(h);
    if (d.installed) found.push(h);
    log.info(`${d.installed ? color.green("✓") : color.dim("·")} ${h} ${color.dim(d.version ?? "not found")}`);
  }
  if (!found.length) throw new Error("None of pi, opencode or codex is installed.");
  for (const s of [planner, executor, mid]) if (s) parseModelSpec(s); // validate early

  const verify = detectVerify(cwd);
  const h = found[0]!;
  const doc = {
    planner: planner ?? `${h}:<provider>/<strong-model>:high`,
    executor: executor ?? `${h}:<provider>/<cheap-model>`,
    ...(mid ? { mid } : {}),
    budgets: { context_pack_tokens: 20000, step_max_tool_calls: 40, step_timeout_min: 10, task_max_cost_usd: 5 },
    policy: {
      approve_plan: true, executability_check: true, helper_thinking: "off", answer_thinking: "low",
      final_review: "auto", executor_retries: 2,
      lean_executor: true, git_branch: true, checkpoint_commits: true, require_clean_tree: true,
    },
    verify,
  };
  mkdirSync(dirname(path), { recursive: true });
  const header =
    "# Silica config. Role format: harness:provider/model[:thinking]\n" +
    "# List models with `pi --list-models` or `opencode models`.\n" +
    "# Optional: mid: <spec> for an escalation tier; reviewer: <spec> (defaults to planner)\n" +
    "# Optional price table (USD per 1M tokens) for harnesses that don't report cost:\n" +
    "# prices:\n#   gpt-5.5: { input: 1.25, output: 10, cacheRead: 0.125 }\n" +
    "#   ergo: { input: 1, output: 3, cacheRead: 0.03 }   # Amazon Ergo on Bedrock\n";
  writeFileSync(path, header + YAML.stringify(doc));
  if (!existsSync(join(cwd, ".silica", ".gitignore"))) writeFileSync(join(cwd, ".silica", ".gitignore"), "runs/\n");
  log.ok(`wrote ${path}`);
  if (!planner || !executor) log.warn("edit planner/executor in the config, then run `silica doctor`");
  log.info(`verify: ${verify.length ? verify.join(", ") : color.yellow("none detected; add commands under `verify:`")}`);
}

const execFileP = promisify(execFile);
/** execFile that also works for Windows npm shims (pi.cmd, opencode.cmd). */
const execP = (cmd: string, args: string[], opts: { timeout: number }) => {
  const r = resolveCommand(cmd, args);
  if (!r) return Promise.reject(new Error(`${cmd} not found on PATH`));
  return execFileP(r.file, r.args, { ...opts, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
};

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
  if (cfg.planner.harness === "codex" || cfg.executor.harness === "codex") {
    log.warn("the codex adapter is experimental (not yet verified against a real install)");
  }
  log.info(`verify: ${(cfg.verify.length ? cfg.verify : detectVerify(cwd)).join(", ") || color.yellow("none")}`);
  if (bad) process.exitCode = 1;
}

/** Send a tiny real prompt: catches "model not available on this account" before a run does. */
async function pingModel(cwd: string, spec: ModelSpec): Promise<string | undefined> {
  const res = await runAdapter(adapters[spec.harness], {
    prompt: "Reply with exactly: PONG", spec, cwd, tools: "none", lean: true, timeoutMs: 120_000,
  });
  if (res.fatalError || res.error) return `ping failed: ${(res.fatalError ?? res.error)!.slice(0, 160)}`;
  if (!/PONG/i.test(res.finalText)) return `ping failed: ${res.killedReason ?? "unexpected reply"} ${res.finalText.slice(0, 80)}`;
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
    }
  } catch (e) {
    return `check failed: ${String((e as any).stderr || (e as Error).message).trim().slice(0, 120)}`;
  }
  return undefined;
}

main().catch((e) => {
  log.err((e as Error).message);
  process.exitCode = 1;
});
