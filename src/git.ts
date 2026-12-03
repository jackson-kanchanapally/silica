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

/** Whether the working tree has uncommitted changes (incl. untracked files), outside .silica/. */
export function hasChanges(cwd: string): boolean | undefined {
  try {
    return !isClean(cwd);
  } catch {
    return undefined;
  }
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
    git(cwd, ["add", "-A", "--intent-to-add", "--", ".", EXCLUDE]);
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

export function uncommittedDiff(cwd: string, maxChars: number): string {
  return diffSince(cwd, "HEAD", maxChars);
}

export function checkoutAndDelete(cwd: string, baseBranch: string, branch: string): void {
  git(cwd, ["reset", "--hard", "-q"]);
  git(cwd, ["checkout", "-q", baseBranch]);
  git(cwd, ["branch", "-D", branch]);
}
