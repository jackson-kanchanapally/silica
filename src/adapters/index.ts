import type { HarnessId } from "../types.js";
import { antigravityAdapter } from "./antigravity.js";
import { codexAdapter } from "./codex.js";
import { opencodeAdapter } from "./opencode.js";
import { piAdapter } from "./pi.js";
import type { Adapter } from "./runner.js";
import { execTool } from "./spawn.js";

export const adapters: Record<HarnessId, Adapter> = {
  pi: piAdapter,
  opencode: opencodeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
};

export async function detect(id: HarnessId): Promise<{ installed: boolean; version?: string }> {
  try {
    const { stdout, stderr } = await execTool(adapters[id].binary, ["--version"], { timeout: 15000 });
    const v = (stdout || stderr).trim().split("\n")[0];
    return { installed: true, version: v };
  } catch {
    return { installed: false };
  }
}

export { runAdapter } from "./runner.js";
