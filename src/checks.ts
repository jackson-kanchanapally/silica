import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plan, Step } from "./schemas.js";
import { isDangerous } from "./verify.js";

/**
 * Deterministic checks that catch planner and executor mistakes without spending model tokens.
 *
 * A wrong file path or a verify command that can never pass doesn't fail until the executor has
 * tried the step several times, and each attempt and the planner's rewrite cost tokens. Catching these
 * before execution is both cheaper and more accurate.
 */

const baseOf = (f: string) => f.slice(f.lastIndexOf("/") + 1);
const norm = (p: string) => p.trim().replace(/\\/g, "/").replace(/^\.\//, "");

/** Scripts a package-manager command needs that package.json doesn't define. */
export function missingScripts(cmd: string, scripts: Record<string, string> | undefined): string[] {
  if (!scripts) return [];
  const missing: string[] = [];
  for (const seg of cmd.split(/&&|\|\||;/)) {
    const s = seg.trim();
    const run = /^(?:npm|pnpm|yarn|bun)\s+run(?:\s+-s|\s+--silent)?\s+([\w:.-]+)/.exec(s);
    const builtin = /^(?:npm|pnpm|yarn|bun)\s+(test|t)\b/.exec(s);
    const name = run?.[1] ?? (builtin ? "test" : undefined);
    if (name && !scripts[name]) missing.push(name);
  }
  return missing;
}

function readScripts(cwd: string): Record<string, string> | undefined {
  const p = join(cwd, "package.json");
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, "utf8")).scripts ?? {};
  } catch {
    return undefined;
  }
}

/**
 * Check the plan against the repository and repair what can be repaired deterministically:
 * - a modify/read path that doesn't exist but matches exactly one file by name is corrected;
 * - a "create" path that already exists moves to "modify";
 * - verify commands that can never pass (missing npm script) or look destructive are dropped
 *   (the step then falls back to the fast check);
 * - anything else unresolved becomes a note to the executor instead of a silent wrong guess.
 * Mutates the plan; returns human-readable warnings. Idempotent.
 */
export function validatePlan(plan: Plan, cwd: string, files: string[]): string[] {
  const warnings: string[] = [];
  const all = new Set(files.map(norm));
  const byBase = new Map<string, string[]>();
  for (const f of all) byBase.set(baseOf(f), [...(byBase.get(baseOf(f)) ?? []), f]);
  const exists = (p: string) => all.has(p) || [...all].some((f) => f.startsWith(p.replace(/\/$/, "") + "/"));
  const scripts = readScripts(cwd);

  const fixCmds = (cmds: string[], where: string): string[] =>
    cmds.filter((c) => {
      if (isDangerous(c)) {
        warnings.push(`${where}: dropped destructive verify command \`${c}\``);
        return false;
      }
      const miss = missingScripts(c, scripts);
      if (miss.length) {
        warnings.push(`${where}: dropped \`${c}\` (no "${miss.join('", "')}" script in package.json)`);
        return false;
      }
      return true;
    });

  for (const step of plan.steps) {
    const where = `step ${step.id}`;
    // Files created by earlier steps exist by the time this step runs (steps are in dependency order).
    const createdEarlier = (p: string) => plan.steps.slice(0, plan.steps.indexOf(step)).some((s) => s.files.create.includes(p));
    for (const kind of ["modify", "read"] as const) {
      step.files[kind] = step.files[kind].map((raw) => {
        const p = norm(raw);
        if (exists(p) || createdEarlier(p)) return p;
        const candidates = byBase.get(baseOf(p)) ?? [];
        if (candidates.length === 1) {
          warnings.push(`${where}: "${p}" not found, using "${candidates[0]}"`);
          return candidates[0]!;
        }
        const note = `"${p}" (listed to ${kind}) does not exist in the repository. Find the right file before ${kind === "modify" ? "editing" : "relying on it"}${candidates.length ? `: candidates ${candidates.slice(0, 5).join(", ")}` : ""}.`;
        if (!step.notes.includes(note)) step.notes.push(note);
        warnings.push(`${where}: "${p}" not found`);
        return p;
      });
    }
    const stillCreate: string[] = [];
    for (const raw of step.files.create) {
      const p = norm(raw);
      if (all.has(p)) {
        warnings.push(`${where}: "${p}" already exists, so it is modified rather than created`);
        if (!step.files.modify.includes(p)) step.files.modify.push(p);
      } else stillCreate.push(p);
    }
    step.files.create = stillCreate;
    step.verify = fixCmds(step.verify, where);
  }
  plan.final_verify = fixCmds(plan.final_verify, "final verify");
  return warnings;
}

/**
 * Why a step the executor reported as finished is not actually done, or undefined if it looks done.
 * Applies only to steps that name files to create or modify.
 */
export function completionProblem(
  step: Step,
  ctx: { changed: boolean | undefined; exists: (path: string) => boolean },
): string | undefined {
  const edits = step.files.create.length + step.files.modify.length;
  if (!edits) return undefined;
  const missing = step.files.create.filter((f) => !ctx.exists(f));
  if (missing.length) return `These files were supposed to be created but do not exist: ${missing.join(", ")}. Create them as the step describes.`;
  if (ctx.changed === false) return "No files were changed, but this step requires edits. Make the change the step describes.";
  return undefined;
}
