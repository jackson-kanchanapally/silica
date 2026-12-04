import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.js";
import { formatSpec, sameModel } from "./config.js";
import { referencePrice } from "./models.js";
import { addUsage, emptyUsage, type ModelSpec, type Phase, type Role, type Usage } from "./types.js";

export interface LedgerRecord {
  ts: string;
  phase: Phase;
  role: Role;
  step?: string;
  model: string; // formatted spec
  usage: Usage;
  costUsd: number; // reported, or priced from config table
  durationMs: number;
  toolCalls: number;
  ok: boolean;
}

interface Rates {
  input: number; // USD per token
  output: number;
  cacheRead: number;
}

export class Ledger {
  records: LedgerRecord[] = [];
  constructor(private file: string, private prices: Config["prices"] = {}) {
    if (existsSync(file)) {
      this.records = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    }
  }

  add(r: Omit<LedgerRecord, "ts" | "costUsd" | "model"> & { spec: ModelSpec }): LedgerRecord {
    const { spec, ...rest } = r;
    const model = formatSpec(spec);
    let cost = r.usage.costUsd;
    const table = this.priceFor(spec.model);
    if (!cost && table) cost = priceUsage(r.usage, table);
    const rec: LedgerRecord = { ts: new Date().toISOString(), ...rest, model, costUsd: cost };
    this.records.push(rec);
    appendFileSync(this.file, JSON.stringify(rec) + "\n");
    return rec;
  }

  totalCost(): number {
    return this.records.reduce((s, r) => s + r.costUsd, 0);
  }

  /**
   * USD/token rates for a model: the config `prices:` table first, then the list price from pi's
   * catalog (so Codex calls, which report no cost, still get priced). Only used when the harness
   * itself reported $0.
   */
  private priceFor(model: string): Rates | undefined {
    const p = this.prices[model] ?? this.prices[model.split("/").slice(1).join("/")] ?? referencePrice(model);
    if (!p) return undefined;
    return { input: p.input / 1e6, output: p.output / 1e6, cacheRead: (p.cacheRead ?? p.input * 0.1) / 1e6 };
  }

  /** Per-token rates for a model: config table first, else derived from harness-reported split costs. */
  ratesFor(spec: string): Rates | undefined {
    const modelId = spec.split(":").slice(1).join(":").replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "");
    const table = this.priceFor(modelId);
    if (table) return table;
    const recs = this.records.filter((r) => sameModel(r.model, spec));
    const u = recs.reduce((a, r) => addUsage(a, r.usage), emptyUsage());
    if (u.costInput === undefined || u.costOutput === undefined || !u.input || !u.output) return undefined;
    const input = u.costInput / u.input;
    return {
      input,
      output: u.costOutput / u.output,
      cacheRead: u.cacheRead && u.costCacheRead !== undefined ? u.costCacheRead / u.cacheRead : input * 0.1,
    };
  }
}

export function priceUsage(u: Usage, r: Rates): number {
  return u.input * r.input + u.output * r.output + u.cacheRead * r.cacheRead;
}

const fmtTok = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n));
const fmtUsd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "$" + n.toFixed(4) : "$" + n.toFixed(3));

export function formatReport(records: LedgerRecord[], plannerSpec: string, ledger?: Ledger): string {
  const groups = new Map<string, { n: number; u: Usage; cost: number; model: string; phase: string; ms: number }>();
  for (const r of records) {
    const key = `${r.phase}|${r.model}`;
    const g = groups.get(key) ?? { n: 0, u: emptyUsage(), cost: 0, model: r.model, phase: r.phase, ms: 0 };
    g.n++;
    g.u = addUsage(g.u, r.usage);
    g.cost += r.costUsd;
    g.ms += r.durationMs;
    groups.set(key, g);
  }
  const rows = [["phase", "model", "calls", "input", "cache-read", "output", "cost", "time"]];
  let total = emptyUsage();
  let totalCost = 0;
  let totalMs = 0;
  for (const g of groups.values()) {
    rows.push([g.phase, g.model, String(g.n), fmtTok(g.u.input), fmtTok(g.u.cacheRead), fmtTok(g.u.output), fmtUsd(g.cost), `${Math.round(g.ms / 1000)}s`]);
    total = addUsage(total, g.u);
    totalCost += g.cost;
    totalMs += g.ms;
  }
  rows.push(["TOTAL", "", String(records.length), fmtTok(total.input), fmtTok(total.cacheRead), fmtTok(total.output), fmtUsd(totalCost), `${Math.round(totalMs / 1000)}s`]);
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const lines = rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join("  "));
  lines.splice(1, 0, widths.map((w) => "─".repeat(w)).join("  "));
  lines.splice(lines.length - 1, 0, widths.map((w) => "─".repeat(w)).join("  "));

  // Rough "strong model did the execution itself" estimate.
  const rates = ledger?.ratesFor(plannerSpec);
  const execUsage = records
    .filter((r) => r.phase === "execute" && !sameModel(r.model, plannerSpec))
    .reduce((a, r) => addUsage(a, r.usage), emptyUsage());
  if (rates && execUsage.input + execUsage.output > 0) {
    const est = priceUsage(execUsage, rates);
    const pct = est > 0 ? Math.round((1 - totalCost / est) * 100) : 0;
    lines.push("");
    lines.push(
      `Rough estimate if the planner model had done the execution itself: ${fmtUsd(est)} ` +
        `(${pct >= 0 ? pct + "% saved" : -pct + "% MORE spent"}). Same transcript size assumed; use \`silica bench\` for real comparisons.`,
    );
  } else if (execUsage.input + execUsage.output > 0) {
    const plannerUsed = records.some((r) => sameModel(r.model, plannerSpec));
    lines.push("");
    lines.push(
      plannerUsed
        ? "Savings estimate unavailable: the planner's harness doesn't report a cost split. Add a `prices:` entry for it in config."
        : "Planner not called (trivial route). Add a `prices:` entry for the planner model in config to see a savings estimate.",
    );
  }
  return lines.join("\n");
}
