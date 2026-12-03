import type { RunEvent, RunRequest } from "../types.js";
import { commonFatal, summarize, useStdin, type Adapter, type ParseState } from "./runner.js";

/**
 * opencode adapter.
 * Verified against opencode 1.19.0: `opencode run --format json` emits JSONL with
 * `text`, `tool_use` and `step_finish` (carries tokens + cost) events.
 * Silica injects its own agents via OPENCODE_CONFIG_CONTENT so nothing is written to the repo.
 */
const AGENTS = {
  "silica-readonly": {
    mode: "primary",
    description: "Silica planner/reviewer: answers from the given context, no tools",
    permission: { edit: "deny", bash: "deny", webfetch: "deny" },
    tools: {
      write: false, edit: false, patch: false, bash: false, read: false, glob: false,
      grep: false, list: false, task: false, webfetch: false, todowrite: false, todoread: false,
    },
  },
  "silica-executor": {
    mode: "primary",
    description: "Silica executor: carries out one plan step",
    permission: { edit: "allow", bash: "allow", webfetch: "deny", doom_loop: "deny", external_directory: "deny" },
    tools: { task: false, webfetch: false },
  },
};

export function opencodeConfigContent(existing?: string): string {
  let base: Record<string, any> = {};
  if (existing) {
    try {
      base = JSON.parse(existing);
    } catch {}
  }
  return JSON.stringify({ ...base, agent: { ...(base.agent ?? {}), ...AGENTS } });
}

export const opencodeAdapter: Adapter = {
  id: "opencode",
  binary: "opencode",

  build(req: RunRequest) {
    const agent = req.tools === "none" ? "silica-readonly" : "silica-executor";
    // --print-logs at ERROR level lets us see provider failures, which opencode otherwise retries silently.
    const args = ["run", "--format", "json", "--print-logs", "--log-level", "ERROR", "-m", req.spec.model, "--agent", agent, "--dir", req.cwd];
    if (req.spec.thinking && req.spec.thinking !== "off") args.push("--variant", req.spec.thinking);
    if (req.lean) args.push("--pure");
    const prompt = req.systemAppend ? `${req.systemAppend}\n\n---\n\n${req.prompt}` : req.prompt;
    const env = { OPENCODE_CONFIG_CONTENT: opencodeConfigContent(process.env.OPENCODE_CONFIG_CONTENT) };
    // `opencode run` reads the message from stdin when it is piped (verified on 1.19.0).
    if (useStdin(prompt)) return { cmd: "opencode", args, env, stdin: prompt };
    args.push("--", prompt);
    return { cmd: "opencode", args, env };
  },

  parse(line: unknown, _state: ParseState): RunEvent[] {
    const e = line as Record<string, any>;
    const p = e.part ?? {};
    if (e.type === "text" && typeof p.text === "string" && p.text.trim()) {
      return [{ type: "text", text: p.text }];
    }
    if (e.type === "tool_use") {
      return [{ type: "tool", name: String(p.tool), summary: summarize(p.state?.input ?? "") }];
    }
    if (e.type === "step_finish") {
      const t = p.tokens ?? {};
      return [
        {
          type: "usage",
          usage: {
            input: t.input ?? 0,
            output: (t.output ?? 0) + (t.reasoning ?? 0),
            cacheRead: t.cache?.read ?? 0,
            cacheWrite: t.cache?.write ?? 0,
            costUsd: typeof p.cost === "number" ? p.cost : 0,
          },
        },
      ];
    }
    if (e.type === "error") {
      return [{ type: "error", text: summarize(e.error ?? e, 500) }];
    }
    return [];
  },

  finalText(state) {
    return state.textsSinceLastTool.join("\n").trim() || state.texts.at(-1) || "";
  },

  fatal(stderr: string) {
    const line = stderr.split("\n").find((l) => /level=ERROR/.test(l) && /stream error|APICallError|ProviderModelNotFound/.test(l));
    if (!line) return undefined;
    const msg = /error\.error="([^"]+)/.exec(line)?.[1] ?? line;
    return commonFatal(msg) ?? (/ProviderModelNotFound/.test(line) ? "model not found" : undefined);
  },
};
