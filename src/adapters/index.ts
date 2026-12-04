import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HarnessId } from "../types.js";
import { codexAdapter } from "./codex.js";
import { opencodeAdapter } from "./opencode.js";
import { piAdapter } from "./pi.js";
import type { Adapter } from "./runner.js";
import { resolveCommand } from "./spawn.js";

export const adapters: Record<HarnessId, Adapter> = {
  pi: piAdapter,
  opencode: opencodeAdapter,
  codex: codexAdapter,
};

const exec = promisify(execFile);

export async function detect(id: HarnessId): Promise<{ installed: boolean; version?: string }> {
  try {
    const r = resolveCommand(adapters[id].binary, ["--version"]);
    if (!r) return { installed: false };
    const { stdout, stderr } = await exec(r.file, r.args, { timeout: 15000, windowsHide: true });
    const v = (stdout || stderr).trim().split("\n")[0];
    return { installed: true, version: v };
  } catch {
    return { installed: false };
  }
}

export { runAdapter } from "./runner.js";
