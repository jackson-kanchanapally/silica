import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HarnessId } from "../types.js";
import { antigravityAdapter } from "./antigravity.js";
import { codexAdapter } from "./codex.js";
import { opencodeAdapter } from "./opencode.js";
import { piAdapter } from "./pi.js";
import type { Adapter } from "./runner.js";

export const adapters: Record<HarnessId, Adapter> = {
  pi: piAdapter,
  opencode: opencodeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
};

const exec = promisify(execFile);

export async function detect(id: HarnessId): Promise<{ installed: boolean; version?: string }> {
  try {
    const { stdout, stderr } = await exec(adapters[id].binary, ["--version"], { timeout: 15000 });
    const v = (stdout || stderr).trim().split("\n")[0];
    return { installed: true, version: v };
  } catch {
    return { installed: false };
  }
}

export { runAdapter } from "./runner.js";
