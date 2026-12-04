import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { adapters, runAdapter } from "./adapters/index.js";
import { commonFatal } from "./adapters/runner.js";
import { formatSpec, sameModel, type Config } from "./config.js";
import type { LedgerRecord } from "./ledger.js";
import { Pipeline } from "./pipeline.js";
import type { RunMeta } from "./runs.js";
import { addUsage, emptyUsage, type ModelSpec, type Usage } from "./types.js";

export const BENCH_DIR = fileURLToPath(new URL("../bench/", import.meta.url));

export interface BenchTask {
  id: string;
  repo: string;
  size: string;
  prompt: string;
  dir: string;
}

export type BenchConfigName = "silica" | "strong" | "cheap";

export interface BenchResult {
  task: string;
  size: string;
  config: BenchConfigName;
  rep: number;
  hiddenPassed: number;
  hiddenTotal: number;
  hiddenOk: boolean;
  allTestsOk: boolean;
  usage: Usage;            // all tokens, all models
  strongUsage: Usage;      // tokens spent on the strong (planner) model
  cheapUsage: Usage;       // tokens spent on executor/mid models
  costUsd: number;
  strongCostUsd: number;
  calls: number;
  toolCalls: number;
  durationMs: number;
  workdir: string;
  error?: string;
  /** Provider/infrastructure failure (out of credit, auth…): says nothing about the config's quality. */
  infraError?: boolean;
  phases?: Record<string, { calls: number; tokens: number; costUsd: number }>;
}

/** Same instruction suffix for every config so the prompts are identical. */
const SUFFIX = "\n\nWhen you are done, make sure `npm test` passes.";

export function loadTasks(ids?: string[]): BenchTask[] {
  const root = join(BENCH_DIR, "tasks");
  const all = readdirSync(root)
    .filter((d) => existsSync(join(root, d, "task.json")))
    .map((d) => ({ ...JSON.parse(readFileSync(join(root, d, "task.json"), "utf8")), dir: join(root, d) }) as BenchTask);
  const order = { small: 0, medium: 1, large: 2 } as Record<string, number>;
  all.sort((a, b) => (order[a.size] ?? 9) - (order[b.size] ?? 9));
  if (!ids?.length) return all;
  const missing = ids.filter((i) => !all.some((t) => t.id === i));
  if (missing.length) throw new Error(`Unknown bench task(s): ${missing.join(", ")}. Available: ${all.map((t) => t.id).join(", ")}`);
  return all.filter((t) => ids.includes(t.id));
}

function sh(cwd: string, cmd: string, args: string[]) {
  // A nested `node --test` that inherits NODE_TEST_CONTEXT reports to its parent runner instead of
  // printing a summary, so the counts would be lost when the benchmark itself runs under a test.
  const { NODE_TEST_CONTEXT: _drop, ...env } = process.env;
  return spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 180_000, env, windowsHide: true });
}

/** Fresh git repo with the task's fixture, committed. */
export function prepareWorkdir(task: BenchTask): string {
  const wd = mkdtempSync(join(tmpdir(), `silica-bench-${task.id}-`));
  cpSync(join(BENCH_DIR, "repos", task.repo), wd, { recursive: true });
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=bench", "-c", "user.email=bench@localhost", "commit", "-qm", "fixture"]]) {
    const r = sh(wd, "git", args);
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  }
  return wd;
}

/** Pass/fail counts from `node --test` output: TAP ("# pass 5") or spec ("ℹ pass 5") summaries. */
export function parseTestCounts(out: string): { pass: number; fail: number } {
  const count = (k: string) => Number(new RegExp(`^(?:#|ℹ) ${k} (\\d+)`, "m").exec(out)?.[1] ?? 0);
  return { pass: count("pass"), fail: count("fail") };
}

