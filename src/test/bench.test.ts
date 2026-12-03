process.env.SILICA_QUIET = "1";

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkTasks, formatReport, loadTasks, pool, type BenchResult } from "../bench.js";
import { emptyUsage } from "../types.js";
import { testConfig } from "./fake.js";

test("every benchmark task is valid: hidden tests fail on the fixture and pass with the reference", () => {
  const tasks = loadTasks();
  assert.ok(tasks.length >= 3);
  assert.deepEqual(tasks.map((t) => t.size), [...tasks.map((t) => t.size)].sort((a, b) => ["small", "medium", "large"].indexOf(a) - ["small", "medium", "large"].indexOf(b)));
  for (const r of checkTasks(tasks)) assert.ok(r.ok, `${r.task}: before ${r.before}, after ${r.after}`);
});

test("loadTasks rejects unknown ids", () => {
  assert.throws(() => loadTasks(["nope"]), /Unknown bench task/);
  assert.deepEqual(loadTasks(["coupons"]).map((t) => t.id), ["coupons"]);
});

test("pool respects the concurrency limit and keeps result order", async () => {
  let inFlight = 0;
  let peak = 0;
  const jobs = [30, 5, 20, 1, 10].map((ms, i) => async () => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, ms));
    inFlight--;
    return i;
  });
  assert.deepEqual(await pool(jobs, 2), [0, 1, 2, 3, 4]);
  assert.equal(peak, 2);
});

test("report renders summary, per-task rows and silica phases", () => {
  const u = { ...emptyUsage(), input: 1000, output: 100 };
  const row = (config: BenchResult["config"], ok: boolean): BenchResult => ({
    task: "coupons", size: "medium", config, rep: 1, hiddenPassed: ok ? 9 : 3, hiddenTotal: 9, hiddenOk: ok, allTestsOk: ok,
    usage: u, strongUsage: config === "cheap" ? emptyUsage() : u, cheapUsage: u, costUsd: 0.01, strongCostUsd: 0.005,
    calls: 1, toolCalls: 3, durationMs: 1000, workdir: "/tmp/x",
    phases: config === "silica" ? { plan: { calls: 1, tokens: 1100, costUsd: 0.005 } } : undefined,
  });
  const md = formatReport([row("strong", true), row("silica", true), row("cheap", false)], testConfig());
  assert.match(md, /## Summary/);
  assert.match(md, /without Silica: pi:test\/strong:high alone \| 1 \| 1\/1/);
  assert.match(md, /cheap only: pi:test\/cheap alone \| 1 \| 0\/1/);
  assert.match(md, /\| plan \| 1 \| 1\.1k \| \$0\.0050 \|/);
});

test("parseTestCounts reads both TAP and spec reporter summaries (Node 22 vs ≥ 23 defaults)", async () => {
  const { parseTestCounts } = await import("../bench.js");
  assert.deepEqual(parseTestCounts("ok 1 - a\n# tests 6\n# pass 5\n# fail 1\n"), { pass: 5, fail: 1 });
  assert.deepEqual(parseTestCounts("✔ a (1ms)\nℹ tests 6\nℹ pass 6\nℹ fail 0\n"), { pass: 6, fail: 0 });
  assert.deepEqual(parseTestCounts("no summary"), { pass: 0, fail: 0 });
});
