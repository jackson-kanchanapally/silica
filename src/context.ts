import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { focusText } from "./focus.js";

const IGNORE_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", ".next", "target", "vendor", ".venv", "venv",
  "__pycache__", ".silica", ".cache", "coverage", ".turbo", ".idea", ".vscode",
]);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|eot|mp[34]|mov|wasm|so|dylib|dll|exe|bin|lock|sqlite|db)$/i;
/** Text files that are large, generated and almost never worth model tokens (lockfiles, minified bundles, maps, snapshots). */
const NOISE_FILE =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|flake\.lock)$|\.(min\.(js|css)|map|svg|snap)$/i;
const MAX_FILE_BYTES = 200_000;
/** Upper bounds on content scanning for relevance ranking (keeps big repos fast and memory-flat). */
const SCAN_MAX_FILES = 3000;
const SCAN_MAX_BYTES = 16 * 1024 * 1024;

export const approxTokens = (s: string) => Math.ceil(s.length / 4);

export const isNoiseFile = (f: string) => NOISE_FILE.test(f);

export function isGitRepo(cwd: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, stdio: "pipe", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export function listFiles(cwd: string, limit = 5000): string[] {
  if (isGitRepo(cwd)) {
    try {
      const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
        cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true,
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
      } else if (ent.isFile()) files.push(relative(cwd, join(dir, ent.name)).split("\\").join("/"));
    }
  };
  walk(cwd);
  return files.sort();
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

/** Trailing whitespace and runs of blank lines carry no meaning for the model but cost tokens. */
export function compactText(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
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

/**
 * A fast, local correctness check (typecheck/compile, not the test suite) to run after steps whose plan
 * gave no verify commands, so a step is never accepted on the model's word alone. Only tools that are
 * already installed are used: nothing is downloaded.
 */
export function detectFastVerify(cwd: string): string[] {
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const scripts: Record<string, string> = JSON.parse(readFileSync(pkgPath, "utf8")).scripts ?? {};
      const name = ["typecheck", "type-check", "check-types", "tsc", "check"].find((s) => scripts[s]);
      if (name) return [`npm run -s ${name}`];
    } catch {}
    if (existsSync(join(cwd, "tsconfig.json")) && existsSync(join(cwd, "node_modules", "typescript"))) {
      return ["npx --no-install tsc --noEmit -p ."];
    }
  }
  if (existsSync(join(cwd, "Cargo.toml"))) return ["cargo check -q"];
  if (existsSync(join(cwd, "go.mod"))) return ["go build ./..."];
  return [];
}

