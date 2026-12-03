import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { HarnessId, ModelSpec, Thinking } from "./types.js";

/**
 * Model discovery and ranking. Silica never hard-codes "the best model": it reads what the
 * user's own harnesses offer (and are logged in to), ranks it, and verifies the pick works.
 *
 * Strength proxy: price. Providers price their flagship highest, so the most expensive model
 * per token is the strongest one available. Ties: newer release, then higher version number.
 */

export interface CatalogModel {
  harness: HarnessId;
  provider: string;
  id: string;            // model id within the provider
  model: string;         // "provider/id", as the harness expects it
  name?: string;
  costIn?: number;       // USD per 1M tokens
  costOut?: number;
  reasoning: boolean;
  toolcall: boolean;
  thinkingLevels: Thinking[]; // levels this model accepts, weakest → strongest
  releaseDate?: string;
  context?: number;
}

const LEVELS: Thinking[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Agents, research bots, media and realtime models aren't general chat/coding models. */
const SPECIAL = /deep-research|computer-use|image|live|embed|tts|audio|realtime|transcri|search|moderation|guard|vision-only/i;

// ───────────────────────────── pi ─────────────────────────────

/** `pi --list-models` prints only models whose provider the user is logged in to. */
export function parsePiList(stdout: string): Array<{ provider: string; id: string }> {
  const out: Array<{ provider: string; id: string }> = [];
  for (const line of stdout.split("\n")) {
    const [provider, id] = line.trim().split(/\s+/);
    if (!provider || !id || provider === "provider") continue;
    out.push({ provider, id });
  }
  return out;
}

export function piStorePath(): string {
  return join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "models-store.json");
}

/** Join the available list with pi's catalog (prices, reasoning, thinking levels). */
export function piCatalog(listStdout: string, storeJson: string | undefined): CatalogModel[] {
  const meta = new Map<string, any>();
  if (storeJson) {
    try {
      const store = JSON.parse(storeJson) as Record<string, { models?: any[] }>;
      for (const [provider, v] of Object.entries(store)) for (const m of v.models ?? []) meta.set(`${provider}/${m.id}`, m);
    } catch {}
  }
  return parsePiList(listStdout).map(({ provider, id }) => {
    const m = meta.get(`${provider}/${id}`) ?? {};
    const map: Record<string, unknown> | undefined = m.thinkingLevelMap;
    const reasoning = Boolean(m.reasoning ?? true);
    const thinkingLevels = !reasoning ? [] : map ? LEVELS.filter((l) => map[l] != null) : [...LEVELS];
    return {
      harness: "pi" as const, provider, id, model: `${provider}/${id}`, name: m.name,
      costIn: m.cost?.input, costOut: m.cost?.output, reasoning, toolcall: true,
      thinkingLevels, context: m.contextWindow,
    };
  });
}

// ───────────────────────────── opencode ─────────────────────────────

/** `opencode models --verbose`: "provider/model" lines, each followed by a pretty-printed JSON object. */
export function opencodeCatalog(verboseStdout: string): CatalogModel[] {
  const out: CatalogModel[] = [];
  const re = /^([^\s{}"]+\/[^\s{}"]+)\n(\{[\s\S]*?\n\})/gm;
  for (let m; (m = re.exec(verboseStdout)); ) {
    let j: any;
    try {
      j = JSON.parse(m[2]!);
    } catch {
      continue;
    }
    if (j.status && j.status !== "active") continue; // deprecated / alpha
    const model = m[1]!;
    const [provider, ...rest] = model.split("/");
    const variants = Object.keys(j.variants ?? {});
    out.push({
      harness: "opencode", provider: provider!, id: rest.join("/"), model, name: j.name,
      costIn: j.cost?.input, costOut: j.cost?.output,
      reasoning: Boolean(j.capabilities?.reasoning), toolcall: j.capabilities?.toolcall !== false,
      thinkingLevels: LEVELS.filter((l) => variants.includes(l)),
      releaseDate: j.release_date, context: j.limit?.context,
    });
  }
  return out;
}

// ───────────────────────────── ranking ─────────────────────────────

const versionTuple = (id: string) => (id.match(/\d+(\.\d+)?/g) ?? []).map(Number);
function cmpVersion(a: string, b: string): number {
  const x = versionTuple(a);
  const y = versionTuple(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? -1) - (y[i] ?? -1);
    if (d) return d;
  }
  return 0;
}
const price = (m: CatalogModel) => (m.costOut ?? 0) * 3 + (m.costIn ?? 0); // output-weighted blend
const isFree = (m: CatalogModel) => !m.costIn && !m.costOut;

export function suitable(m: CatalogModel): boolean {
  return !SPECIAL.test(m.id) && !SPECIAL.test(m.name ?? "") && m.toolcall;
}

