export type HarnessId = "pi" | "opencode" | "codex" | "antigravity";
export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ToolMode = "none" | "edit";
export type Role = "planner" | "executor" | "mid" | "reviewer";
export type Phase = "polish" | "plan" | "check" | "execute" | "amend" | "review";

/** Which harness + model plays a role. */
export interface ModelSpec {
  harness: HarnessId;
  model: string; // "provider/model"
  thinking?: Thinking;
}

export interface Usage {
  input: number; // uncached input tokens
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number; // as reported by the harness (0 if unknown/subscription)
  /** Split cost when the harness reports it (pi does); used to derive per-token rates. */
  costInput?: number;
  costOutput?: number;
  costCacheRead?: number;
}

export interface RunRequest {
  prompt: string;
  systemAppend?: string;
  spec: ModelSpec;
  cwd: string;
  tools: ToolMode;
  /** Kill the run after this many tool calls (runaway-loop guard). */
  maxToolCalls?: number;
  /** Kill the run if the harness prints nothing for this long (provider stall). */
  idleTimeoutMs?: number;
  timeoutMs: number;
  /** Disable MCP/skills etc. in the harness to shrink per-turn overhead. */
  lean?: boolean;
}

export type RunEvent =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; summary: string }
  | { type: "usage"; usage: Usage }
  | { type: "stderr"; text: string }
  /** Provider/model error reported inside the event stream (harness may still exit 0). */
  | { type: "error"; text: string };

export interface RunResult {
  finalText: string;
  usage: Usage;
  toolCalls: number;
  exitCode: number;
  killedReason?: "timeout" | "tool-budget" | "fatal" | "stalled";
  fatalError?: string;
  /** Last in-stream error, if any. */
  error?: string;
  durationMs: number;
}

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  const add = (x?: number, y?: number) =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    costUsd: a.costUsd + b.costUsd,
    costInput: add(a.costInput, b.costInput),
    costOutput: add(a.costOutput, b.costOutput),
    costCacheRead: add(a.costCacheRead, b.costCacheRead),
  };
}
