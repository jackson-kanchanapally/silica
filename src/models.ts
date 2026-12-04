import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execTool } from "./adapters/spawn.js";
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
  verboseStdout = verboseStdout.replace(/\r\n/g, "\n"); // opencode on Windows ends the model-name lines with \r\n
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
const priceKnown = (m: CatalogModel) => m.costIn !== undefined || m.costOut !== undefined;
const isFree = (m: CatalogModel) => priceKnown(m) && price(m) === 0;
/** 0 = priced (comparable), 1 = price unknown (Codex/Antigravity subscriptions), 2 = free. */
const tier = (m: CatalogModel) => (!priceKnown(m) ? 1 : isFree(m) ? 2 : 0);

export function suitable(m: CatalogModel): boolean {
  return !SPECIAL.test(m.id) && !SPECIAL.test(m.name ?? "") && m.toolcall;
}

/**
 * Strongest first. Priced models are ranked by price; models with no known price (subscription
 * harnesses with no catalog prices anywhere) come next, free models last. Ties → newer, higher version.
 */
export function rankByStrength(models: CatalogModel[]): CatalogModel[] {
  return models.filter(suitable).sort((a, b) =>
    tier(a) - tier(b) ||
    price(b) - price(a) ||
    Number(b.reasoning) - Number(a.reasoning) ||
    (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") ||
    cmpVersion(b.id, a.id),
  );
}

/**
 * Executor candidates for a given planner: the cheapest other models from the planner's own
 * provider first (same family is usually solid at tool use, one bill), then the cheapest priced
 * models overall, then unknown-price ones, then free ones as a last resort.
 */
export function executorCandidates(models: CatalogModel[], planner: CatalogModel): CatalogModel[] {
  const pool = models.filter((m) => suitable(m) && !(m.harness === planner.harness && m.model === planner.model));
  const cheapest = (xs: CatalogModel[]) =>
    [...xs].sort((a, b) => price(a) - price(b) || cmpVersion(b.id, a.id));
  const same = cheapest(pool.filter((m) =>
    m.provider === planner.provider && tier(m) === 0 && (tier(planner) !== 0 || price(m) < price(planner))));
  const rest = cheapest(pool.filter((m) => !same.includes(m) && tier(m) === 0));
  const unknown = pool.filter((m) => !same.includes(m) && tier(m) === 1).sort((a, b) => cmpVersion(b.id, a.id));
  const free = pool.filter((m) => !same.includes(m) && tier(m) === 2);
  return [...same, ...rest, ...unknown, ...free];
}

/**
 * Codex and Antigravity don't publish prices. When the same model id is priced in another
 * catalog (e.g. pi's openai-codex entries), borrow that price so the model can be ranked.
 */
export function borrowPrices(models: CatalogModel[], references: CatalogModel[] = []): CatalogModel[] {
  const priced = new Map<string, CatalogModel>();
  for (const m of [...models, ...references]) if (priceKnown(m) && !priced.has(m.id)) priced.set(m.id, m);
  return models.map((m) => {
    if (priceKnown(m)) return m;
    const p = priced.get(m.id);
    return p ? { ...m, costIn: p.costIn, costOut: p.costOut } : m;
  });
}

// ───────────────────────────── codex ─────────────────────────────

export function codexCachePath(): string {
  return join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "models_cache.json");
}

/**
 * Codex keeps the models available to the logged-in account in models_cache.json, with the
 * reasoning levels each accepts. Hidden entries are included: Codex hides some fully usable models
 * from its picker (verified: gpt-5.6-terra, the strongest working model on a ChatGPT account, is
 * hidden). Only helper models (e.g. codex-auto-review) are skipped; `silica init` pings the rest.
 */
export function codexCatalog(cacheJson: string): CatalogModel[] {
  let d: any;
  try {
    d = JSON.parse(cacheJson);
  } catch {
    return [];
  }
  return (d.models ?? [])
    .filter((m: any) => m.slug && !/review/i.test(m.slug))
    .map((m: any): CatalogModel => {
      const efforts = (m.supported_reasoning_levels ?? []).map((l: any) => (typeof l === "string" ? l : l?.effort));
      return {
        harness: "codex", provider: "openai", id: m.slug, model: m.slug, name: m.display_name,
        reasoning: efforts.length > 0, toolcall: true,
        thinkingLevels: LEVELS.filter((l) => efforts.includes(l)),
      };
    });
}

