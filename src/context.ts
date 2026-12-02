import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const IGNORE_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", ".next", "target", "vendor", ".venv", "venv",
  "__pycache__", ".silica", ".cache", "coverage", ".turbo", ".idea", ".vscode",
]);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|eot|mp[34]|mov|wasm|so|dylib|dll|exe|bin|lock|sqlite|db)$/i;
const MAX_FILE_BYTES = 200_000;
/** Upper bounds on content scanning for relevance ranking (keeps big repos fast and memory-flat). */
const SCAN_MAX_FILES = 3000;
const SCAN_MAX_BYTES = 16 * 1024 * 1024;

export const approxTokens = (s: string) => Math.ceil(s.length / 4);

export function isGitRepo(cwd: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

export function listFiles(cwd: string, limit = 5000): string[] {
  if (isGitRepo(cwd)) {
    try {
      const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
        cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
      });
      return out.split("\n").filter((f) => f && !f.startsWith(".silica/")).slice(0, limit);
    } catch {}
  }
  const files: string[] = [];
  const walk = (dir: string) => {
    if (files.length >= limit) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= limit) return;
      if (ent.isDirectory()) {
        if (!IGNORE_DIRS.has(ent.name) && !ent.name.startsWith(".")) walk(join(dir, ent.name));
      } else if (ent.isFile()) files.push(relative(cwd, join(dir, ent.name)));
    }
  };
  walk(cwd);
  return files;
}

/** Files never sent to a model provider, even if they sit inside the project. */
const SENSITIVE = [
  /(^|\/)\.env(\..*)?$/i, /(^|\/)\.git\//, /(^|\/)\.git$/, /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/, /(^|\/)\.(npmrc|pypirc|netrc|htpasswd)$/i,
  /(^|\/)(credentials|secrets?)(\.[a-z]+)?$/i, /(^|\/)\.aws\//, /(^|\/)\.ssh\//,
];

export function isSensitive(rel: string): boolean {
  return SENSITIVE.some((re) => re.test(rel));
}

/**
 * Resolve `file` against `cwd` and return its real path only if it stays inside the project
 * (after following symlinks) and isn't sensitive. Planner-requested paths are untrusted input.
 */
export function resolveInside(cwd: string, file: string): string | undefined {
  try {
    const root = realpathSync(cwd);
    const real = realpathSync(resolve(root, file));
    const rel = relative(root, real);
    // Exact parent check: a root-level file named "..foo" is legitimate.
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return undefined;
    if (isSensitive(rel.split(sep).join("/"))) return undefined;
    return real;
  } catch {
    return undefined; // missing file, broken symlink, unreadable dir
  }
}

function readText(cwd: string, file: string): string | undefined {
  if (BINARY_EXT.test(file)) return undefined;
  const p = resolveInside(cwd, file);
  if (!p) return undefined;
  try {
    const st = statSync(p);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
    const s = readFileSync(p, "utf8");
    return s.includes("\u0000") ? undefined : s;
  } catch {
    return undefined;
  }
}

export function detectVerify(cwd: string): string[] {
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const test: string | undefined = pkg.scripts?.test;
      if (test && !/no test specified/.test(test)) {
        const pm = existsSync(join(cwd, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(cwd, "yarn.lock")) ? "yarn" : existsSync(join(cwd, "bun.lockb")) || existsSync(join(cwd, "bun.lock")) ? "bun" : "npm";
        return [`${pm} test`];
      }
    } catch {}
  }
  if (existsSync(join(cwd, "Cargo.toml"))) return ["cargo test"];
  if (existsSync(join(cwd, "go.mod"))) return ["go test ./..."];
  if (existsSync(join(cwd, "pyproject.toml")) || existsSync(join(cwd, "pytest.ini")) || existsSync(join(cwd, "tests"))) {
    return ["python3 -m pytest -q"];
  }
  return [];
}

