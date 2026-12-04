import type { RunEvent, RunRequest } from "../types.js";
import { commonFatal, summarize, useStdin, type Adapter, type ParseState } from "./runner.js";

/**
 * pi (pi-coding-agent) adapter.
 * Verified against pi 1.1.0: `pi -p --mode json` emits JSONL; assistant usage arrives on
 * `message_end` (role=assistant) and tool calls on `tool_execution_start`.
 */
export const piAdapter: Adapter = {
  id: "pi",
  binary: "pi",

  build(req: RunRequest) {
    const args = ["-p", "--mode", "json", "--no-session", "--model", req.spec.model];
    if (req.spec.thinking) args.push("--thinking", req.spec.thinking);
    if (req.systemAppend) args.push("--append-system-prompt", req.systemAppend);
    // Tool-less calls (planner, reviewer, polish, check) get everything they need in the prompt; the planner's
    // context pack already carries AGENTS.md/CLAUDE.md, so loading them again would be paid for twice.
    if (req.tools === "none") args.push("--no-tools", "--no-context-files");
    if (req.lean) args.push("--no-mcp", "--no-skills", "--no-prompt-templates");
    // `pi -p` reads the prompt from stdin when no message argument is given.
    if (useStdin(req.prompt)) return { cmd: "pi", args, stdin: req.prompt };
    args.push("--", req.prompt);
    return { cmd: "pi", args };
  },

  parse(line: unknown, _state: ParseState): RunEvent[] {
    const e = line as Record<string, any>;
    const out: RunEvent[] = [];
    if (e.type === "message_end" && e.message?.role === "assistant") {
      const m = e.message;
      const u = m.usage ?? {};
      out.push({
        type: "usage",
        usage: {
          input: u.input ?? 0,
          output: (u.output ?? 0) + (u.reasoning ?? 0),
          cacheRead: u.cacheRead ?? 0,
          cacheWrite: u.cacheWrite ?? 0,
          costUsd: u.cost?.total ?? 0,
          costInput: u.cost?.input,
          costOutput: u.cost?.output,
          costCacheRead: u.cost?.cacheRead,
        },
      });
      const text = (Array.isArray(m.content) ? m.content : [])
        .filter((c: any) => c?.type === "text" && typeof c.text === "string")
        .map((c: any) => c.text)
        .join("");
      if (text.trim()) out.push({ type: "text", text });
      if (m.stopReason === "error" && m.errorMessage) out.push({ type: "error", text: String(m.errorMessage) });
    } else if (e.type === "tool_execution_start") {
      out.push({ type: "tool", name: String(e.toolName), summary: summarize(e.args) });
    }
    return out;
  },

  finalText(state) {
    return state.textsSinceLastTool.join("\n").trim() || state.texts.at(-1) || "";
  },

  fatal: commonFatal,
};
