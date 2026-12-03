import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema, formatSpec, type Config } from "../config.js";
import { Pipeline, type ModelRunner } from "../pipeline.js";
import type { RunMeta } from "../runs.js";
import type { RunRequest, RunResult, Thinking, Usage } from "../types.js";

export type Kind = "polish" | "plan" | "answer" | "amend" | "check" | "execute" | "review" | "repair";

/** Identify which pipeline phase a prompt belongs to, from markers in the prompt templates. */
export function kindOf(req: RunRequest): Kind {
  const p = req.prompt;
  if (p.includes("was supposed to be a single JSON value")) return "repair";
  if (p.includes("DEVELOPER REQUEST:")) return "polish";
  if (p.includes("## Your task now: write the plan")) return "plan";
  if (p.includes("## Your task now: answer the executor's questions")) return "answer";
  if (p.includes("## Your task now: fix a failing step")) return "amend";
  if (p.includes("List only real blockers")) return "check";
  if (p.includes("# YOUR STEP")) return "execute";
  if (p.includes("You are the REVIEWER")) return "review";
  throw new Error("fake runner: unrecognized prompt:\n" + p.slice(0, 300));
}

export interface Call {
  kind: Kind;
  model: string;
  req: RunRequest;
}

export type Reply = string | Partial<RunResult>;
export type Handler = (call: Call, n: number) => Reply;

export function result(r: Reply, usage?: Partial<Usage>): RunResult {
  const base: RunResult = {
    finalText: "",
    usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, costUsd: 0.001, ...usage },
    toolCalls: 0,
    exitCode: 0,
    durationMs: 1,
  };
  return typeof r === "string" ? { ...base, finalText: r } : { ...base, ...r };
}

/**
 * A scripted stand-in for the LLM harnesses. `handlers[kind](call, n)` returns the reply for the
 * n-th call of that kind (0-based). Every call is recorded in `calls`.
 */
export class FakeLLM {
  calls: Call[] = [];
  private counts = new Map<Kind, number>();
  constructor(private handlers: Partial<Record<Kind, Handler>>, private usage?: Partial<Usage>) {}

  runner: ModelRunner = async (req) => {
    const kind = kindOf(req);
    const call: Call = { kind, model: formatSpec(req.spec), req };
    this.calls.push(call);
    const n = this.counts.get(kind) ?? 0;
    this.counts.set(kind, n + 1);
    const h = this.handlers[kind];
    if (!h) throw new Error(`fake runner: no handler for "${kind}"`);
    return result(h(call, n), this.usage);
  };

  kinds(): string[] {
    return this.calls.map((c) => c.kind);
  }
  /** "kind@model" for every call of the given kinds, for asserting the escalation order. */
  trace(...kinds: Kind[]): string[] {
    return this.calls.filter((c) => !kinds.length || kinds.includes(c.kind)).map((c) => `${c.kind}@${c.model.split("/")[1]}`);
  }
}

export const json = (v: unknown) => "```json\n" + JSON.stringify(v) + "\n```";

export function tempDir(prefix = "silica-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function testConfig(over: Record<string, unknown> = {}): Config {
  return ConfigSchema.parse({
    planner: "pi:test/strong:high",
    executor: "pi:test/cheap",
    policy: { approve_plan: false, final_review: "auto", executor_retries: 2 },
    budgets: { task_max_cost_usd: 100 },
    ...over,
  });
}

export function makePipeline(
  cwd: string, fake: FakeLLM, cfg: Config = testConfig(), levels: Thinking[] | undefined = undefined,
): Pipeline {
  const runDir = tempDir("silica-run-");
  const meta: RunMeta = {
    id: "20260101-000000-test", request: "test", status: "planning", createdAt: new Date().toISOString(),
    planner: formatSpec(cfg.planner), executor: formatSpec(cfg.executor),
  };
  // Never consult the real harness catalogs from tests.
  return new Pipeline(cwd, cfg, runDir, meta, { runner: fake.runner, levels: async () => levels });
}

export const spec = (over: Record<string, unknown> = {}) => ({
  goal: "Create the files", requirements: ["make a.txt"], acceptance: ["a.txt exists"],
  keywords: ["files"], route: "standard", ...over,
});

export const step = (id: string, file: string, over: Record<string, unknown> = {}) => ({
  id, title: `create ${file}`, instructions: `create ${file}`, verify: [`test -f ${file}`], difficulty: "medium", ...over,
});
