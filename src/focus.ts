/**
 * Question-aware, coarse-to-fine file compression without a model (the idea behind LongLLMLingua's
 * coarse-to-fine compression, done with code structure and task keywords instead of a scoring LM).
 *
 * Coarse: the file is cut into top-level blocks (declarations in code, headed sections in prose).
 * Blocks that mention a task keyword stay; every other block shrinks to its signature plus an
 * elision marker, so the reader still sees the file's whole shape.
 * Finer: a large matching block (a class, a big object) is split into its members the same way.
 * Finest: inside a large matching member, only the lines around the matches stay.
 *
 * Deterministic and pure: the same text and keywords always give the same view, so prompts built from
 * it keep a stable prefix for provider caching. Never used for files a step edits: an edit tool needs
 * the exact text, so those are always shown whole.
 */

export interface Focused {
  text: string;
  /** Lines shown, of `totalLines`. Equal when nothing could be elided. */
  keptLines: number;
  totalLines: number;
}

interface Span {
  start: number;
  end: number;
}

/** Top-level declarations, matched only at column 0. */
const DECL =
  /^(export\s+|pub(\(crate\))?\s+|async\s+|default\s+|abstract\s+|public\s+|private\s+|static\s+)*(function\*?|class|interface|type|enum|def|fn|func|struct|trait|impl|module|namespace|const|let|var)\b/;
const HEADING = /^#{1,3}\s/;
/** Declarations whose body is a list of members (split member by member), not a list of statements. */
const CONTAINER = /\b(class|interface|struct|impl|trait|enum|namespace|module|object)\b|=\s*\{\s*$/;
const PROSE = /\.(md|mdx|markdown|rst|txt|adoc)$/i;
/** Doc comments, line comments and decorators: they belong to the declaration below them. */
const COMMENT = /^\s*(\/\*|\*|\/\/|#(?!\[)|@)/;
/** A matching block or member up to this many lines is kept whole; above it, it is split finer. */
const BLOCK_FULL_LINES = 60;
/** Lines kept on each side of a match inside a large member. */
const WINDOW = 3;
/** Lines before the first declaration (imports, file header) kept at most. */
const HEADER_LINES = 40;
/** A keyword found on more than this share of a file's lines is too common to focus on there. */
const COMMON_SHARE = 0.2;

const indentOf = (l: string) => /^\s*/.exec(l)![0];
const elided = (n: number, indent = "") => `${indent}… (${n} line${n === 1 ? "" : "s"} not shown)`;

/** The first line of a span that isn't blank, a comment or a decorator: its signature. */
function sigLine(lines: string[], s: Span, prose = false): number {
  if (prose) for (let i = s.start; i < s.end; i++) if (lines[i]!.trim()) return i; // a heading
  for (let i = s.start; i < s.end; i++) if (lines[i]!.trim() && !COMMENT.test(lines[i]!)) return i;
  return s.start;
}

/** Move each start up over the comment lines directly above it (same indentation), down to `floor`. */
function withDocs(lines: string[], starts: number[], indent: number, floor: number): number[] {
  return starts.map((s, i) => {
    let b = s;
    const min = i ? starts[i - 1]! + 1 : floor;
    // ±1: JSDoc continuation lines (" * …") sit one column in from their "/**".
    while (b - 1 >= min && COMMENT.test(lines[b - 1]!) && Math.abs(indentOf(lines[b - 1]!).length - indent) <= 1) b--;
    return b;
  });
}

/** Top-level blocks: an optional header (imports…), then one block per declaration or heading. */
function blocksOf(lines: string[], prose: boolean): { header?: Span; blocks: Span[] } {
  const raw: number[] = [];
  lines.forEach((l, i) => {
    if (prose ? HEADING.test(l) : DECL.test(l)) raw.push(i);
  });
  const starts = prose ? raw : withDocs(lines, raw, 0, 0);
  const first = starts[0] ?? lines.length;
  return {
    header: first > 0 ? { start: 0, end: first } : undefined,
    blocks: starts.map((s, i) => ({ start: s, end: starts[i + 1] ?? lines.length })),
  };
}

/**
 * Members of a block: lines at the block's first inner indentation level that start something (a
 * method, field, nested function, property…), each running to the next one, with their doc comments.
 * The block's closing lines (back at its own indentation, e.g. "}") are not part of any member.
 */
function membersOf(lines: string[], block: Span, sig: number): { members: Span[]; closeFrom: number } {
  const outer = indentOf(lines[sig]!).length;
  let inner = -1;
  for (let i = sig + 1; i < block.end && inner < 0; i++) {
    const l = lines[i]!;
    if (l.trim() && indentOf(l).length > outer) inner = indentOf(l).length;
  }
  let closeFrom = block.end;
  while (closeFrom > sig + 1 && (!lines[closeFrom - 1]!.trim() || indentOf(lines[closeFrom - 1]!).length <= outer)) closeFrom--;
  if (inner < 0) return { members: [], closeFrom };
  const raw: number[] = [];
  for (let i = sig + 1; i < closeFrom; i++) {
    const l = lines[i]!;
    if (!l.trim() || indentOf(l).length !== inner) continue;
    if (/^\s*[}\])]/.test(l) || COMMENT.test(l)) continue;
    raw.push(i);
  }
  const starts = withDocs(lines, raw, inner, sig + 1);
  return { members: starts.map((s, i) => ({ start: s, end: starts[i + 1] ?? closeFrom })), closeFrom };
}

