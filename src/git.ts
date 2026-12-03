import { execFileSync } from "node:child_process";

const EXCLUDE = ":(exclude).silica";

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

export function isClean(cwd: string): boolean {
  return git(cwd, ["status", "--porcelain", "--", ".", EXCLUDE]) === "";
}

/** Current branch name, or undefined on a detached HEAD (or an unborn repo). */
export function currentBranch(cwd: string): string | undefined {
  try {
    return git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]) || undefined;
  } catch {
    return undefined; // detached HEAD
  }
}

export function branchExists(cwd: string, name: string): boolean {
  try {
    git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
    return true;
  } catch {
    return false;
  }
}

/** `name`, or `name-2`, `name-3`… whichever doesn't exist yet. */
export function uniqueBranchName(cwd: string, name: string): string {
  if (!branchExists(cwd, name)) return name;
  for (let i = 2; ; i++) if (!branchExists(cwd, `${name}-${i}`)) return `${name}-${i}`;
}

export function headSha(cwd: string): string | undefined {
  try {
    return git(cwd, ["rev-parse", "HEAD"]);
  } catch {
    return undefined; // no commits yet
  }
}

export function createBranch(cwd: string, name: string): void {
  git(cwd, ["checkout", "-b", name]);
}

/** Commit everything except .silica/. Returns false if there was nothing to commit or the commit failed. */
export function checkpoint(cwd: string, message: string): boolean {
  git(cwd, ["add", "-A", "--", ".", EXCLUDE]);
  if (git(cwd, ["diff", "--cached", "--name-only"]) === "") return false;
  try {
    git(cwd, ["commit", "-q", "-m", message]);
    return true;
  } catch (e) {
    const msg = String((e as any).stderr ?? e);
    if (/user\.(name|email)|Please tell me who you are/i.test(msg)) {
      git(cwd, ["-c", "user.name=silica", "-c", "user.email=silica@localhost", "commit", "-q", "-m", message]);
      return true;
    }
    throw new Error(`git commit failed: ${msg.slice(0, 500)}`);
  }
}

/** Diff of working tree (incl. untracked files) against a base commit. */
export function diffSince(cwd: string, base: string | undefined, maxChars: number): string {
  try {
    git(cwd, ["add", "-A", "--intent-to-add", "--", ".", EXCLUDE]);
  } catch {}
  let d = "";
  try {
    d = base ? git(cwd, ["diff", base, "--", ".", EXCLUDE]) : git(cwd, ["diff", "--", ".", EXCLUDE]);
  } catch {}
  return d.length > maxChars ? d.slice(0, maxChars) + `\n… (diff truncated, ${d.length - maxChars} more chars)` : d;
}

/** `git diff --stat` of the working tree (incl. new files) against a base commit; "" if unavailable. */
export function diffStat(cwd: string, base: string | undefined): string {
  if (!base) return "";
  try {
    git(cwd, ["add", "-A", "--intent-to-add", "--", ".", EXCLUDE]);
  } catch {}
  try {
    return git(cwd, ["diff", "--stat", base, "--", ".", EXCLUDE]);
  } catch {
    return "";
  }
}

export function uncommittedDiff(cwd: string, maxChars: number): string {
  return diffSince(cwd, "HEAD", maxChars);
}

/**
 * Where `undo` should take the user: the branch they started from, unless that is one of the
 * run's own branches (which are about to be deleted) or no longer exists, in which case the exact
 * starting commit (detached). Undefined if nothing usable was recorded.
 */
export function undoTarget(cwd: string, runBranches: string[], baseBranch?: string, base?: string): string | undefined {
  if (baseBranch && !runBranches.includes(baseBranch) && branchExists(cwd, baseBranch)) return baseBranch;
  return base;
}

/**
 * Delete all of a run's branches. The branch the user is standing on goes last, so every other
 * deletion is a plain `branch -D` and we only move HEAD once, to `target`.
 */
export function undoAll(cwd: string, branches: string[], target: string): Array<UndoResult & { branch: string }> {
  if (branches.includes(target)) throw new Error(`refusing to undo: target ${target} is one of the run's branches`);
  const current = currentBranch(cwd);
  const ordered = [...branches.filter((b) => b !== current), ...branches.filter((b) => b === current)];
  return ordered.map((b) => ({ branch: b, ...undoBranch(cwd, b, target) }));
}

export interface UndoResult {
  deleted: boolean;
  /** Where HEAD was moved to, if we had to leave the deleted branch. */
  movedTo?: string;
}

/**
 * Delete a run's branch. Only discards uncommitted changes when they are ON that branch
 * (i.e. leftovers from the run); if the user is elsewhere, their checkout is never touched.
 * `target` (branch name or commit sha) is where to go if we're standing on the branch.
 */
export function undoBranch(cwd: string, branch: string, target: string): UndoResult {
  if (!branchExists(cwd, branch)) return { deleted: false };
  if (currentBranch(cwd) === branch) {
    git(cwd, ["reset", "--hard", "-q"]);
    git(cwd, ["checkout", "-q", target]); // a sha → detached HEAD, which is where the run started
    git(cwd, ["branch", "-D", branch]);
    return { deleted: true, movedTo: target };
  }
  git(cwd, ["branch", "-D", branch]);
  return { deleted: true };
}
