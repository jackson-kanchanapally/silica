import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

/**
 * Cross-platform process helpers.
 *
 * On Windows, npm installs CLIs as `.cmd` shims, which Node cannot spawn without a shell, and a shell
 * (cmd.exe) cannot safely carry multi-line prompts full of quotes, `%`, `&` and `|`. So Silica resolves
 * the shim to what it launches (a native `.exe`, or a Node script) and runs that directly.
 */

export interface Resolved {
  file: string;
  args: string[];
}

interface Env {
  platform?: NodeJS.Platform;
  pathEnv?: string;
  pathExt?: string;
  nodePath?: string;
}

/** Resolve a command name for spawn() without a shell. Returns undefined if it can't be found. */
export function resolveCommand(cmd: string, args: string[], env: Env = {}): Resolved | undefined {
  const platform = env.platform ?? process.platform;
  if (platform !== "win32") return { file: cmd, args };
  const exts = (env.pathExt ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.toLowerCase()).filter(Boolean);
  const candidates = extname(cmd) ? [cmd] : exts.map((e) => cmd + e);
  const dirs = isAbsolute(cmd) ? [""] : (env.pathEnv ?? process.env.PATH ?? "").split(platform === "win32" ? ";" : delimiter);
  for (const d of dirs) {
    for (const c of candidates) {
      const p = d ? join(d, c) : c;
      if (!existsSync(p)) continue;
      const ext = extname(p).toLowerCase();
      if (ext === ".exe" || ext === ".com") return { file: p, args };
      if (ext === ".cmd" || ext === ".bat") return fromShim(p, args, env.nodePath ?? process.execPath);
    }
  }
  return undefined;
}

/** Follow an npm-style `.cmd` shim (`"%dp0%\node_modules\…\bin\x" %*`) to the program it starts. */
export function fromShim(shim: string, args: string[], nodePath: string): Resolved | undefined {
  let text: string;
  try {
    text = readFileSync(shim, "utf8");
  } catch {
    return undefined;
  }
  const targets = [...text.matchAll(/"%~?dp0%?\\?([^"]+)"/gi)].map((m) => m[1]!);
  const rel = targets.at(-1);
  if (!rel) return undefined;
  const target = join(dirname(shim), rel.replace(/^\\+/, ""));
  if (/\.(exe|com)$/i.test(target)) return { file: target, args };
  return { file: nodePath, args: [target, ...args] }; // a JS entry point started by node
}

const execFileP = promisify(execFile);

/**
 * Run a CLI (pi, opencode, agy, …) to completion and capture its output. Follows Windows npm shims and
 * never opens a console window. Rejects like execFile does, including when the command isn't found.
 */
export function execTool(
  cmd: string, args: string[], opts: { timeout: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  const r = resolveCommand(cmd, args);
  if (!r) return Promise.reject(Object.assign(new Error(`${cmd} not found on PATH`), { code: "ENOENT" }));
  return execFileP(r.file, r.args, { maxBuffer: 16 * 1024 * 1024, ...opts, encoding: "utf8", windowsHide: true });
}
