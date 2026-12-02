import { spawn } from "node:child_process";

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
    const child = spawn(cmd, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } });
    let out = "";
    const cap = (b: Buffer) => {
      out += b.toString();
      if (out.length > 400_000) out = out.slice(-200_000);
    };
    child.stdout.on("data", cap);
    child.stderr.on("data", cap);
    const t = setTimeout(() => {
      out += `\n[silica] verify command timed out after ${timeoutMs / 1000}s`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? 1, output: out });
    });
    child.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: 127, output: String(e) });
    });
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