const OUTLINE_RE =
  /^\s*(export\s+|pub(\(crate\))?\s+|async\s+)*(function|class|interface|type|enum|def|fn|func|struct|trait|impl|const\s+\w+\s*=\s*(async\s*)?\(|module)\b/;

function outline(text: string, maxLines = 25): string[] {
  return text
    .split("\n")
    .filter((l) => OUTLINE_RE.test(l))
    .slice(0, maxLines)
    .map((l) => l.trim().slice(0, 140));
}

function tokenize(words: string[]): string[] {
  const stop = new Set(["the", "and", "for", "with", "add", "fix", "make", "use", "new", "into", "from", "that", "this", "should", "when", "file", "files", "code"]);
  const out = new Set<string>();
  for (const w of words.join(" ").toLowerCase().split(/[^a-z0-9_]+/)) {
    if (w.length >= 3 && !stop.has(w)) out.add(w);
  }
  return [...out];
}

const DOC_FILES = [
  ["AGENTS.md", 4000], ["CLAUDE.md", 4000], ["README.md", 3000], ["package.json", 3000],
  ["pyproject.toml", 2000], ["Cargo.toml", 2000], ["go.mod", 1000],
] as const;

export interface ContextPack {
  text: string;
  files: string[]; // files included in full
  tokens: number;
}

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** Deterministic, budgeted context for the planner. No LLM calls. */
export function buildContextPack(cwd: string, keywords: string[], budgetTokens: number): ContextPack {
  const files = listFiles(cwd);
  const kws = tokenize(keywords);
  const sections: string[] = [];
  let used = 0;
  const push = (s: string) => {
    sections.push(s);
    used += approxTokens(s);
  };

  // 1. Project docs & manifest (small, high-signal)
  for (const [name, cap] of DOC_FILES) {
    const t = readText(cwd, name);
    if (t) push(`### ${name}\n\`\`\`\n${t.slice(0, cap)}${t.length > cap ? "\n…(truncated)" : ""}\n\`\`\``);
  }

  // 2. Git state
  const status = git(cwd, ["status", "--short"]);
  const log = git(cwd, ["log", "--oneline", "-5"]);
  if (log || status) push(`### git\nrecent commits:\n${log || "(none)"}\nstatus:\n${status || "(clean)"}`);

  // 3. Rank files by keyword relevance. Path matches are free; content matches need a read,
  //    so content scanning is bounded (path matches first) and file texts are not kept around.
  const scored = files.map((f) => {
    const lower = f.toLowerCase();
    let score = 0;
    for (const k of kws) if (lower.includes(k)) score += 8;
    return { f, score };
  });
  let scanned = 0;
  let scannedBytes = 0;
  if (kws.length) {
    for (const s of [...scored].sort((a, b) => b.score - a.score)) {
      if (scanned >= SCAN_MAX_FILES || scannedBytes >= SCAN_MAX_BYTES) break;
      const text = readText(cwd, s.f);
      if (!text) continue;
      scanned++;
      scannedBytes += text.length;
      const lt = text.toLowerCase();
      for (const k of kws) {
        let n = 0;
        for (let i = lt.indexOf(k); i !== -1 && n < 10; i = lt.indexOf(k, i + k.length)) n++;
        s.score += n;
      }
    }
  }
  for (const s of scored) {
    if (/(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\./.test(s.f.toLowerCase())) s.score *= 0.7;
  }
  scored.sort((a, b) => b.score - a.score);

  // 4. Repo map: every path, plus outlines for relevant-ish files
  const mapLines: string[] = [];
  const mapBudget = Math.floor(budgetTokens * 0.25);
  let mapUsed = 0;
  const relevant = new Set(scored.filter((s) => s.score > 0).slice(0, 40).map((s) => s.f));
  for (const f of files) {
    const line = relevant.has(f)
      ? `${f}\n${outline(readText(cwd, f) ?? "").map((l) => "    " + l).join("\n")}`
      : f;
    const t = approxTokens(line);
    if (mapUsed + t > mapBudget) {
      mapLines.push(`… (${files.length - mapLines.length} more files)`);
      break;
    }
    mapLines.push(line.trimEnd());
    mapUsed += t;
  }
  push(`### repo map (${files.length} files)\n${mapLines.join("\n")}`);

  // 5. Full contents of top-ranked files until budget is spent
  const included: string[] = [];
  for (const { f, score } of scored) {
    if (score <= 0) break;
    if (DOC_FILES.some(([n]) => n === f)) continue; // already included above
    const body = readText(cwd, f);
    if (!body) continue;
    const block = `### ${f}\n\`\`\`\n${body}\n\`\`\``;
    if (used + approxTokens(block) > budgetTokens) continue;
    push(block);
    included.push(f);
    if (included.length >= 25) break;
  }

  return { text: sections.join("\n\n"), files: included, tokens: used };
}

/** Read files a model asked for. Paths are untrusted: containment + sensitivity rules apply. */
export function readFilesBlock(cwd: string, paths: string[], budgetTokens: number, maxFiles = 20): string {
  const out: string[] = [];
  let used = 0;
  for (const p of [...new Set(paths)].slice(0, maxFiles)) {
    let block: string;
    if (!resolveInside(cwd, p)) {
      block = existsSync(resolve(cwd, p))
        ? `### ${p}\n(refused: outside the project or a sensitive file)`
        : `### ${p}\n(not found)`;
    } else {
      const t = readText(cwd, p);
      block = t === undefined ? `### ${p}\n(not a text file or too large)` : `### ${p}\n\`\`\`\n${t}\n\`\`\``;
    }
    if (used + approxTokens(block) > budgetTokens) {
      out.push(`### ${p}\n(skipped: context budget)`);
      continue;
    }
    out.push(block);
    used += approxTokens(block);
  }
  return out.join("\n\n");
}
