import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../prompts/", import.meta.url));
const cache = new Map<string, string>();

export function template(name: string): string {
  let t = cache.get(name);
  if (t === undefined) {
    // Normalize line endings (Windows checkouts may have CRLF) and drop the trailing newline.
    t = readFileSync(DIR + name + ".md", "utf8").replace(/\r\n/g, "\n").replace(/\n+$/, "");
    cache.set(name, t);
  }
  return t;
}

/** Single-pass {{var}} substitution (substituted values are never re-scanned). */
export function render(name: string, vars: Record<string, string>): string {
  return template(name).replace(/\{\{(\w+)\}\}/g, (m, k: string) => (k in vars ? vars[k]! : m));
}
