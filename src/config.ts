import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { HarnessId, ModelSpec, Thinking } from "./types.js";

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const HARNESSES = ["pi", "opencode", "codex"] as const;

const ModelSpecSchema = z.object({
  harness: z.enum(HARNESSES),
  model: z.string().min(1),
  thinking: z.enum(THINKING).optional(),
});

/** Accepts either an object or the compact "harness:provider/model[:thinking]" string. */
const RoleSchema = z.union([
  ModelSpecSchema,
  z.string().transform((s, ctx) => {
    try {
      return parseModelSpec(s);
    } catch (e) {
      ctx.addIssue({ code: "custom", message: (e as Error).message });
      return z.NEVER;
    }
  }),
]);

const PriceSchema = z.object({
  input: z.number(), // USD per 1M tokens
  output: z.number(),
  cacheRead: z.number().optional(),
});

export const ConfigSchema = z.object({
  planner: RoleSchema,
  executor: RoleSchema,
  mid: RoleSchema.optional(),
  reviewer: RoleSchema.optional(),
  budgets: z
    .object({
      context_pack_tokens: z.number().default(20000),
      step_max_tool_calls: z.number().default(40),
      step_timeout_min: z.number().default(10),
      planner_timeout_min: z.number().default(10),
      task_max_cost_usd: z.number().default(5),
    })
    .prefault({}),
  policy: z
    .object({
      approve_plan: z.boolean().default(true),
      executability_check: z.boolean().default(true),
      /**
       * Thinking level for the executor model's small structured calls (polish, executability check, JSON repair).
       * Reasoning tokens are billed as output, and these calls rarely gain from them. "inherit" keeps the role's level.
       */
      helper_thinking: z.enum([...THINKING, "inherit"]).default("off"),
      /** Cap on the planner's thinking when it answers the executor's questions about its own plan. */
      answer_thinking: z.enum([...THINKING, "inherit"]).default("low"),
      final_review: z.enum(["auto", "always", "never"]).default("auto"),
      executor_retries: z.number().default(2),
      lean_executor: z.boolean().default(true),
      git_branch: z.boolean().default(true),
      checkpoint_commits: z.boolean().default(true),
      require_clean_tree: z.boolean().default(true),
    })
    .prefault({}),
  verify: z.array(z.string()).default([]),
  /**
   * Fast check (typecheck/build) run after any step whose plan gave no verify commands.
   * Auto-detected when unset; [] disables it. Dropped for the run if it already fails before any change.
   */
  step_verify: z.array(z.string()).optional(),
  /** Optional price table (USD / 1M tokens) for models whose harness doesn't report cost. */
  prices: z.record(z.string(), PriceSchema).default({}),
});
export type Config = z.infer<typeof ConfigSchema>;

export function parseModelSpec(s: string): ModelSpec {
  const parts = s.split(":");
  const harness = parts[0] as HarnessId;
  if (!HARNESSES.includes(harness as any)) {
    throw new Error(`"${s}": harness must be one of ${HARNESSES.join(", ")} (format harness:provider/model[:thinking])`);
  }
  let thinking: Thinking | undefined;
  let modelParts = parts.slice(1);
  const last = modelParts.at(-1);
  if (modelParts.length > 1 && last && (THINKING as readonly string[]).includes(last)) {
    thinking = last as Thinking;
    modelParts = modelParts.slice(0, -1);
  }
  const model = modelParts.join(":");
  if (!model) throw new Error(`"${s}": missing model`);
  return { harness, model, ...(thinking ? { thinking } : {}) };
}

export function formatSpec(s: ModelSpec): string {
  return `${s.harness}:${s.model}${s.thinking ? ":" + s.thinking : ""}`;
}

export function configPaths(cwd: string): string[] {
  return [join(homedir(), ".config", "silica", "config.yaml"), join(cwd, ".silica", "config.yaml")];
}

function deepMerge(a: any, b: any): any {
  if (Array.isArray(a) || Array.isArray(b) || typeof a !== "object" || typeof b !== "object" || !a || !b) {
    return b === undefined ? a : b;
  }
  const out = { ...a };
  for (const k of Object.keys(b)) out[k] = deepMerge(a[k], b[k]);
  return out;
}

export interface Overrides {
  planner?: string;
  executor?: string;
  mid?: string;
  yes?: boolean;
  noReview?: boolean;
  noCheck?: boolean;
}

export function loadConfig(cwd: string, o: Overrides = {}): Config {
  let raw: any = {};
  for (const p of configPaths(cwd)) {
    if (existsSync(p)) raw = deepMerge(raw, YAML.parse(readFileSync(p, "utf8")) ?? {});
  }
  if (o.planner) raw.planner = o.planner;
  if (o.executor) raw.executor = o.executor;
  if (o.mid) raw.mid = o.mid;
  if (!raw.planner || !raw.executor) {
    throw new Error(
      "No planner/executor configured. Run `silica init --planner <spec> --executor <spec>` " +
        "or pass --planner/--executor (format harness:provider/model[:thinking]).",
    );
  }
  const res = ConfigSchema.safeParse(raw);
  if (!res.success) {
    throw new Error(
      "Invalid config: " + res.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  }
  const cfg = res.data;
  if (o.yes) cfg.policy.approve_plan = false;
  if (o.noReview) cfg.policy.final_review = "never";
  if (o.noCheck) cfg.policy.executability_check = false;
  return cfg;
}

/**
 * The spec with its thinking level capped at `cap` (never raised). A spec with no explicit level gets `cap`,
 * since the harness default may reason more than the call needs.
 */
export function capThinking(spec: ModelSpec, cap: Thinking | "inherit"): ModelSpec {
  if (cap === "inherit") return spec;
  const level = spec.thinking && THINKING.indexOf(spec.thinking) < THINKING.indexOf(cap) ? spec.thinking : cap;
  return { ...spec, thinking: level };
}

export function reviewerOf(cfg: Config): ModelSpec {
  return cfg.reviewer ?? cfg.planner;
}