/** Copy the hidden tests in and run them (and then the whole suite). */
export function evaluate(task: BenchTask, wd: string): { passed: number; total: number; ok: boolean; allOk: boolean } {
  const hiddenDir = join(task.dir, "hidden");
  const files = readdirSync(hiddenDir);
  mkdirSync(join(wd, "test"), { recursive: true });
  for (const f of files) cpSync(join(hiddenDir, f), join(wd, "test", f));
  // Pin the TAP reporter: Node ≥ 23 defaults to the "spec" reporter even without a TTY, whose
  // summary ("ℹ pass 5") the TAP regex below wouldn't match, scoring every run 0/0.
  const hidden = sh(wd, process.execPath, ["--test", "--test-reporter=tap", ...files.map((f) => join("test", f))]);
  const out = (hidden.stdout ?? "") + (hidden.stderr ?? "");
  const { pass, fail } = parseTestCounts(out);
  const all = sh(wd, process.execPath, ["--test", "--test-reporter=tap"]);
  return { passed: pass, total: pass + fail, ok: hidden.status === 0 && fail === 0 && pass > 0, allOk: all.status === 0 };
}

/** Validate the benchmark itself: hidden tests must fail on the fixture and pass with the reference. */
export function checkTasks(tasks: BenchTask[]): Array<{ task: string; before: string; after: string; ok: boolean }> {
  return tasks.map((t) => {
    const wd = prepareWorkdir(t);
    const before = evaluate(t, wd);
    cpSync(join(t.dir, "reference"), wd, { recursive: true });
    const after = evaluate(t, wd);
    return {
      task: t.id,
      before: `${before.passed}/${before.total}`,
      after: `${after.passed}/${after.total}${after.allOk ? "" : " (full suite FAILS)"}`,
      ok: !before.ok && after.ok && after.allOk,
    };
  });
}

const tokens = (u: Usage) => u.input + u.cacheRead + u.output;

export async function runOne(
  task: BenchTask,
  config: BenchConfigName,
  rep: number,
  cfg: Config,
): Promise<BenchResult> {
  const wd = prepareWorkdir(task);
  const started = Date.now();
  const prompt = task.prompt + SUFFIX;
  const strongSpec = formatSpec(cfg.planner);
  let records: Array<Pick<LedgerRecord, "model" | "usage" | "costUsd" | "toolCalls" | "phase">> = [];
  let error: string | undefined;

  if (config === "silica") {
    const runDir = join(wd, ".silica", "runs", "bench");
    mkdirSync(runDir, { recursive: true });
    const meta: RunMeta = {
      id: `bench-${task.id}-${rep}`, request: prompt, status: "planning", createdAt: new Date().toISOString(),
      planner: strongSpec, executor: formatSpec(cfg.executor),
    };
    const p = new Pipeline(wd, cfg, runDir, meta);
    try {
      const spec = await p.polish(prompt, false);
      const plan = await p.plan(spec);
      const ok = await p.execute(spec, plan);
      if (!ok) error = "silica reported failure";
    } catch (e) {
      error = (e as Error).message;
    }
    records = p.ledger.records;
  } else {
    const spec: ModelSpec = config === "strong" ? cfg.planner : cfg.executor;
    try {
      const r = await runAdapter(adapters[spec.harness], {
        prompt, spec, cwd: wd, tools: "edit", lean: true, maxToolCalls: 150, timeoutMs: 25 * 60_000,
      });
      records = [{ model: formatSpec(spec), usage: r.usage, costUsd: r.usage.costUsd, toolCalls: r.toolCalls, phase: "execute" }];
      error = r.fatalError ?? r.error ?? (r.killedReason ? `stopped: ${r.killedReason}` : r.exitCode !== 0 ? `exit ${r.exitCode}` : undefined);
    } catch (e) {
      error = (e as Error).message;
    }
  }

  const ev = evaluate(task, wd);
  const sum = (rs: typeof records) => rs.reduce((u, r) => addUsage(u, r.usage), emptyUsage());
  const strong = records.filter((r) => sameModel(r.model, strongSpec));
  const phases: BenchResult["phases"] = {};
  for (const r of records) {
    const ph = (phases[r.phase] ??= { calls: 0, tokens: 0, costUsd: 0 });
    ph.calls++;
    ph.tokens += tokens(r.usage);
    ph.costUsd += r.costUsd;
  }
  return {
    task: task.id, size: task.size, config, rep,
    hiddenPassed: ev.passed, hiddenTotal: ev.total, hiddenOk: ev.ok, allTestsOk: ev.allOk,
    usage: sum(records), strongUsage: sum(strong), cheapUsage: sum(records.filter((r) => !sameModel(r.model, strongSpec))),
    costUsd: records.reduce((s, r) => s + r.costUsd, 0),
    strongCostUsd: strong.reduce((s, r) => s + r.costUsd, 0),
    calls: records.length, toolCalls: records.reduce((s, r) => s + r.toolCalls, 0),
    durationMs: Date.now() - started, workdir: wd, error, phases,
    infraError: Boolean(error && commonFatal(error)),
  };
}

