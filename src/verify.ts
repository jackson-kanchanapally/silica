import { spawn, type ChildProcess } from "node:child_process";
import { terminateGroup, track } from "./proc.js";

export interface VerifyFailure {
  cmd: string;
  code: number;
  output: string; // trimmed
}
export interface VerifyResult {
  ok: boolean;
  failures: VerifyFailure[];
  ran: string[];
}

/** Commands an LLM-written plan must never make Silica run directly. */
const DANGEROUS = [
  /\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME|\.\.?(\s|$))/i,
  /\bsudo\b/,
  /\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f)/,
  /\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/,
  /\bmkfs\b|\bdd\s+if=/,
  /:\(\)\s*\{\s*:\|:&\s*\};:/,
  /\bshutdown\b|\breboot\b/,
  /\bnpm\s+publish\b|\bdocker\s+push\b/,
];

export function isDangerous(cmd: string): boolean {
  return DANGEROUS.some((re) => re.test(cmd));
}

/** Keep what helps a model fix the failure: error-ish lines plus the tail. */
export function trimOutput(out: string, tailLines = 60, maxChars = 6000): string {
  const lines = out.split("\n");
  const tail = lines.slice(-tailLines);
  const head = lines
    .slice(0, -tailLines)
    .filter((l) => /(error|fail|✗|✖|assert|expected|exception|traceback|panic|cannot|not found)/i.test(l))
    .slice(0, 40);
  let s = [...head, ...(head.length ? ["…"] : []), ...tail].join("\n");
  if (s.length > maxChars) s = "…" + s.slice(-maxChars);
  return s;
}

function runOne(cmd: string, cwd: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    // detached: the shell and everything it starts (test runners, workers) share one process
    // group, so a timeout kills the whole tree instead of orphaning grandchildren.
    let child: ChildProcess;
    try {
      child = spawn(cmd, {
        cwd, shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" },
      });
    } catch (err) {
      // Synchronous spawn failures (EPERM/EACCES/EINVAL) must not escape as exceptions.
      return resolve({ code: 127, output: `[silica] failed to start: ${(err as Error).message}` });
    }
    track(child);
    let out = "";
    const cap = (b: Buffer) => {
      out += b.toString();
      if (out.length > 400_000) out = out.slice(-200_000);
    };
    child.stdout!.on("data", cap);
    child.stderr!.on("data", cap);
    let timedOut = false;
    let settled = false;
    const settle = (code: number, output: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      resolve({ code, output });
    };
    const t = setTimeout(() => {
      timedOut = true;
      terminateGroup(child.pid, 2000);
      // A grandchild that escaped the group (setsid) can hold stdout open forever: don't wait on it.
      setTimeout(() => settle(124, out + `\n[silica] verify command timed out after ${timeoutMs / 1000}s`), 4000).unref();
    }, timeoutMs);
    child.on("close", (code) => {
      if (timedOut) out += `\n[silica] verify command timed out after ${timeoutMs / 1000}s`;
      settle(timedOut ? 124 : (code ?? 1), out);
    });
    child.on("error", (e) => settle(127, String(e)));
  });
}

export async function runVerify(cmds: string[], cwd: string, timeoutMs = 10 * 60_000): Promise<VerifyResult> {
  const failures: VerifyFailure[] = [];
  const ran: string[] = [];
  for (const cmd of [...new Set(cmds.map((c) => c.trim()).filter(Boolean))]) {
    if (isDangerous(cmd)) {
      failures.push({ cmd, code: -1, output: "[silica] refused to run: command looks destructive" });
      continue;
    }
    ran.push(cmd);
    const r = await runOne(cmd, cwd, timeoutMs);
    if (r.code !== 0) failures.push({ cmd, code: r.code, output: trimOutput(r.output) });
  }
  return { ok: failures.length === 0, failures, ran };
}

export function formatFailures(f: VerifyFailure[]): string {
  return f.map((x) => `$ ${x.cmd}  (exit ${x.code})\n${x.output}`).join("\n\n");
}
