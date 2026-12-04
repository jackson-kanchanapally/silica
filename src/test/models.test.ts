import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  executorCandidates, firstWorking, isAccountLevel, lighterThinking, opencodeCatalog, parsePiList, piCatalog, plannerThinking,
  rankByStrength, type CatalogModel,
} from "../models.js";
import { formatSpec } from "../config.js";

// Shapes copied from pi 1.1.0 (`pi --list-models`, ~/.pi/agent/models-store.json) and opencode 1.19.0 (`opencode models --verbose`).
const PI_LIST = `provider      model                 context  max-out  thinking  images
openai-codex  gpt-6-astra           272K     128K     yes       yes
openai-codex  gpt-5.6-terra         272K     128K     yes       yes
openai-codex  gpt-6-luna            272K     128K     yes       yes
deepseek      deepseek-v4-pro       1M       384K     yes       no
deepseek      deepseek-flash        1M       384K     yes       yes
google        deep-research-max     131.1K   65.5K    yes       yes
`;
const PI_STORE = JSON.stringify({
  "openai-codex": { models: [
    { id: "gpt-6-astra", reasoning: true, cost: { input: 10, output: 50 }, thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } },
    { id: "gpt-5.6-terra", reasoning: true, cost: { input: 2, output: 12 }, thinkingLevelMap: { minimal: "minimal", low: null, medium: null, high: null, xhigh: "xhigh", max: "max" } },
    { id: "gpt-6-luna", reasoning: true, cost: { input: 0.1, output: 0.5 } },
  ] },
  deepseek: { models: [
    { id: "deepseek-v4-pro", reasoning: true, cost: { input: 1.32, output: 3.96 }, thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", max: "max" } },
    { id: "deepseek-flash", reasoning: true, cost: { input: 0.3, output: 1.2 }, thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", max: "max" } },
  ] },
  google: { models: [{ id: "deep-research-max", reasoning: true, cost: { input: 2, output: 12 } }] },
});
const OPENCODE = `opencode/big-pickle
{
  "id": "big-pickle",
  "providerID": "opencode",
  "name": "Big Pickle",
  "status": "active",
  "cost": {
    "input": 0,
    "output": 0
  },
  "capabilities": {
    "reasoning": true,
    "toolcall": true
  },
  "release_date": "2025-10-17",
  "variants": {}
}
anthropic/claude-strong
{
  "id": "claude-strong",
  "name": "Claude Strong",
  "status": "active",
  "cost": {
    "input": 5,
    "output": 25
  },
  "capabilities": {
    "reasoning": true,
    "toolcall": true
  },
  "release_date": "2026-05-01",
  "variants": {
    "low": {},
    "high": {},
    "max": {}
  }
}
anthropic/claude-old
{
  "id": "claude-old",
  "status": "deprecated",
  "cost": {
    "input": 15,
    "output": 75
  },
  "capabilities": {
    "reasoning": false,
    "toolcall": true
  }
}
`;

const pi = () => piCatalog(PI_LIST, PI_STORE);
const byId = (ms: CatalogModel[], id: string) => ms.find((m) => m.id === id)!;

describe("model catalogs", () => {
  test("pi: available list joined with catalog prices and thinking levels", () => {
    assert.equal(parsePiList(PI_LIST).length, 6); // header skipped
    const ms = pi();
    const terra = byId(ms, "gpt-5.6-terra");
    assert.deepEqual([terra.costIn, terra.costOut], [2, 12]);
    assert.deepEqual(terra.thinkingLevels, ["minimal", "xhigh", "max"]); // nulls = not accepted
    assert.deepEqual(byId(ms, "deepseek-v4-pro").thinkingLevels, ["high", "max"]);
    assert.equal(terra.model, "openai-codex/gpt-5.6-terra");
  });

  test("pi without a catalog file still lists models (prices unknown)", () => {
    const ms = piCatalog(PI_LIST, undefined);
    assert.equal(ms.length, 6);
    assert.equal(ms[0]!.costOut, undefined);
  });

  test("opencode: parses verbose blocks, skips deprecated models, maps variants to thinking levels", () => {
    const ms = opencodeCatalog(OPENCODE);
    assert.deepEqual(ms.map((m) => m.model), ["opencode/big-pickle", "anthropic/claude-strong"]);
    assert.deepEqual(byId(ms, "claude-strong").thinkingLevels, ["low", "high", "max"]);
    assert.equal(byId(ms, "claude-strong").releaseDate, "2026-05-01");
  });

  test("opencode on Windows: model-name lines end with \\r\\n (real 1.19.5 output shape)", () => {
    // opencode 1.19.5 on Windows prints "provider/model\r\n" then the JSON block with "\n" inside.
    const win = OPENCODE.replace(/^([^\s{}"]+\/[^\s{}"]+)\n/gm, "$1\r\n");
    assert.ok(win.includes("\r\n"));
    assert.deepEqual(opencodeCatalog(win).map((m) => m.model), opencodeCatalog(OPENCODE).map((m) => m.model));
    const allCrlf = OPENCODE.replace(/\n/g, "\r\n");
    assert.deepEqual(opencodeCatalog(allCrlf).map((m) => m.model), ["opencode/big-pickle", "anthropic/claude-strong"]);
  });
});

describe("ranking", () => {
  test("strongest = most expensive; special-purpose and free models don't win", () => {
    const ranked = rankByStrength([...pi(), ...opencodeCatalog(OPENCODE)]);
    assert.equal(ranked[0]!.id, "gpt-6-astra");
    assert.ok(!ranked.some((m) => m.id === "deep-research-max"), "research agents are excluded");
    assert.equal(ranked.at(-1)!.id, "big-pickle", "free models rank last");
    assert.ok(ranked.indexOf(byId(ranked, "claude-strong")) < ranked.indexOf(byId(ranked, "gpt-5.6-terra")));
  });

  test("ties are broken by newer version", () => {
    const mk = (id: string): CatalogModel => ({ harness: "pi", provider: "a", id, model: `a/${id}`, costIn: 5, costOut: 25, reasoning: true, toolcall: true, thinkingLevels: [] });
    assert.deepEqual(rankByStrength([mk("opus-4-5"), mk("opus-4-8"), mk("opus-4-6")]).map((m) => m.id), ["opus-4-8", "opus-4-6", "opus-4-5"]);
  });

  test("planner thinking: high when accepted, otherwise the nearest STRONGER level", () => {
    const ms = pi();
    assert.equal(plannerThinking(byId(ms, "gpt-6-astra")), "high");
    assert.equal(plannerThinking(byId(ms, "deepseek-v4-pro")), "high");
    assert.equal(plannerThinking(byId(ms, "gpt-5.6-terra")), "xhigh"); // only minimal/xhigh/max: not "minimal"
    assert.equal(plannerThinking({ ...byId(ms, "gpt-6-luna"), thinkingLevels: ["low", "medium"] }), "medium");
    assert.equal(plannerThinking({ ...byId(ms, "gpt-6-luna"), reasoning: false }), undefined);
  });

  test("executor: cheapest from the planner's provider first, never the planner itself", () => {
    const ms = pi();
    const c = executorCandidates(ms, byId(ms, "deepseek-v4-pro"));
    assert.equal(c[0]!.id, "deepseek-flash");
    assert.ok(!c.some((m) => m.id === "deepseek-v4-pro"));
    assert.equal(executorCandidates(ms, byId(ms, "gpt-6-astra"))[0]!.id, "gpt-6-luna");
  });
});

describe("verified selection", () => {
  test("ChatGPT-account case: per-model restrictions keep searching the same provider", async () => {
    const ranked = rankByStrength(pi());
    const blocked = new Set(["openai-codex/gpt-6-astra"]);
    const seen: string[] = [];
    const pick = await firstWorking(ranked, async (spec) =>
      blocked.has(spec.model) ? `Codex error: The '${spec.model}' model is not supported when using Codex with a ChatGPT account.` : undefined,
    { thinking: plannerThinking, onAttempt: (m) => seen.push(m.id) });
    assert.equal(pick.model?.id, "gpt-5.6-terra");
    assert.deepEqual(seen, ["gpt-6-astra", "gpt-5.6-terra"]);
    assert.equal(pick.tried.length, 1);
  });

  test("account-level failure (quota / out of credit) skips the rest of that provider", async () => {
    const ranked = rankByStrength(pi());
    const asked: string[] = [];
    const pick = await firstWorking(ranked, async (spec) => {
      asked.push(formatSpec(spec));
      return spec.model.startsWith("openai-codex/") ? "429 You exceeded your current quota" : undefined;
    });
    assert.equal(pick.model?.id, "deepseek-v4-pro");
    assert.equal(asked.filter((a) => a.includes("openai-codex")).length, 1, "only one openai-codex ping");
  });

  test("passes the planner's thinking level to the ping and reports every failure when nothing works", async () => {
    const specs: string[] = [];
    const pick = await firstWorking(rankByStrength(pi()), async (spec) => {
      specs.push(formatSpec(spec));
      return "402 Insufficient Balance";
    }, { thinking: plannerThinking });
    assert.equal(pick.model, undefined);
    assert.equal(pick.tried.length, 2); // one per provider: openai-codex, deepseek
    assert.equal(specs[0], "pi:openai-codex/gpt-6-astra:high");
  });

  test("isAccountLevel separates account problems from per-model restrictions", () => {
    assert.ok(isAccountLevel('402: {"message":"Insufficient Balance"}'));
    assert.ok(isAccountLevel("You exceeded your current quota"));
    assert.ok(isAccountLevel("Free usage limit reached"));
    assert.ok(!isAccountLevel("The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account."));
    assert.ok(!isAccountLevel("model not found"));
  });
});

describe("adaptive thinking", () => {
  test("lighterThinking only ever lowers, and only to levels the model accepts", () => {
    const terra = ["minimal", "xhigh", "max"] as const;
    assert.equal(lighterThinking([...terra], "xhigh", "medium"), "minimal");
    assert.equal(lighterThinking(["low", "medium", "high"], "high", "medium"), "medium");
    assert.equal(lighterThinking(["low", "medium", "high"], "high", "low"), "low");
    assert.equal(lighterThinking(["high", "max"], "high", "medium"), "high"); // nothing lower accepted
    assert.equal(lighterThinking(["high", "max"], "max", "low"), "high");     // lowest accepted is still lower
    assert.equal(lighterThinking(["low", "medium", "high"], "low", "medium"), "low"); // never raises
    assert.equal(lighterThinking(undefined, "xhigh", "low"), "xhigh");     // unknown capabilities
    assert.equal(lighterThinking(["low"], undefined, "low"), undefined);   // nothing configured
  });
});

test("executorCandidates falls back to free models for free-tier-only setups", () => {
  const free = opencodeCatalog(OPENCODE).filter((m) => m.id === "big-pickle");
  const planner = { ...free[0]!, id: "other-free", model: "opencode/other-free" };
  assert.deepEqual(executorCandidates([...free, planner], planner).map((m) => m.id), ["big-pickle"]);
});
