import type { z } from "zod";

/**
 * Pull a JSON value out of free-form model output.
 * Tries, in order: ```json fences (last one wins), any ``` fence, the whole text,
 * then the largest balanced {...} span.
 */
export function extractJson(text: string): unknown {
  const candidates: string[] = [];
  const fence = /```(?:json|jsonc)?\s*\n([\s\S]*?)```/g;
  const fenced: string[] = [];
  for (let m; (m = fence.exec(text)); ) fenced.push(m[1]!);
  candidates.push(...fenced.reverse());
  candidates.push(text.trim());
  const span = largestObjectSpan(text);
  if (span) candidates.push(span);

  let lastErr: unknown;
  for (const c of candidates) {
    try {
      return JSON.parse(stripTrailingCommas(c));
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`No valid JSON found in model output (${String(lastErr)})`);
}

export function parseWith<T extends z.ZodTypeAny>(schema: T, text: string): z.infer<T> {
  const raw = extractJson(text);
  const res = schema.safeParse(raw);
  if (!res.success) {
    throw new Error(`Model JSON did not match schema: ${res.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ")}`);
  }
  return res.data;
}

function stripTrailingCommas(s: string): string {
  return s.replace(/,\s*([}\]])/g, "$1");
}

/** Find the longest substring that starts with { and has balanced braces (string-aware). */
function largestObjectSpan(text: string): string | undefined {
  let best: string | undefined;
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        const s = text.slice(start, i + 1);
        if (!best || s.length > best.length) best = s;
        break;
      }
    }
    if (best && best.length > text.length - start) break;
  }
  return best;
}
