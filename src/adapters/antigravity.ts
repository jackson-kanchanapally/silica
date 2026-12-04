import type { RunEvent, RunRequest, Thinking } from "../types.js";
import { commonFatal, summarize, useStdin, type Adapter, type ParseState } from "./runner.js";

/**
 * Google Antigravity CLI (`agy`) adapter. Verified against agy 1.5.22, print mode with
 * `--output-format stream-json`:
 *   {"event":"init","init":{"model","cwd","tools"}}
 *   {"event":"step_update","step_update":{"step_index","state":"ACTIVE"|"DONE",
 *      "step_type":"user_input"|"agent_response"|"tool"|..., "text_delta"?, "tool_name"?, "tool_info"?,
 *      "usage"? (on DONE agent_response: per-step, not cumulative)}}
 *   {"event":"result","result":{"status":"SUCCESS"|"ERROR"|"CANCELED"|..., "response", "error"?, "usage"}}
 * Per-step usage sums exactly to the result's totals, so only steps are counted (partial counts
 * survive a kill). `input_tokens` excludes cache reads; `output_tokens` includes thinking.
 */
const EFFORT: Record<Thinking, string> = {
  off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
};

export const antigravityAdapter: Adapter = {
  id: "antigravity",
  binary: "agy",

  build(req: RunRequest) {
    const args = ["--output-format", "stream-json", "--model", req.spec.model];
    if (req.spec.thinking) args.push("--effort", EFFORT[req.spec.thinking]);
    // Plan mode answers without running tools (verified): right for Silica's tool-less phases.
    // Edit phases use the account's default mode (auto mode isn't available on every account).
    if (req.tools === "none") args.push("--mode", "plan");
    if (req.lean) args.push("--disable-slash-commands");
    const prompt = req.systemAppend ? `${req.systemAppend}\n\n---\n\n${req.prompt}` : req.prompt;
    if (useStdin(prompt)) {
      // `-p` only takes its prompt as an argument; big prompts go as one stream-json message.
      args.push("--input-format", "stream-json");
      return { cmd: "agy", args, stdin: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n" };
    }
    args.push(`--print=${prompt}`); // `=` form: a prompt starting with "-" can't be taken for a flag
    return { cmd: "agy", args };
  },

  parse(line: unknown, state: ParseState): RunEvent[] {
    const e = line as Record<string, any>;
    if (e.event === "step_update") {
      const s = e.step_update ?? {};
      const out: RunEvent[] = [];
      if (s.step_type === "tool" && s.state === "ACTIVE") {
        out.push({ type: "tool", name: String(s.tool_name ?? s.tool_info?.name ?? "tool"), summary: summarize(s.tool_info?.parameters ?? "") });
      }
      if (s.step_type === "agent_response") {
        const buf = (state.agyText ??= {}) as Record<string, string>;
        if (typeof s.text_delta === "string") buf[s.step_index] = (buf[s.step_index] ?? "") + s.text_delta;
        if (s.state === "DONE") {
          const text = buf[s.step_index] ?? "";
          if (text.trim()) {
            out.push({ type: "text", text });
            state.agyGotText = true;
          }
          if (s.usage) {
            const u = s.usage;
            out.push({
              type: "usage",
              usage: {
                input: u.input_tokens ?? 0,
                output: u.output_tokens ?? 0,
                cacheRead: u.cache_read_tokens ?? 0,
                cacheWrite: 0,
                costUsd: 0, // subscription quota; priced only if a `prices:` entry exists
              },
            });
          }
        }
      }
      return out;
    }
    if (e.event === "result") {
      const r = e.result ?? {};
      const out: RunEvent[] = [];
      if (r.status && r.status !== "SUCCESS") {
        out.push({ type: "error", text: String(r.error || `Antigravity run ended with status ${r.status}`) });
      } else if (!state.agyGotText && typeof r.response === "string" && r.response.trim()) {
        out.push({ type: "text", text: r.response }); // no streamed text seen: fall back to the envelope
      }
      return out;
    }
    return [];
  },

  finalText(state) {
    return state.textsSinceLastTool.join("").trim() || state.texts.at(-1)?.trim() || "";
  },

  fatal(stderr: string) {
    return commonFatal(stderr) ?? (/authentication required|not (logged|signed) in/i.test(stderr) ? stderr.trim().slice(0, 200) : undefined);
  },
};