/** Strongest first. Paid models outrank free ones (no price signal); ties → newer, higher version. */
export function rankByStrength(models: CatalogModel[]): CatalogModel[] {
  return models.filter(suitable).sort((a, b) =>
    Number(isFree(a)) - Number(isFree(b)) ||
    price(b) - price(a) ||
    Number(b.reasoning) - Number(a.reasoning) ||
    (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") ||
    cmpVersion(b.id, a.id),
  );
}

/**
 * Executor candidates for a given planner: the cheapest other models from the planner's own
 * provider first (same family is usually solid at tool use, one bill), then the cheapest overall.
 */
export function executorCandidates(models: CatalogModel[], planner: CatalogModel): CatalogModel[] {
  const pool = models.filter((m) => suitable(m) && !(m.harness === planner.harness && m.model === planner.model));
  const cheapest = (xs: CatalogModel[]) =>
    [...xs].sort((a, b) => price(a) - price(b) || cmpVersion(b.id, a.id));
  const same = cheapest(pool.filter((m) => m.provider === planner.provider && price(m) < price(planner)));
  const rest = cheapest(pool.filter((m) => !same.includes(m) && !isFree(m)));
  // Last resort: free models (e.g. someone logged in only to a free tier).
  const free = pool.filter((m) => !same.includes(m) && isFree(m));
  return [...same, ...rest, ...free];
}

/**
 * Planner thinking: the planner is the "thinking" role, so take "high" when the model accepts it,
 * otherwise the closest level, preferring stronger over weaker (a model offering only
 * minimal/xhigh gets xhigh, not minimal). Only levels the model actually accepts are used.
 */
const PLANNER_PREFERENCE: Thinking[] = ["high", "xhigh", "medium", "max", "low", "minimal"];
export function plannerThinking(m: CatalogModel): Thinking | undefined {
  if (!m.reasoning || !m.thinkingLevels.length) return undefined;
  return PLANNER_PREFERENCE.find((l) => m.thinkingLevels.includes(l));
}

/**
 * Adaptive thinking: the level to use for a light phase that wants at most `want`, given what
 * the model accepts and what the user configured. Only ever LOWERS the configured level:
 * the highest accepted level ≤ want, else the lowest accepted level if that is still below the
 * configured one, else the configured level unchanged.
 */
export function lighterThinking(accepted: Thinking[] | undefined, configured: Thinking | undefined, want: Thinking): Thinking | undefined {
  if (!configured || !accepted?.length) return configured; // unknown capabilities: don't guess
  const idx = (l: Thinking) => (l === "off" ? -1 : LEVELS.indexOf(l));
  if (idx(configured) <= idx(want)) return configured;
  const atOrBelow = accepted.filter((l) => idx(l) <= idx(want));
  if (atOrBelow.length) return atOrBelow.at(-1);
  const lowest = [...accepted].sort((a, b) => idx(a) - idx(b))[0]!;
  return idx(lowest) < idx(configured) ? lowest : configured;
}

/** Thinking levels a spec's model accepts, from the harness catalog (cached per harness). */
const catalogCache = new Map<HarnessId, Promise<CatalogModel[]>>();
export async function acceptedLevels(spec: ModelSpec): Promise<Thinking[] | undefined> {
  if (spec.harness === "codex") return undefined;
  let p = catalogCache.get(spec.harness);
  if (!p) {
    p = discover([spec.harness]);
    catalogCache.set(spec.harness, p);
  }
  return (await p).find((m) => m.model === spec.model)?.thinkingLevels;
}

export function toSpec(m: CatalogModel, thinking?: Thinking): ModelSpec {
  return { harness: m.harness, model: m.model, ...(thinking ? { thinking } : {}) };
}

// ───────────────────────────── verified selection ─────────────────────────────

/** Returns undefined if the model answered, else the error. */
export type Pinger = (spec: ModelSpec) => Promise<string | undefined>;

/**
 * Errors that mean "nothing from this provider will work on this account" (out of credit, quota,
 * bad login), so the provider's other models are skipped. Plan restrictions such as "model X is
 * not supported with a ChatGPT account" are per model: cheaper models of that provider may work.
 */
const ACCOUNT_LEVEL = /quota|billing|insufficient[_ ](balance|credit|funds)|payment required|unauthori[sz]ed|authentication|invalid api key|\b40[12]\b|usage limit/i;

export function isAccountLevel(err: string): boolean {
  return ACCOUNT_LEVEL.test(err);
}

export interface Pick {
  model?: CatalogModel; // undefined when nothing answered
  tried: Array<{ model: string; error: string }>;
}

/**
 * Walk candidates in order and return the first that answers a ping. After an account-level
 * failure the rest of that provider is skipped; after `perProvider` model-level failures too,
 * so one restricted provider can't exhaust the search.
 */
export async function firstWorking(
  candidates: CatalogModel[],
  ping: Pinger,
  opts: {
    maxAttempts?: number;
    perProvider?: number;
    thinking?: (m: CatalogModel) => Thinking | undefined;
    onAttempt?: (m: CatalogModel, error: string | undefined) => void;
  } = {},
): Promise<Pick> {
  const tried: Pick["tried"] = [];
  const dead = new Set<string>();
  const fails = new Map<string, number>();
  for (const m of candidates) {
    const key = `${m.harness}:${m.provider}`;
    if (dead.has(key)) continue;
    if (tried.length >= (opts.maxAttempts ?? 25)) break;
    const err = await ping(toSpec(m, opts.thinking?.(m)));
    opts.onAttempt?.(m, err);
    if (!err) return { model: m, tried };
    tried.push({ model: `${m.harness}:${m.model}`, error: err });
    const n = (fails.get(key) ?? 0) + 1;
    fails.set(key, n);
    if (isAccountLevel(err) || n >= (opts.perProvider ?? 8)) dead.add(key);
  }
  return { tried };
}

// ───────────────────────────── IO ─────────────────────────────

const exec = promisify(execFile);

/** Everything the user's installed harnesses can run right now (logged-in providers only). */
export async function discover(harnesses: HarnessId[]): Promise<CatalogModel[]> {
  const all: CatalogModel[] = [];
  if (harnesses.includes("pi")) {
    try {
      const { stdout } = await exec("pi", ["--list-models"], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
      const store = existsSync(piStorePath()) ? readFileSync(piStorePath(), "utf8") : undefined;
      all.push(...piCatalog(stdout, store));
    } catch {}
  }
  if (harnesses.includes("opencode")) {
    try {
      const { stdout } = await exec("opencode", ["models", "--verbose"], { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
      all.push(...opencodeCatalog(stdout));
    } catch {}
  }
  return all;
}
