import type { Plan, Step, TaskSpec } from "./schemas.js";

/**
 * Model-facing renderings of specs, steps and plans.
 *
 * Pretty-printed JSON is expensive and hard for small models to read: every code snippet in
 * "guidance" gets its quotes and newlines escaped, and empty defaults ("create": [], "depends_on": [])
 * are paid for on every turn of every executor run. These renderers emit compact Markdown instead,
 * skip empty fields and leave out bookkeeping the reader never needs (ids for ordering, routing
 * metadata, retrieval keywords). The output is deterministic, so prompt-cache prefixes stay stable.
 */

const list = (label: string, items: string[]): string =>
  items.length ? `${label}:\n${items.map((i) => `- ${i}`).join("\n")}` : "";

/** Join the non-empty string parts (falsy parts such as `0`, `false`, `""` are dropped). */
const join = (parts: unknown[]): string =>
  parts.filter((p): p is string => typeof p === "string" && p !== "").join("\n");

/** Task spec without routing/retrieval metadata (route, route_reason, keywords, open_questions). */
export function renderSpec(spec: TaskSpec): string {
  return join([
    `Goal: ${spec.goal}`,
    spec.context && `Context: ${spec.context}`,
    list("Requirements", spec.requirements),
    list("Non-goals", spec.non_goals),
    list("Acceptance", spec.acceptance),
    list("Assumptions", spec.assumptions),
    list("Clarifications", spec.clarifications.map((c) => `${c.q} → ${c.a}`)),
  ]);
}

/** Fence a block with a backtick run longer than any inside it, so embedded ``` can't break it. */
export function fence(body: string, lang = ""): string {
  const longest = Math.max(2, ...[...body.matchAll(/`{3,}/g)].map((m) => m[0].length));
  const f = "`".repeat(longest + 1);
  return `${f}${lang}\n${body.replace(/\s+$/, "")}\n${f}`;
}

/** One step as compact Markdown: what the executor (or a reader of the plan) needs, nothing else. */
export function renderStep(step: Step, heading = "##", forExecutor = false): string {
  const { create, modify, read } = step.files;
  const files = [
    create.length && `create ${create.join(", ")}`,
    modify.length && `modify ${modify.join(", ")}`,
    read.length && `read ${read.join(", ")}`,
  ].filter(Boolean);
  return join([
    `${heading} ${step.id}: ${step.title}`,
    files.length && `Files: ${files.join("; ")}`,
    !forExecutor && step.depends_on.length && `After: ${step.depends_on.join(", ")}`,
    !forExecutor && step.difficulty !== "low" && `Difficulty: ${step.difficulty}`,
    step.instructions.trim(),
    step.guidance.trim() && `Guidance:\n${fence(step.guidance.trim())}`,
    list("Constraints", step.constraints),
    list("Acceptance", step.acceptance),
    step.verify.length && `Verify (must exit 0):\n${step.verify.map((v) => `- \`${v}\``).join("\n")}`,
    list("Clarifications from the planner", step.notes),
  ]);
}

export function renderPlan(plan: Plan): string {
  return [
    `Summary: ${plan.summary}`,
    ...plan.steps.map((s) => renderStep(s, "###")),
    plan.final_verify.length ? `Final verify: ${plan.final_verify.map((v) => `\`${v}\``).join(", ")}` : "",
  ].filter(Boolean).join("\n\n");
}

/** Compact JSON without empty strings/arrays/objects (schema defaults restore them on parse). */
export function compactJson(v: unknown): string {
  return JSON.stringify(v, (k, x) => {
    if (k === "") return x;
    if (x === ""|| (Array.isArray(x) && x.length === 0)) return undefined;
    if (x && typeof x === "object" && !Array.isArray(x) && Object.values(x).every((y) => y === "" || (Array.isArray(y) && !y.length))) {
      return undefined;
    }
    return x;
  });
}
