import { execFileSync } from "node:child_process";

const EXCLUDE = ":(exclude).silica";

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true, // no console window per git call on Windows
  }).trim();
}

/**
 * Pathspecs for `git add` that leave .silica/ out. When the project already ignores .silica,
 * git skips it anyway, and an exclude naming an ignored path makes `git add` fail (exit 1).
 */
function addSpecs(cwd: string): string[] {
  try {
    git(cwd, ["check-ignore", "-q", ".silica/"]);
    return ["."]; // ignored: nothing to exclude
  } catch {
    return [".", EXCLUDE];
  }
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

/** Whether the working tree has uncommitted changes (incl. untracked files), outside .silica/. */
export function hasChanges(cwd: string): boolean | undefined {
  try {
    return !isClean(cwd);
  } catch {
    return undefined;
  }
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
  git(cwd, ["add", "-A", "--", ...addSpecs(cwd)]);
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

/**
 * Generated files whose diffs are huge and never worth a model's tokens (keep in sync with
 * NOISE_FILE in context.ts). `*` in a git pathspec also matches "/", so these apply at any depth.
 */
const NOISE_PATHSPECS = [
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb",
  "Cargo.lock", "go.sum", "poetry.lock", "uv.lock", "Pipfile.lock", "composer.lock", "Gemfile.lock", "flake.lock",
  ".min.js", ".min.css", ".map", ".snap",
].map((p) => `:(exclude)*${p}`);

/**
 * Diff of working tree (incl. untracked files) against a base commit, for a model to read.
 * Lockfiles and other generated files are left out and only listed by name.
 */
export function diffSince(cwd: string, base: string | undefined, maxChars: number): string {
  try {
    git(cwd, ["add", "-A", "--intent-to-add", "--", ...addSpecs(cwd)]);
  } catch {}
  const range = base ? [base] : [];
  let d = "";
  try {
    d = git(cwd, ["diff", ...range, "--", ".", EXCLUDE, ...NOISE_PATHSPECS]);
  } catch {}
  let omitted: string[] = [];
  try {
    const all = git(cwd, ["diff", "--name-only", ...range, "--", ".", EXCLUDE]).split("\n").filter(Boolean);
    const shown = new Set(git(cwd, ["diff", "--name-only", ...range, "--", ".", EXCLUDE, ...NOISE_PATHSPECS]).split("\n"));
    omitted = all.filter((f) => !shown.has(f));
  } catch {}
  if (d.length > maxChars) d = truncateDiff(d, maxChars);
  return omitted.length ? `${d}\n(generated files changed, diff omitted: ${omitted.join(", ")})`.trim() : d;
}

/** Cut a diff at a file/hunk boundary so the model never sees a half-printed hunk. */
export function truncateDiff(d: string, maxChars: number): string {
  let cut = d.lastIndexOf("\ndiff --git ", maxChars);
  if (cut < maxChars / 2) cut = d.lastIndexOf("\n@@ ", maxChars);
  if (cut < maxChars / 2) cut = d.lastIndexOf("\n", maxChars);
  if (cut <= 0) cut = maxChars;
  const rest = d.slice(cut);
  const files = (rest.match(/^diff --git a\/(\S+)/gm) ?? []).map((l) => l.replace(/^diff --git a\//, ""));
  return d.slice(0, cut) + `\n… (diff truncated, ${d.length - cut} more chars${files.length ? `; not shown: ${files.join(", ")}` : ""})`;
}

/** `git diff --stat` of the working tree (incl. new files) against a base commit; "" if unavailable. */
export function diffStat(cwd: string, base: string | undefined): string {
  if (!base) return "";
  try {
    git(cwd, ["add", "-A", "--intent-to-add", "--", ...addSpecs(cwd)]);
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