/** Run `jobs` with at most `n` in flight. */
export async function pool<T>(jobs: Array<() => Promise<T>>, n: number, onDone?: (r: T, i: number) => void): Promise<T[]> {
  const results: T[] = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      results[i] = await jobs[i]!();
      onDone?.(results[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, worker));
  return results;
}

const k = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : (n / 1e3).toFixed(1) + "k");
const usd = (n: number) => "$" + n.toFixed(4);
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function formatLine(r: BenchResult): string {
  return `${r.task.padEnd(9)} ${r.config.padEnd(6)} rep${r.rep}  ${r.infraError ? "ERROR" : r.hiddenOk ? "PASS" : "FAIL"} hidden ${r.hiddenPassed}/${r.hiddenTotal}` +
    `  ${k(tokens(r.usage)).padStart(7)} tok  ${usd(r.costUsd)}  ${Math.round(r.durationMs / 1000)}s` + (r.error ? `  (${r.error.slice(0, 80)})` : "");
}

export function formatReport(results: BenchResult[], cfg: Config): string {
  const configs = (["strong", "silica", "cheap"] as const).filter((c) => results.some((r) => r.config === c));
  const label: Record<BenchConfigName, string> = {
    strong: `without Silica: ${formatSpec(cfg.planner)} alone`,
    silica: `Silica: ${formatSpec(cfg.planner)} plans, ${formatSpec(cfg.executor)} executes`,
    cheap: `cheap only: ${formatSpec(cfg.executor)} alone`,
  };
  const lines: string[] = [];
  lines.push("## Summary (averages per run)\n");
  lines.push("| config | runs | hidden tests passed | total tokens | strong-model tokens | cost | time |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const c of configs) {
    const rs = results.filter((r) => r.config === c);
    lines.push(
      `| ${label[c]} | ${rs.length} | ${rs.filter((r) => r.hiddenOk).length}/${rs.length} | ${k(avg(rs.map((r) => tokens(r.usage))))} | ` +
        `${k(avg(rs.map((r) => tokens(r.strongUsage))))} | ${usd(avg(rs.map((r) => r.costUsd)))} | ${Math.round(avg(rs.map((r) => r.durationMs)) / 1000)}s |`,
    );
  }
  lines.push("\n## Per task\n");
  lines.push("| task | size | config | passed | hidden tests | tokens (in / cached / out) | strong-model tokens | cost | time |");
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const r of results) {
    lines.push(
      `| ${r.task} | ${r.size} | ${r.config} | ${r.hiddenOk ? "✅" : "❌"} | ${r.hiddenPassed}/${r.hiddenTotal} | ` +
        `${k(tokens(r.usage))} (${k(r.usage.input)} / ${k(r.usage.cacheRead)} / ${k(r.usage.output)}) | ${k(tokens(r.strongUsage))} | ${usd(r.costUsd)} | ${Math.round(r.durationMs / 1000)}s |`,
    );
  }
  const silicaRuns = results.filter((r) => r.config === "silica" && r.phases);
  if (silicaRuns.length) {
    lines.push("\n## Silica cost by phase (summed over runs)\n");
    const acc: Record<string, { calls: number; tokens: number; costUsd: number }> = {};
    for (const r of silicaRuns) for (const [ph, v] of Object.entries(r.phases!)) {
      const a = (acc[ph] ??= { calls: 0, tokens: 0, costUsd: 0 });
      a.calls += v.calls; a.tokens += v.tokens; a.costUsd += v.costUsd;
    }
    lines.push("| phase | calls | tokens | cost |\n|---|---|---|---|");
    for (const [ph, v] of Object.entries(acc)) lines.push(`| ${ph} | ${v.calls} | ${k(v.tokens)} | ${usd(v.costUsd)} |`);
  }
  return lines.join("\n");
}
