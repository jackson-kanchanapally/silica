import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { addUsage, emptyUsage, type RunEvent, type RunRequest, type RunResult } from "../types.js";

export interface Command {
  cmd: string;
  args: string[];
  env?: Record<string, string>;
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
    for (const pid of active) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {}
    }
    process.stderr.write("\n[silica] interrupted\n");
    process.exit(130);
  });
}

export async function runAdapter(
  adapter: Adapter,
  req: RunRequest,
  onEvent: EventSink = () => {},
): Promise<RunResult> {
  const { cmd, args, env } = adapter.build(req);
  const started = Date.now();
  const child = spawn(cmd, args, {
    cwd: req.cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // own process group so we can kill the whole tree
  });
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
    try {
      process.kill(-child.pid!, "SIGTERM");
    } catch {}
    setTimeout(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    }, 5000).unref();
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

export function summarize(v: unknown, max = 120): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? s.slice(0, max) + "…" : s;
}
