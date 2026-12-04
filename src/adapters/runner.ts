import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { addUsage, emptyUsage, type RunEvent, type RunRequest, type RunResult } from "../types.js";
import { killTree, resolveCommand } from "./spawn.js";

export interface Command {
  cmd: string;
  args: string[];
  env?: Record<string, string>;
  /** Sent on stdin, then closed (prompts too long or too awkward for a command line). */
  stdin?: string;
}

/** Each harness adapter = how to build the command + how to read its JSONL stream. */
export interface Adapter {
  id: string;
  binary: string;
  build(req: RunRequest): Command;
  /** Turn one parsed JSON line into zero or more normalized events. */
  parse(line: unknown, state: ParseState): RunEvent[];
  /** Pick the final answer text once the stream ends. */
  finalText(state: ParseState): string;
  /** Recognize unrecoverable errors on stderr (quota, auth, unknown model) so we fail fast. */
  fatal?(stderr: string): string | undefined;
}

/** Provider errors that retrying will never fix. */
export function commonFatal(s: string): string | undefined {
  const m =
    /(usage limit reached|quota|insufficient[_ ]credit|billing|payment required|invalid api key|unauthorized|authentication|\b401\b|\b403\b|model not found|unknown model|no such model|model is not supported|not supported when using)[^\n"]{0,200}/i.exec(s);
  return m ? m[0].trim() : undefined;
}

export interface ParseState {
  texts: string[];          // assistant text blocks, in order
  textsSinceLastTool: string[];
  [k: string]: unknown;
}

export type EventSink = (e: RunEvent) => void;

/** Children run in their own process group, so Ctrl-C must be forwarded explicitly. */
const active = new Set<number>();
let sigintInstalled = false;
function installSigint() {
  if (sigintInstalled) return;
  sigintInstalled = true;
  process.on("SIGINT", () => {
    for (const pid of active) killTree(pid, "SIGKILL");
    process.stderr.write("\n[silica] interrupted\n");
    process.exit(130);
  });
}

export async function runAdapter(
  adapter: Adapter,
  req: RunRequest,
  onEvent: EventSink = () => {},
): Promise<RunResult> {
  const { cmd, args, env, stdin } = adapter.build(req);
  const started = Date.now();
  const resolved = resolveCommand(cmd, args);
  if (!resolved) {
    return {
      finalText: "", usage: emptyUsage(), toolCalls: 0, exitCode: 127, durationMs: 0,
      fatalError: `${cmd} not found on PATH`,
    };
  }
  const child = spawn(resolved.file, resolved.args, {
    cwd: req.cwd,
    env: { ...process.env, ...env },
    stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    detached: process.platform !== "win32", // own process group (POSIX) so the whole tree can be killed
    windowsHide: true,
  });
  if (stdin !== undefined) {
    child.stdin!.on("error", () => {}); // the child may exit before reading everything
    child.stdin!.end(stdin);
  }
  installSigint();
  if (child.pid) active.add(child.pid);

  const state: ParseState = { texts: [], textsSinceLastTool: [] };
  let usage = emptyUsage();
  let toolCalls = 0;
  let killedReason: RunResult["killedReason"];
  const stderrTail: string[] = [];
  let fatalError: string | undefined;

  const kill = (reason: NonNullable<RunResult["killedReason"]>) => {
    if (killedReason) return;
    killedReason = reason;
    if (child.pid) killTree(child.pid, "SIGTERM");
    setTimeout(() => child.pid && killTree(child.pid, "SIGKILL"), 5000).unref();
  };
  const timer = setTimeout(() => kill("timeout"), req.timeoutMs);

  let lastError: string | undefined;
  const handle = (e: RunEvent) => {
    if (e.type === "usage") usage = addUsage(usage, e.usage);
    if (e.type === "error") {
      lastError = e.text;
      if (!fatalError && (adapter.fatal?.(e.text) ?? commonFatal(e.text))) {
        fatalError = e.text;
        kill("fatal");
      }
    }
    if (e.type === "tool") {
      toolCalls++;
      state.textsSinceLastTool = [];
      if (req.maxToolCalls && toolCalls > req.maxToolCalls) kill("tool-budget");
    }
    if (e.type === "text") {
      state.texts.push(e.text);
      state.textsSinceLastTool.push(e.text);
    }
    onEvent(e);
  };

  const rl = createInterface({ input: child.stdout! });
  rl.on("line", (line) => {
    const t = line.trim();
    if (!t.startsWith("{")) return;
    let obj: unknown;
    try {
      obj = JSON.parse(t);
    } catch {
      return;
    }
    for (const e of adapter.parse(obj, state)) handle(e);
  });
  child.stderr!.on("data", (b: Buffer) => {
    const s = b.toString();
    stderrTail.push(s);
    if (stderrTail.length > 50) stderrTail.shift();
    const f = adapter.fatal?.(s);
    if (f && !fatalError) {
      fatalError = f;
      kill("fatal");
    }
  });

  const exitCode: number = await new Promise((resolve) => {
    child.on("error", (err) => {
      stderrTail.push(String(err));
      resolve(127);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
  clearTimeout(timer);
  if (child.pid) active.delete(child.pid);
  rl.close();

  const finalText = adapter.finalText(state);
  if (exitCode !== 0 && !finalText) {
    onEvent({ type: "stderr", text: stderrTail.join("").slice(-2000) });
  }
  return {
    finalText,
    usage,
    toolCalls,
    exitCode,
    killedReason,
    fatalError,
    error: lastError,
    durationMs: Date.now() - started,
  };
}

/**
 * Whether to pass the prompt on stdin instead of as an argument: always on Windows (a command line is
 * capped at 32,767 chars, and the planner prompt alone can exceed that), elsewhere only for huge prompts.
 */
/**
 * Prefix for every tool-less call. Without it, models running inside an agent harness (opencode tells
 * them they are a coding agent) still try to read files: with no tool schemas offered, DeepSeek emitted
 * raw tool-call markup instead of an answer in 3 of 3 polish runs; with this note, 4 of 4 were valid.
 * Constant, so it never breaks the cached prompt prefix.
 */
export const NO_TOOLS_NOTE =
  "You have no tools in this conversation: you cannot read files or run commands. Everything you need is in this message. Reply with text only.";

export function withNoToolsNote(prompt: string): string {
  return `${NO_TOOLS_NOTE}

${prompt}`;
}

export function promptViaStdin(prompt: string): boolean {
  return process.platform === "win32" || prompt.length > 100_000;
}

export function summarize(v: unknown, max = 120): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? s.slice(0, max) + "…" : s;
}
