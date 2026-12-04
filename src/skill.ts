import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The `silica` skill: a SKILL.md that Codex (`$silica …`) and Antigravity (`/silica …`) load, telling
 * their agent to hand the task to Silica (`silica plan --brief` → user confirms → `silica exec`).
 */
export const SKILL_SOURCE = fileURLToPath(new URL("../skills/silica/SKILL.md", import.meta.url));
/** Present in every SKILL.md we install; lets install/uninstall leave other people's files alone. */
export const MARKER = "installed by `silica skill install`";

export type SkillTarget = "codex" | "antigravity" | "project";

export function skillPath(target: SkillTarget, cwd: string): string {
  switch (target) {
    case "codex":
      return join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "skills", "silica", "SKILL.md");
    case "antigravity":
      // Global skills location documented by the agy CLI (workspace skills live in .agents/skills).
      return join(homedir(), ".gemini", "config", "skills", "silica", "SKILL.md");
    case "project":
      return join(cwd, ".agents", "skills", "silica", "SKILL.md");
  }
}

/** Where to install by default: every tool that has been set up on this machine. */
export function defaultTargets(installed: { codex: boolean; antigravity: boolean }): SkillTarget[] {
  const out: SkillTarget[] = [];
  if (installed.codex || existsSync(process.env.CODEX_HOME ?? join(homedir(), ".codex"))) out.push("codex");
  if (installed.antigravity || existsSync(join(homedir(), ".gemini", "antigravity"))) out.push("antigravity");
  return out;
}

export type InstallAction = "created" | "updated" | "unchanged" | "skipped: not ours";

export function installSkill(target: SkillTarget, cwd: string, force = false): { path: string; action: InstallAction } {
  const path = skillPath(target, cwd);
  const content = readFileSync(SKILL_SOURCE, "utf8");
  if (existsSync(path)) {
    const current = readFileSync(path, "utf8");
    if (current === content) return { path, action: "unchanged" };
    if (!current.includes(MARKER) && !force) return { path, action: "skipped: not ours" };
    writeFileSync(path, content);
    return { path, action: "updated" };
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return { path, action: "created" };
}

export type UninstallAction = "removed" | "absent" | "skipped: not ours";

export function uninstallSkill(target: SkillTarget, cwd: string): { path: string; action: UninstallAction } {
  const path = skillPath(target, cwd);
  if (!existsSync(path)) return { path, action: "absent" };
  if (!readFileSync(path, "utf8").includes(MARKER)) return { path, action: "skipped: not ours" };
  unlinkSync(path);
  const dir = dirname(path);
  try {
    if (!readdirSync(dir).length) rmdirSync(dir);
  } catch {}
  return { path, action: "removed" };
}

export const HOW_TO_INVOKE: Record<SkillTarget, string> = {
  codex: "in Codex (CLI or VS Code extension), start a new chat and type: $silica <your task>",
  antigravity: "in Antigravity, type: /silica <your task>",
  project: "commit .agents/skills/silica to share it; Antigravity picks it up in this workspace (/silica <your task>)",
};
