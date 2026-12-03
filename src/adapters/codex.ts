import type { RunEvent, RunRequest, Thinking } from "../types.js";
import { commonFatal, summarize, type Adapter, type ParseState } from "./runner.js";

/**
 * Codex CLI adapter. EXPERIMENTAL: built from the official non-interactive docs
 * (https://developers.openai.com/codex/noninteractive), not yet verified against a local install.
 * `codex exec --json` emits JSONL: item.* events (agent_message, command_execution, file_change)
 * and turn.completed with usage {input_tokens, cached_input_tokens, output_tokens}.
 */
const EFFORT: Record<Thinking, string> = {
  off: "minimal", minimal: "minimal", low: "low", medium: "medium",
  high: "high", xhigh: "xhigh", max: "xhigh",
};

export const NO_TOOLS_NOTE =
  "Answer directly from the information in this prompt. Do not run commands or open files: everything you need is included.";

export const codexAdapter: Adapter = {
  id: "codex",
  binary: "codex",

  build(req: RunRequest) {
    const model = req.spec.model.replace(/^openai\//, "");
    const args = ["exec", "--json", "--skip-git-repo-check", "--model", model, "-C", req.cwd];
    if (req.spec.thinking) args.push("-c", `model_reasoning_effort="${EFFORT[req.spec.thinking]}"`);
    args.push("--sandbox", req.tools === "none" ? "read-only" : "workspace-write");
    // codex exec has no "no tools" switch: a read-only sandbox still lets the model explore the repo,
    // and at planner prices. Tell it everything it needs is already in the prompt.
    const noTools = req.tools === "none" ? NO_TOOLS_NOTE + "\n\n" : "";
    const prompt = noTools + (req.systemAppend ? `${req.systemAppend}\n\n---\n\n${req.prompt}` : req.prompt);
    args.push("--", prompt);
    return { cmd: "codex", args };
  },

  parse(line: unknown, _state: ParseState): RunEvent[] {
    const e = line as Record<string, any>;
    const item = e.item ?? {};
    if (e.type === "item.completed" && item.type === "agent_message" && item.text) {
      return [{ type: "text", text: String(item.text) }];
    }
    if (e.type === "item.started" && (item.type === "command_execution" || item.type === "file_change")) {
      return [{ type: "tool", name: item.type, summary: summarize(item.command ?? item.changes ?? "") }];
    }
    if (e.type === "turn.completed" && e.usage) {
      const u = e.usage;
      const cached = u.cached_input_tokens ?? 0;
      return [
        {
          type: "usage",
          usage: {
            input: Math.max(0, (u.input_tokens ?? 0) - cached),
            output: u.output_tokens ?? 0,
            cacheRead: cached,
            cacheWrite: 0,
            costUsd: 0, // codex does not report cost; priced via config table if provided
          },
        },
      ];
    }
    if (e.type === "error" || e.type === "turn.failed") {
      return [{ type: "error", text: summarize(e.message ?? e.error ?? e, 500) }];
    }
    return [];
  },

  finalText(state) {
    return state.texts.at(-1)?.trim() ?? "";
  },

  fatal: commonFatal,
};