const OUTLINE_RE =
  /^\s*(export\s+|pub(\(crate\))?\s+|async\s+)*(function|class|interface|type|enum|def|fn|func|struct|trait|impl|const\s+\w+\s*=\s*(async\s*)?\(|module)\b/;

const isProse = (f: string) => /\.(md|mdx|markdown|rst|txt|adoc)$/i.test(f);

/** Declarations for code; section headings for prose docs. */
function outline(text: string, file = "", maxLines = 25): string[] {
  const re = isProse(file) ? /^#{1,3}\s/ : OUTLINE_RE;
  return text
    .split("\n")
    .filter((l) => re.test(l))
    .slice(0, maxLines)
    .map((l) => l.trim().slice(0, 140));
}

function tokenize(words: string[]): string[] {
  const stop = new Set(["the", "and", "for", "with", "add", "fix", "make", "use", "new", "into", "from", "that", "this", "should", "when", "file", "files", "code"]);
  const out = new Set<string>();
  // Any script, not just ASCII: a request in Telugu or Hindi still ranks files by its words.
  // \p{M} keeps vowel signs and viramas inside their word. Length counts code points.
  for (const w of words.join(" ").toLowerCase().split(/[^\p{L}\p{M}\p{N}_]+/u)) {
    if ([...w].length >= 3 && !stop.has(w)) out.add(w);
  }
  return [...out];
}

const DOC_FILES = [
  ["AGENTS.md", 4000], ["CLAUDE.md", 4000], ["README.md", 3000], ["package.json", 3000],
  ["pyproject.toml", 2000], ["Cargo.toml", 2000], ["go.mod", 1000],
] as const;

const dirOf = (f: string) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/") + 1) : "");
const baseOf = (f: string) => f.slice(f.lastIndexOf("/") + 1);

/**
 * File paths grouped by directory ("src/adapters/: codex.ts opencode.ts pi.ts"), which costs far
 * fewer tokens than one full path per line. Over budget, the remaining directories collapse to counts.
 */
export function compactFileList(files: string[], maxChars: number, perDir = 60): string {
  const groups = new Map<string, string[]>();
  for (const f of files) {
    const d = dirOf(f);
    const g = groups.get(d) ?? [];
    g.push(baseOf(f));
    groups.set(d, g);
  }
  const lines: string[] = [];
  let used = 0;
  let collapsed = 0;
  const entries = [...groups.entries()];
  for (let i = 0; i < entries.length; i++) {
    const [d, names] = entries[i]!;
    const shown = names.slice(0, perDir).join(" ") + (names.length > perDir ? ` …(+${names.length - perDir})` : "");
    let line = `${d || "./"}: ${shown}`;
    if (used + line.length > maxChars) line = `${d || "./"} (${names.length} files)`;
    if (used + line.length > maxChars) {
      collapsed = entries.length - i;
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (collapsed) lines.push(`… (${collapsed} more directories)`);
  return lines.join("\n");
}

export interface ContextPack {
  text: string;
  files: string[]; // files included in full
  /** Files included as a focused view (the parts that match the task in full, the rest elided). */
  focused: string[];
  tokens: number;
}

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
  } catch {
    return "";
  }
}

interface Scored {
  f: string;
  score: number;
  text?: string;
}

/**
 * BM25-style relevance: a keyword that appears in most files ("json", "test", the project name)
 * counts little, a rare one ("ratelimit", "formatreport") counts a lot, and long files don't win
 * just by repeating common words. Path hits get a bonus.
 */
export function rankFiles(cwd: string, files: string[], kws: string[]): Scored[] {
  // Content reads are bounded (SCAN_MAX_*) so big repos stay fast and memory-flat: files whose path
  // matches a keyword are read first; past the bound, a file is ranked by its path alone.
  const pathHit = (f: string) => kws.some((k) => f.toLowerCase().includes(k));
  const readOrder = [...files.filter(pathHit), ...files.filter((f) => !pathHit(f))];
  const texts = new Map<string, string>();
  let scannedBytes = 0;
  for (const f of readOrder) {
    if (texts.size >= SCAN_MAX_FILES || scannedBytes >= SCAN_MAX_BYTES) break;
    if (isNoiseFile(f)) continue;
    const t = readText(cwd, f);
    if (t === undefined) continue;
    texts.set(f, t);
    scannedBytes += t.length;
  }
  const docs = files.map((f) => {
    const text = texts.get(f);
    const lowerPath = f.toLowerCase();
    const lt = text?.toLowerCase() ?? "";
    const tf = kws.map((k) => {
      let n = 0;
      if (lt) for (let i = lt.indexOf(k); i !== -1 && n < 20; i = lt.indexOf(k, i + k.length)) n++;
      return n;
    });
    const inPath = kws.map((k) => lowerPath.includes(k));
    return { f, text, tf, inPath, len: Math.max(1, approxTokens(lt)) };
  });
  const N = Math.max(1, docs.length);
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / N || 1;
  const idf = kws.map((_, i) => {
    const df = docs.filter((d) => d.tf[i]! > 0 || d.inPath[i]).length;
    return Math.log(1 + (N - df + 0.5) / (df + 0.5));
  });
  const k1 = 1.2;
  const b = 0.75;
  return docs
    .map((d) => {
      let score = 0;
      if (!isNoiseFile(d.f)) {
        kws.forEach((_, i) => {
          const tf = d.tf[i]!;
          if (d.inPath[i]) score += idf[i]! * 2.5;
          if (tf) score += idf[i]! * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.len) / avgLen)));
        });
        if (/(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\./.test(d.f.toLowerCase())) score *= 0.7;
        // Prose (design docs, changelogs) is keyword-dense and token-heavy, but rarely what a plan has to edit.
        if (isProse(d.f)) score *= 0.6;
      }
      return { f: d.f, score, text: d.text };
    })
    .sort((a, b) => b.score - a.score);
}

/**
 * Which ranked files are pasted in full, by relevance relative to the best match:
 * - at least CORE_REL: in full, if the budget allows;
 * - at least FULL_FILE_MIN_REL: in full only if small (a large, half-relevant file is mostly wasted tokens);
 * - at least OUTLINE_MIN_REL: outline only (the planner can ask for the file with need_files).
 */
const CORE_REL = 0.6;
const FULL_FILE_MIN_REL = 0.3;
const SMALL_FILE_TOKENS = 1500;
const OUTLINE_MIN_REL = 0.1;
/**
 * A core file above this size is shown as a focused view (matching code in full, signatures for the
 * rest) when that view is at most FOCUS_MAX_SHARE of the file. A core file too big for the remaining
 * budget gets a focused view too, instead of only an outline.
 */
const LARGE_CORE_TOKENS = 3000;
const FOCUS_MAX_SHARE = 0.6;

/**
 * Deterministic, budgeted context for the planner. No LLM calls.
 *
 * The budget is a ceiling, not a target: only files that are clearly relevant are pasted in full.
 * Weakly related files appear in the repo map with an outline, and the planner can ask for them
 * with `need_files`. Every planner call (plan, answer, amend) re-sends this pack at strong-model
 * prices, so each irrelevant file here is paid for several times.
 */
