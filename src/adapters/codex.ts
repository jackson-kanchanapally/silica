import type { RunEvent, RunRequest, Thinking } from "../types.js";
import { commonFatal, summarize, useStdin, type Adapter, type ParseState } from "./runner.js";

/**
 * Codex CLI adapter. Verified against codex-cli 0.173.0 (`codex exec --json`, ChatGPT login):
 *   {"type":"item.started"|"item.completed","item":{"type":"command_execution"|"file_change"|"agent_message",...}}
 *   {"type":"turn.completed","usage":{"input_tokens","cached_input_tokens","output_tokens","reasoning_output_tokens"}}
 *   {"type":"error","message"} / {"type":"turn.failed","error":{"message"}}   (exit 1)
 * `input_tokens` includes the cached part; `output_tokens` includes reasoning (OpenAI convention).
 */
const EFFORT: Record<Thinking, string> = {
  // codex accepts low|medium|high|xhigh|max (no "minimal"/"off")
  off: "low", minimal: "low", low: "low", medium: "medium",
  high: "high", xhigh: "xhigh", max: "max",
};

export const codexAdapter: Adapter = {
  id: "codex",
  binary: "codex",

  build(req: RunRequest) {
    const model = req.spec.model.replace(/^openai\//, "");
    // --ephemeral: don't fill the user's Codex session history with Silica's runs.
    const args = ["exec", "--json", "--skip-git-repo-check", "--ephemeral", "--model", model, "-C", req.cwd];
    if (req.spec.thinking) args.push("-c", `model_reasoning_effort="${EFFORT[req.spec.thinking]}"`);
    args.push("--sandbox", req.tools === "none" ? "read-only" : "workspace-write");
    // codex exec has no "no tools" switch (a read-only sandbox still lets it explore): tool-less prompts
    // arrive with NO_TOOLS_NOTE already prefixed by the pipeline.
    const prompt = req.systemAppend ? `${req.systemAppend}\n\n---\n\n${req.prompt}` : req.prompt;
    // `codex exec -` reads the prompt from stdin (verified).
    if (useStdin(prompt)) return { cmd: "codex", args: [...args, "-"], stdin: prompt };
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
            cacheWrite: u.cache_write_input_tokens ?? 0,
            costUsd: 0, // codex doesn't report cost; Silica prices it from other catalogs or `prices:`
          },
        },
      ];
    }
    if (e.type === "error" || e.type === "turn.failed") {
      return [{ type: "error", text: String(e.message ?? e.error?.message ?? summarize(e, 500)) }];
    }
    // item.completed {type:"error"} is a warning (e.g. "model metadata not found"), not a failure.
    return [];
  },

  finalText(state) {
    return state.texts.at(-1)?.trim() ?? "";
  },

  fatal: commonFatal,
};
