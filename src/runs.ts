import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface RunMeta {
  id: string;
  request: string;
  status: "planning" | "planned" | "executing" | "done" | "failed" | "budget-exceeded" | "aborted";
  createdAt: string;
  planner: string;
  executor: string;
  base?: string;       // commit sha execution started from
  baseBranch?: string;
  branch?: string;     // silica/<slug> branch, if created
  previousBranches?: string[]; // branches from earlier `silica exec` attempts of this run
  note?: string;
}

export function runsRoot(cwd: string): string {
  return join(cwd, ".silica", "runs");
}

export function newRunDir(cwd: string): { id: string; dir: string } {
  const root = runsRoot(cwd);
  mkdirSync(root, { recursive: true });
  const gi = join(cwd, ".silica", ".gitignore");
  if (!existsSync(gi)) writeFileSync(gi, "runs/\n");
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const id = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  return { id, dir };
}

export function resolveRun(cwd: string, id?: string): { id: string; dir: string } {
  const root = runsRoot(cwd);
  if (!existsSync(root)) throw new Error("No runs yet in this project.");
  const ids = readdirSync(root).filter((n) => existsSync(join(root, n, "run.json"))).sort();
  const match = id ? ids.filter((n) => n === id || n.startsWith(id) || n.endsWith(id)) : ids.slice(-1);
  if (match.length !== 1) throw new Error(id ? `Run "${id}" not found (or ambiguous).` : "No runs yet in this project.");
  return { id: match[0]!, dir: join(root, match[0]!) };
}

export function writeJson(dir: string, name: string, data: unknown): void {
  writeFileSync(join(dir, name), JSON.stringify(data, null, 2) + "\n");
}

export function readJson<T>(dir: string, name: string): T {
  return JSON.parse(readFileSync(join(dir, name), "utf8")) as T;
}

export function slugify(s: string, max = 40): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "") || "task";
}