/** `focusKeywords`: what a large file is focused on (see focus.ts); defaults to the ranking keywords. */
export function buildContextPack(cwd: string, keywords: string[], budgetTokens: number, focusKeywords?: string[]): ContextPack {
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
    const raw = readText(cwd, name);
    if (!raw) continue;
    const t = compactText(raw);
    push(`### ${name}\n\`\`\`\n${t.slice(0, cap)}${t.length > cap ? "\n…(truncated)" : ""}\n\`\`\``);
  }

  // 2. Git state
  const status = git(cwd, ["status", "--short"]);
  const log = git(cwd, ["log", "--oneline", "-5"]);
  if (log || status) push(`### git\nrecent commits:\n${log || "(none)"}\nstatus:\n${status || "(clean)"}`);

  // 3. Rank files and choose what goes in full (decided before the map, so the map need not repeat it).
  const scored = kws.length ? rankFiles(cwd, files, kws) : [];
  const top = scored[0]?.score ?? 0;
  const mapBudget = Math.floor(budgetTokens * 0.25);
  const fileBudget = budgetTokens - used - mapBudget;
  const full: Array<{ f: string; body: string; view?: string }> = [];
  let fileUsed = 0;
  for (const { f, score, text } of scored) {
    if (score <= 0 || score < top * FULL_FILE_MIN_REL || full.length >= 25) break;
    if (DOC_FILES.some(([n]) => n === f)) continue; // already included above
    const body = text && compactText(text);
    if (!body) continue;
    const t = approxTokens(body) + 10;
    if (score < top * CORE_REL && t > SMALL_FILE_TOKENS) continue; // half-relevant and large: outline only
    if (t > LARGE_CORE_TOKENS || fileUsed + t > fileBudget) {
      // Large, or too big for what's left: the parts that match the task, with signatures for the rest.
      const v = focusText(body, f, focusKeywords?.length ? focusKeywords : kws);
      const ft = approxTokens(v.text) + 20;
      if (v.keptLines < v.totalLines && ft <= t * FOCUS_MAX_SHARE && fileUsed + ft <= fileBudget) {
        const view = `focused view: ${v.keptLines} of ${v.totalLines} lines; ask with need_files for the whole file`;
        full.push({ f, body: v.text, view });
        fileUsed += ft;
        continue;
      }
      if (fileUsed + t > fileBudget) continue; // too big for what's left: it still gets an outline below
    }
    full.push({ f, body });
    fileUsed += t;
  }
  const inFull = new Set(full.map((x) => x.f));
  const outlines = new Map<string, string[]>();
  for (const { f, score, text } of scored) {
    if (score <= 0 || score < top * OUTLINE_MIN_REL || outlines.size >= 30) break;
    if (inFull.has(f) || !text || DOC_FILES.some(([n]) => n === f)) continue;
    const o = outline(text, f);
    if (o.length) outlines.set(f, o);
  }

  // 4. Repo map: paths grouped by directory, plus outlines for relevant files not shown in full.
  const plain = files.filter((f) => !outlines.has(f));
  const outlineBlock = [...outlines].map(([f, o]) => `${f}\n${o.map((l) => "    " + l).join("\n")}`).join("\n");
  const outlineText = outlineBlock && approxTokens(outlineBlock) < mapBudget / 2 ? outlineBlock : "";
  const listText = compactFileList(outlineText ? plain : files, (mapBudget - approxTokens(outlineText)) * 4);
  push(
    `### repo map (${files.length} files)\n${listText}` +
      (outlineText ? `\n\nrelated files not shown in full (outline; ask with need_files if you need one):\n${outlineText}` : ""),
  );

  // 5. Full contents of the clearly relevant files.
  for (const { f, body, view } of full) push(`### ${f}${view ? ` (${view})` : ""}\n\`\`\`\n${body}\n\`\`\``);

  return {
    text: sections.join("\n\n"),
    files: full.filter((x) => !x.view).map((x) => x.f),
    focused: full.filter((x) => x.view).map((x) => x.f),
    tokens: used,
  };
}

/**
 * Files that may be shown as a focused view (see focus.ts) when larger than `minTokens`: only files the
 * reader won't edit. Everything else is always shown whole.
 */
export interface FocusOptions {
  keywords: string[];
  only: ReadonlySet<string>;
  minTokens: number;
}

/** Read files a model asked for. Paths are untrusted: containment + sensitivity rules apply. */
export function readFilesBlock(
  cwd: string, paths: string[], budgetTokens: number, maxFiles = 20, focus?: FocusOptions,
): string {
  const out: string[] = [];
  let used = 0;
  for (const p of [...new Set(paths)].slice(0, maxFiles)) {
    let block: string;
    if (!resolveInside(cwd, p)) {
      block = existsSync(resolve(cwd, p))
        ? `### ${p}\n(refused: outside the project or a sensitive file)`
        : `### ${p}\n(not found)`;
    } else {
      const raw = readText(cwd, p);
      const t = raw === undefined ? undefined : compactText(raw);
      if (t === undefined) block = `### ${p}\n(not a text file or too large)`;
      else {
        let head = `### ${p}`;
        let body = t;
        if (focus?.only.has(p) && approxTokens(t) > focus.minTokens) {
          const v = focusText(t, p, focus.keywords);
          if (v.keptLines < v.totalLines) {
            head += ` (focused view: ${v.keptLines} of ${v.totalLines} lines; read the file if you need the rest)`;
            body = v.text;
          }
        }
        block = `${head}\n\`\`\`\n${body}\n\`\`\``;
      }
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