/**
 * Keywords to focus on, chosen the way a question-aware compressor would: names that point at code, not
 * every word of a sentence ("cap the number of files per call" would match half of any file).
 * - `curated`: keywords a model already picked for the task (the spec's keywords): all kept.
 * - `prose`: free text; only identifier-like words: `backticked`, camelCase, snake_case, or with digits.
 * - `code`: code snippets (step guidance); every identifier of 4+ characters that isn't a keyword.
 */
export function focusKeywords(curated: string[], prose: string[], code: string[] = []): string[] {
  const out = new Set<string>();
  const add = (w: string) => {
    if (w.length >= 3) out.add(w.toLowerCase());
  };
  // \p{M}: combining marks (Telugu/Devanagari vowel signs, viramas) are part of a word, not separators.
  for (const c of curated) for (const w of c.split(/[^\p{L}\p{M}\p{N}_$]+/u)) add(w);
  for (const t of prose) {
    for (const m of t.matchAll(/`([^`]+)`/g)) for (const w of m[1]!.split(/[^\p{L}\p{M}\p{N}_$]+/u)) add(w);
    for (const w of t.match(/[A-Za-z_$][\w$]*/g) ?? []) if (/[a-z][A-Z]|_|\d/.test(w)) add(w);
  }
  for (const t of code) for (const w of t.match(/[A-Za-z_$][\w$]{3,}/g) ?? []) if (!CODE_WORDS.has(w)) add(w);
  return [...out];
}

const CODE_WORDS = new Set(
  ("function return const export import from class interface extends implements async await this " +
    "true false null undefined string number boolean void type public private static readonly default " +
    "throw catch finally while else switch case break continue self None True False print").split(" "),
);

/**
 * Focused view of `text` for keywords `kws` (matched case-insensitively). Returns the text unchanged
 * (keptLines === totalLines) when there is nothing worth eliding.
 */
export function focusText(text: string, file: string, kws: string[]): Focused {
  const lines = text.split("\n");
  const total = lines.length;
  const keys = [...new Set(kws.map((k) => k.toLowerCase()).filter(Boolean))];
  if (!keys.length || total < 40) return { text, keptLines: total, totalLines: total };
  const prose = PROSE.test(file); // headings start with "#": not comments there

  // Like IDF in BM25: a keyword on a large share of this file's lines ("cap", "call", the module's own
  // name) can't tell relevant code from the rest, so it is ignored here. The rarest one always stays.
  const lower = lines.map((l) => l.toLowerCase());
  const nonBlank = Math.max(1, lines.filter((l) => l.trim()).length);
  const share = keys.map((k) => lower.filter((l) => l.includes(k)).length / nonBlank);
  const rarest = Math.min(...share.filter((s) => s > 0), Infinity);
  const useful = keys.filter((_, i) => share[i]! > 0 && (share[i]! <= COMMON_SHARE || share[i] === rarest));
  const isHit = lower.map((low) => useful.some((k) => low.includes(k)));
  const anyHit = (s: Span) => {
    for (let i = s.start; i < s.end; i++) if (isHit[i]) return true;
    return false;
  };

  const out: string[] = [];
  let kept = 0;
  const keep = (from: number, to: number) => {
    for (let i = from; i < to; i++) out.push(lines[i]!);
    kept += Math.max(0, to - from);
  };
  /** Signature line only, then a marker for the rest (a trailing blank line is kept, not counted). */
  const collapse = (s: Span, markerIndent: string) => {
    const sig = sigLine(lines, s, prose);
    keep(sig, sig + 1);
    const trailingBlank = s.end - 1 > sig && !lines[s.end - 1]!.trim() ? 1 : 0;
    const hidden = s.end - s.start - 1 - trailingBlank;
    if (hidden > 0) out.push(elided(hidden, markerIndent));
    if (trailingBlank) out.push("");
  };
  /** The signature, then only the lines around each match. */
  const windows = (s: Span) => {
    const show = new Set<number>([sigLine(lines, s, prose)]);
    for (let h = s.start; h < s.end; h++) {
      if (!isHit[h]) continue;
      for (let i = Math.max(s.start, h - WINDOW); i <= Math.min(s.end - 1, h + WINDOW); i++) show.add(i);
    }
    let gap = 0;
    for (let i = s.start; i < s.end; i++) {
      if (!show.has(i)) {
        gap++;
        continue;
      }
      if (gap) out.push(elided(gap, indentOf(lines[i]!) || "  "));
      gap = 0;
      keep(i, i + 1);
    }
    if (gap) out.push(elided(gap, "  "));
  };

  const { header, blocks } = blocksOf(lines, prose);
  if (header) {
    // Imports and file-level comments: cheap, high-signal context. Cap a long header.
    const upTo = Math.min(header.end, HEADER_LINES);
    keep(0, upTo);
    if (upTo < header.end) out.push(elided(header.end - upTo));
  }
  for (const b of blocks) {
    const n = b.end - b.start;
    const hit = anyHit(b);
    if (n <= 3 || (hit && n <= BLOCK_FULL_LINES)) {
      keep(b.start, b.end);
      continue;
    }
    if (!hit) {
      collapse(b, "  ");
      continue;
    }
    // Large matching container (a class, a big object…): one level finer, member by member.
    // A large function is not a container: its statements aren't members, so it gets match windows.
    const sig = sigLine(lines, b, prose);
    const { members, closeFrom } = CONTAINER.test(lines[sig]!) ? membersOf(lines, b, sig) : { members: [], closeFrom: b.end };
    if (members.length < 2) {
      windows(b);
      continue;
    }
    keep(b.start, members[0]!.start); // the block's doc comment and header line(s)
    for (const m of members) {
      const mn = m.end - m.start;
      const mHit = anyHit(m);
      if (mn <= 2 || (mHit && mn <= BLOCK_FULL_LINES)) keep(m.start, m.end);
      else if (mHit) windows(m);
      else collapse(m, indentOf(lines[sigLine(lines, m)]!) + "  ");
    }
    keep(closeFrom, b.end); // closing lines
  }

  if (kept >= total) return { text, keptLines: total, totalLines: total };
  return { text: out.join("\n"), keptLines: kept, totalLines: total };
}
