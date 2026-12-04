import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { DETACHED, terminateGroup, track } from "../proc.js";
import { addUsage, emptyUsage, type RunEvent, type RunRequest, type RunResult } from "../types.js";
import { resolveCommand } from "./spawn.js";

export interface Command {
  cmd: string;
  args: string[];
  env?: Record<string, string>;
  /** Written to the child's stdin (used for large prompts), then stdin is closed. */
  stdin?: string;
}

/**
 * Linux caps a single argv string at 128 KiB (MAX_ARG_STRLEN) and the whole argv+env at ~2 MiB,
 * so a big context pack passed as an argument fails with E2BIG. Prompts above this size go
 * through stdin instead (all three harnesses read the prompt from stdin).
 */
export const PROMPT_ARG_LIMIT = 64 * 1024;
/** Hard ceiling: anything larger is a bug or a runaway context pack, not a prompt. */
export const MAX_PROMPT_BYTES = 4 * 1024 * 1024;
/** No stdout at all for this long = the provider isn't answering. Harnesses stream events
 *  (including thinking deltas) continuously while a model works, so this is generous. */
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

export function promptBytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/**
 * True when the prompt should be sent via stdin rather than as an argument: always on Windows (a command
 * line is capped at 32,767 chars, and the planner prompt alone can exceed that), elsewhere for big prompts.
 */
export function useStdin(prompt: string): boolean {
  return process.platform === "win32" || promptBytes(prompt) > PROMPT_ARG_LIMIT;
}

export class PromptTooLargeError extends Error {}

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
    /(usage limit reached|quota|insufficient[_ ](credit|balance|funds)|\b402\b|billing|payment required|invalid api key|unauthorized|authentication|\b401\b|\b403\b|model not found|unknown model|no such model|model is not supported|not supported when using)[^\n"]{0,200}/i.exec(s);
  return m ? m[0].trim() : undefined;
}

export interface ParseState {
  texts: string[];          // assistant text blocks, in order
  textsSinceLastTool: string[];
  [k: string]: unknown;
}

export type EventSink = (e: RunEvent) => void;

export async function runAdapter(
  adapter: Adapter,
  req: RunRequest,
  onEvent: EventSink = () => {},
): Promise<RunResult> {
  const total = promptBytes(req.prompt) + promptBytes(req.systemAppend ?? "");
  if (total > MAX_PROMPT_BYTES) {
    throw new PromptTooLargeError(
      `prompt is ${(total / 1024 / 1024).toFixed(1)} MiB (limit ${MAX_PROMPT_BYTES / 1024 / 1024} MiB); lower budgets.context_pack_tokens`,
    );
  }
  const { cmd, args, env, stdin } = adapter.build(req);
  const started = Date.now();
  // npm installs CLIs on Windows as .cmd shims, which can't be spawned without a shell: follow the
  // shim to the real .exe / Node script. Not found on PATH is treated like a failed spawn (127).
  const resolved = resolveCommand(cmd, args);
  if (!resolved) {
    const text = `failed to start ${cmd}: not found on PATH`;
    onEvent({ type: "stderr", text });
    return { finalText: "", usage: emptyUsage(), toolCalls: 0, exitCode: 127, error: text, durationMs: Date.now() - started };
  }
  let child: ChildProcess;
  try {
    child = spawn(resolved.file, resolved.args, {
      cwd: req.cwd,
      env: { ...process.env, ...env },
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached: DETACHED, // own process group (POSIX) so we can kill the whole tree
      windowsHide: true, // no console window per model call on Windows
    });
  } catch (err) {
    // spawn() can throw synchronously (EPERM/EACCES in sandboxes or with an unreadable PATH
    // entry, EINVAL…) instead of emitting 'error'. Treat it exactly like a missing binary.
    const text = `failed to start ${cmd}: ${(err as Error).message}`;
    onEvent({ type: "stderr", text });
    return { finalText: "", usage: emptyUsage(), toolCalls: 0, exitCode: 127, error: text, durationMs: Date.now() - started };
  }
  track(child);
  if (stdin !== undefined) {
    child.stdin!.on("error", () => {}); // child may exit before reading everything (EPIPE)
    child.stdin!.end(stdin);
  }

  const state: ParseState = { texts: [], textsSinceLastTool: [] };
  let usage = emptyUsage();
  let toolCalls = 0;
  let killedReason: RunResult["killedReason"];
  const stderrTail: string[] = [];
  let fatalError: string | undefined;

  // Settles the run. Normally on 'close'; see the fallbacks below for when 'close' never comes.
  let settle!: (code: number) => void;
  const settled = new Promise<number>((resolve) => {
    let done = false;
    settle = (code) => {
      if (!done) {
        done = true;
        resolve(code);
      }
    };
  });

  const kill = (reason: NonNullable<RunResult["killedReason"]>) => {
    if (killedReason) return;
    killedReason = reason;
    terminateGroup(child.pid);
    // A process outside the group (e.g. a detached helper the harness spawned) can hold our
    // stdout pipe open, so 'close' may never fire: enforce the limit regardless.
    setTimeout(() => settle(137), 8000).unref();
  };
  const timer = setTimeout(() => kill("timeout"), req.timeoutMs);

  // Stall watchdog: no output at all for `idleTimeoutMs` means the provider is not answering
  // (throttling, a hung connection). Don't wait for the full step timeout.
  const idleMs = req.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  let idle = setTimeout(() => kill("stalled"), idleMs);
  const activity = () => {
    clearTimeout(idle);
    if (!killedReason) idle = setTimeout(() => kill("stalled"), idleMs);
  };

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
    activity();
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
  // Match fatal patterns per complete line: a raw chunk can end mid-message.
  let stderrPartial = "";
  const checkFatal = (line: string) => {
    if (fatalError || !line.trim()) return;
    const f = adapter.fatal?.(line);
    if (f) {
      fatalError = f;
      kill("fatal");
    }
  };
  child.stderr!.on("data", (b: Buffer) => {
    const s = b.toString();
    stderrTail.push(s);
    if (stderrTail.length > 50) stderrTail.shift();
    const lines = (stderrPartial + s).split("\n");
    stderrPartial = lines.pop() ?? "";
    if (stderrPartial.length > 64 * 1024) stderrPartial = stderrPartial.slice(-64 * 1024);
    for (const l of lines) checkFatal(l);
  });

  child.on("error", (err) => {
    stderrTail.push(String(err));
    settle(127);
  });
  child.on("close", (code) => settle(code ?? 1));
  // The process itself exited but something else still holds the pipe: give stdout a moment
  // to drain, then stop waiting.
  child.on("exit", (code) => setTimeout(() => settle(code ?? 1), 3000).unref());
  const exitCode = await settled;
  clearTimeout(timer);
  clearTimeout(idle);
  rl.close();
  checkFatal(stderrPartial); // last line without a trailing newline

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

export function summarize(v: unknown, max = 120): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? s.slice(0, max) + "…" : s;
}
