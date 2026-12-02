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

export function currentBranch(cwd: string): string {
  return git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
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

export function uncommittedDiff(cwd: string, maxChars: number): string {
  return diffSince(cwd, "HEAD", maxChars);
}

export function checkoutAndDelete(cwd: string, baseBranch: string, branch: string): void {
  git(cwd, ["reset", "--hard", "-q"]);
  git(cwd, ["checkout", "-q", baseBranch]);
  git(cwd, ["branch", "-D", branch]);
}
