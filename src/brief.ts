import { sameModel } from "./config.js";
import type { LedgerRecord } from "./ledger.js";
import type { RunMeta } from "./runs.js";
import type { Plan, TaskSpec } from "./schemas.js";

/**
 * `--brief` output: what an agent (Codex, Antigravity) needs to relay to its user, and nothing
 * else. When Silica is launched from another agent's chat, that agent's (strong, expensive) model
 * reads everything Silica prints; the full progress log would spend the tokens Silica saves.
 */

const k = (n: number) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
const usd = (n: number) => "$" + n.toFixed(4);

export function costLine(records: Pick<LedgerRecord, "model" | "usage" | "costUsd">[], plannerSpec: string): string {
  const tok = (r: (typeof records)[number]) => r.usage.input + r.usage.cacheRead + r.usage.output;
  const strong = records.filter((r) => sameModel(r.model, plannerSpec));
  const cheap = records.filter((r) => !sameModel(r.model, plannerSpec));
  const cost = records.reduce((s, r) => s + r.costUsd, 0);
  const sum = (rs: typeof records) => rs.reduce((s, r) => s + tok(r), 0);
  return `${cost ? usd(cost) + " (list-price estimate)" : "cost not reported by the harness"} · strong model ${k(sum(strong))} tokens · cheap model ${k(sum(cheap))} tokens`;
}

export function formatBriefPlan(
  meta: Pick<RunMeta, "id">, spec: TaskSpec, plan: Plan, records: Pick<LedgerRecord, "model" | "usage" | "costUsd">[], plannerSpec: string,
): string {
  const lines = [`SILICA PLAN ${meta.id} (route: ${spec.route})`, `goal: ${spec.goal}`];
  if (spec.assumptions.length) lines.push("assumptions:", ...spec.assumptions.map((a) => `- ${a}`));
  lines.push("steps:");
  plan.steps.forEach((s, i) => {
    const files = [...s.files.create.map((f) => "+" + f), ...s.files.modify.map((f) => "~" + f)].join(" ");
    lines.push(`${i + 1}. ${s.title}${files ? `  [${files}]` : ""}${s.verify.length ? `  verify: ${s.verify.join(" && ")}` : ""}`);
  });
  if (plan.risks.length) lines.push("risks:", ...plan.risks.map((r) => `- ${r}`));
  lines.push(
    `planning cost: ${costLine(records, plannerSpec)}`,
    `execute: silica exec ${meta.id} --yes --brief`,
    "discard: nothing to undo (no files were changed)",
  );
  return lines.join("\n");
}

export interface BriefResult {
  meta: Pick<RunMeta, "id" | "status" | "branch" | "baseBranch" | "base" | "note">;
  ok: boolean;
  error?: string;
  records: Pick<LedgerRecord, "model" | "usage" | "costUsd">[];
  plannerSpec: string;
  diffStat?: string;   // `git diff --stat` of the run's branch against where it started
  verify: string[];    // the commands that verified the result
  failures?: string[]; // failure-<step>.json files, if any
  /** Which command produced this: a failed `plan` has no plan to execute, so it can't suggest `exec`. */
  stage?: "plan" | "exec";
}

export function formatBriefResult(r: BriefResult): string {
  const status = r.ok ? "done" : r.meta.status === "budget-exceeded" ? "budget-exceeded" : "failed";
  const lines = [`SILICA RESULT: ${status}`, `run: ${r.meta.id}`];
  if (r.error) lines.push(`error: ${r.error.split("\n")[0]!.slice(0, 300)}`);
  if (r.meta.branch) lines.push(`branch: ${r.meta.branch} (started from ${r.meta.baseBranch ?? r.meta.base?.slice(0, 12) ?? "?"})`);
  if (r.diffStat?.trim()) lines.push("changed:", ...r.diffStat.trim().split("\n").map((l) => "  " + l.trim()));
  else if (r.ok) lines.push("changed: (no file changes)");
  if (r.ok) lines.push(`tests: ${r.verify.length ? "passed (" + r.verify.join(" && ") + ")" : "no test command configured"}`);
  if (r.failures?.length) lines.push(`failure details: ${r.failures.join(", ")}`);
  lines.push(`cost: ${costLine(r.records, r.plannerSpec)}`);
  if (r.meta.branch) {
    const base = r.meta.baseBranch ?? r.meta.base?.slice(0, 12);
    lines.push(`review: git diff ${base}...${r.meta.branch}`);
    if (r.meta.baseBranch) lines.push(`keep: git checkout ${r.meta.baseBranch} && git merge ${r.meta.branch}`);
    lines.push(`discard: silica undo ${r.meta.id} --yes`);
  }
  if (!r.ok) {
    lines.push(r.stage === "plan"
      ? "retry after fixing: run the same request again (no plan was saved)"
      : `retry after fixing: silica exec ${r.meta.id} --yes --brief`);
  }
  return lines.join("\n");
}