// ───────────────────────────── antigravity ─────────────────────────────

/**
 * `agy models` prints "id<TAB>name" lines; effort variants ("gemini-x-high", "-low", …) are the same
 * model at different thinking levels, so they fold into one model driven by `--effort`.
 */
export function antigravityCatalog(stdout: string): CatalogModel[] {
  const byBase = new Map<string, { name?: string; levels: Set<Thinking> }>();
  for (const line of stdout.split("\n")) {
    const [id, name] = line.split("\t").map((s) => s?.trim());
    if (!id || /\s/.test(id) || !/^[a-z0-9][\w.-]*$/i.test(id)) continue; // skips "Fetching available models..."
    const m = /^(.*)-(minimal|low|medium|high|xhigh|max)$/.exec(id);
    const base = m ? m[1]! : id;
    const entry = byBase.get(base) ?? { name: name?.replace(/\s*\((minimal|low|medium|high|xhigh|max)\)\s*$/i, ""), levels: new Set<Thinking>() };
    if (m) entry.levels.add(m[2] as Thinking);
    byBase.set(base, entry);
  }
  return [...byBase].map(([base, e]) => ({
    harness: "antigravity" as const, provider: "google", id: base, model: base, name: e.name,
    reasoning: true, toolcall: true,
    thinkingLevels: e.levels.size ? LEVELS.filter((l) => e.levels.has(l)) : ["low", "medium", "high", "xhigh", "max"],
  }));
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

/** Run a harness CLI; output lines normalised to "\n" (Windows builds print "\r\n", which the parsers don't expect). */
const exec = async (cmd: string, args: string[], opts: { timeout: number; maxBuffer?: number }) => {
  const r = await execTool(cmd, args, opts);
  return { stdout: r.stdout.replace(/\r\n/g, "\n"), stderr: r.stderr.replace(/\r\n/g, "\n") };
};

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
  if (harnesses.includes("codex") && existsSync(codexCachePath())) {
    try {
      all.push(...codexCatalog(readFileSync(codexCachePath(), "utf8")));
    } catch {}
  }
  if (harnesses.includes("antigravity")) {
    try {
      const { stdout } = await exec("agy", ["models"], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
      all.push(...antigravityCatalog(stdout));
    } catch {}
  }
  // pi's catalog file prices every model it knows (not just logged-in ones): a price reference
  // for harnesses that publish none.
  let references: CatalogModel[] = [];
  if (existsSync(piStorePath())) {
    try {
      references = piStoreModels(readFileSync(piStorePath(), "utf8"));
    } catch {}
  }
  return borrowPrices(all, references);
}

/**
 * List price (USD per 1M tokens) for a model id from pi's catalog file, for harnesses that don't
 * report cost themselves (Codex). Read once and cached; undefined when nobody prices the model.
 */
let refPrices: Map<string, { input: number; output: number; cacheRead?: number }> | undefined;
export function referencePrice(model: string): { input: number; output: number; cacheRead?: number } | undefined {
  if (!refPrices) {
    refPrices = new Map();
    try {
      const store = JSON.parse(readFileSync(piStorePath(), "utf8")) as Record<string, { models?: any[] }>;
      for (const v of Object.values(store)) {
        for (const m of v.models ?? []) {
          if (m.cost && typeof m.cost.input === "number" && !refPrices.has(m.id)) {
            refPrices.set(m.id, { input: m.cost.input, output: m.cost.output ?? 0, cacheRead: m.cost.cacheRead });
          }
        }
      }
    } catch {}
  }
  const id = model.split("/").at(-1)!;
  return refPrices.get(id);
}

/** For tests: forget the cached reference prices. */
export function resetReferencePrices(): void {
  refPrices = undefined;
}

/** Every model in pi's catalog file, available or not. Used only as a price reference. */
export function piStoreModels(storeJson: string): CatalogModel[] {
  const out: CatalogModel[] = [];
  const store = JSON.parse(storeJson) as Record<string, { models?: any[] }>;
  for (const [provider, v] of Object.entries(store)) {
    for (const m of v.models ?? []) {
      out.push({
        harness: "pi", provider, id: m.id, model: `${provider}/${m.id}`, costIn: m.cost?.input, costOut: m.cost?.output,
        reasoning: Boolean(m.reasoning), toolcall: true, thinkingLevels: [],
      });
    }
  }
  return out;
}
