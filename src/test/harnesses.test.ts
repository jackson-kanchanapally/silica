import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { antigravityAdapter } from "../adapters/antigravity.js";
import { codexAdapter } from "../adapters/codex.js";
import { PROMPT_ARG_LIMIT, type Adapter, type ParseState } from "../adapters/runner.js";
import { parseModelSpec } from "../config.js";
import {
  antigravityCatalog, borrowPrices, codexCatalog, executorCandidates, plannerThinking, rankByStrength, type CatalogModel,
} from "../models.js";
import type { RunEvent, RunRequest } from "../types.js";

const feed = (a: Adapter, lines: unknown[]) => {
  const state: ParseState = { texts: [], textsSinceLastTool: [] };
  const events: RunEvent[] = [];
  for (const l of lines) {
    for (const e of a.parse(l, state)) {
      events.push(e);
      if (e.type === "text") { state.texts.push(e.text); state.textsSinceLastTool.push(e.text); }
      if (e.type === "tool") state.textsSinceLastTool = [];
    }
  }
  return { events, final: a.finalText(state), of: <T extends RunEvent["type"]>(t: T) => events.filter((e) => e.type === t) as Extract<RunEvent, { type: T }>[] };
};
const req = (over: Partial<RunRequest> = {}): RunRequest => ({
  prompt: "do it", spec: { harness: "antigravity", model: "gemini-4-hydrogen", thinking: "high" }, cwd: "/w", tools: "edit", timeoutMs: 1, ...over,
});

// ── Captured from agy 1.5.22 (`agy --print=… --output-format stream-json`), trimmed ──
const AGY_TOOL_RUN = [
  { event: "init", conversation_id: "c", init: { model: "gemini-4-hydrogen-low", cwd: "/w", tools: ["write_file", "run_command"] } },
  { event: "step_update", step_update: { step_index: 0, state: "DONE", step_type: "user_input" } },
  { event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 12227, output_tokens: 272, thinking_tokens: 170, cache_read_tokens: 0, total_tokens: 12499 } } },
  { event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: "/w/a.txt" } } } },
  { event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "tool", tool_name: "write_file" } },
  { event: "step_update", step_update: { step_index: 3, state: "DONE", step_type: "agent_response", usage: { input_tokens: 2404, output_tokens: 52, thinking_tokens: 8, cache_read_tokens: 10178, total_tokens: 2456 } } },
  { event: "step_update", step_update: { step_index: 4, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "cat a.txt" } } } },
  { event: "step_update", step_update: { step_index: 4, state: "DONE", step_type: "tool", tool_name: "run_command" } },
  { event: "step_update", step_update: { step_index: 5, state: "ACTIVE", step_type: "agent_response", text_delta: "DONE" } },
  { event: "step_update", step_update: { step_index: 5, state: "DONE", step_type: "agent_response", text_delta: "\n", usage: { input_tokens: 2195, output_tokens: 9, thinking_tokens: 7, cache_read_tokens: 10533, total_tokens: 2204 } } },
  { event: "result", result: { status: "SUCCESS", response: "DONE\n", num_turns: 1, usage: { input_tokens: 16826, output_tokens: 333, thinking_tokens: 185, cache_read_tokens: 20711, total_tokens: 17159 } } },
];

// ── Captured from codex-cli 0.173.0 (`codex exec --json`), trimmed ──
const CODEX_TOOL_RUN = [
  { type: "thread.started", thread_id: "t" },
  { type: "turn.started" },
  { type: "item.started", item: { id: "item_0", type: "command_execution", command: "/bin/zsh -lc \"printf 'hi' > a.txt && cat a.txt\"", status: "in_progress" } },
  { type: "item.completed", item: { id: "item_0", type: "command_execution", aggregated_output: "hi", exit_code: 0, status: "completed" } },
  { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "DONE" } },
  { type: "turn.completed", usage: { input_tokens: 30229, cached_input_tokens: 25600, cache_write_input_tokens: 0, output_tokens: 48, reasoning_output_tokens: 0 } },
];
const CODEX_FAILED = [
  { type: "thread.started", thread_id: "t" },
  { type: "item.completed", item: { id: "item_0", type: "error", message: "Model metadata for `gpt-6-astra` not found. Defaulting to fallback metadata; this can degrade performance and cause issues." } },
  { type: "turn.started" },
  { type: "error", message: "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account." },
  { type: "turn.failed", error: { message: "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account." } },
];

describe("antigravity adapter", () => {
  test("per-step usage sums to the run's real totals (the result envelope isn't double counted)", () => {
    const r = feed(antigravityAdapter, AGY_TOOL_RUN);
    const u = r.of("usage").reduce((a, e) => ({ in: a.in + e.usage.input, out: a.out + e.usage.output, cache: a.cache + e.usage.cacheRead }), { in: 0, out: 0, cache: 0 });
    assert.deepEqual(u, { in: 16826, out: 333, cache: 20711 }); // = result.usage
    assert.deepEqual(r.of("tool").map((t) => t.name), ["write_file", "run_command"]);
    assert.equal(r.final, "DONE");
  });

  test("text-only run (agy probe: PONG) and non-SUCCESS results", () => {
    const pong = feed(antigravityAdapter, [
      { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "PONG" } },
      { event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "\n", usage: { input_tokens: 12212, output_tokens: 15, cache_read_tokens: 0 } } },
      { event: "result", result: { status: "SUCCESS", response: "PONG\n" } },
    ]);
    assert.equal(pong.final, "PONG");
    assert.equal(pong.of("text").length, 1, "envelope response not duplicated");
    const bad = feed(antigravityAdapter, [{ event: "result", result: { status: "ERROR", response: "", error: "invalid model selection (--model nope)" } }]);
    assert.match(bad.of("error")[0]!.text, /invalid model selection/);
    const envelopeOnly = feed(antigravityAdapter, [{ event: "result", result: { status: "SUCCESS", response: "OK" } }]);
    assert.equal(envelopeOnly.final, "OK");
  });

  test("build: model, effort, plan mode for tool-less phases, prompt via --print=", () => {
    const edit = antigravityAdapter.build(req());
    assert.deepEqual(edit.args.slice(0, 6), ["--output-format", "stream-json", "--model", "gemini-4-hydrogen", "--effort", "high"]);
    assert.ok(!edit.args.includes("--mode"), "edit phases use the account's default mode");
    const ro = antigravityAdapter.build(req({ tools: "none", spec: { harness: "antigravity", model: "m", thinking: "minimal" } }));
    assert.ok(ro.args.join(" ").includes("--mode plan"));
    assert.ok(ro.args.join(" ").includes("--effort low"), "minimal → low (agy has no minimal)");
    const flagLike = antigravityAdapter.build(req({ prompt: "-rf looks like a flag" }));
    if (process.platform === "win32") {
      // Windows sends every prompt on stdin (32,767-char command-line cap), as one stream-json message.
      assert.deepEqual(edit.args.slice(-2), ["--input-format", "stream-json"]);
      assert.deepEqual(JSON.parse(edit.stdin!), { event: "user", message: { content: "do it" } });
      assert.equal(JSON.parse(flagLike.stdin!).message.content, "-rf looks like a flag");
    } else {
      assert.equal(edit.args.at(-1), "--print=do it");
      assert.equal(flagLike.args.at(-1), "--print=-rf looks like a flag");
    }
  });

  test("big prompts go over stdin as one stream-json user message (verified with 150 KB)", () => {
    const big = "y".repeat(PROMPT_ARG_LIMIT + 10);
    const cmd = antigravityAdapter.build(req({ prompt: big, systemAppend: "ROLE" }));
    assert.ok(cmd.args.join(" ").includes("--input-format stream-json"));
    assert.ok(!cmd.args.some((a) => a.startsWith("--print")), "no --print: the docs say flag prompts are dropped with stream input");
    const msg = JSON.parse(cmd.stdin!);
    assert.equal(msg.event, "user");
    assert.ok(msg.message.content.startsWith("ROLE") && msg.message.content.endsWith(big));
  });

  test("auth and quota problems are fatal", () => {
    assert.ok(antigravityAdapter.fatal!("Error: authentication required. Run `agy` once interactively to sign in."));
    assert.ok(antigravityAdapter.fatal!("weekly quota exhausted"));
    assert.equal(antigravityAdapter.fatal!("warning: --mode auto is not available for this account; continuing in the default mode."), undefined);
  });
});

describe("codex adapter (verified against codex-cli 0.173.0)", () => {
  test("tool run: commands, final message, usage with cached input split out", () => {
    const r = feed(codexAdapter, CODEX_TOOL_RUN);
    assert.equal(r.of("tool").length, 1);
    assert.equal(r.final, "DONE");
    const u = r.of("usage")[0]!.usage;
    assert.deepEqual([u.input, u.cacheRead, u.output], [30229 - 25600, 25600, 48]);
  });

  test("unsupported model: the error is surfaced, the metadata warning is not", () => {
    const r = feed(codexAdapter, CODEX_FAILED);
    const errs = r.of("error").map((e) => e.text);
    assert.equal(errs.length, 2);
    assert.ok(errs.every((e) => /not supported when using Codex with a ChatGPT account/.test(e)));
    assert.ok(codexAdapter.fatal!(errs[0]!));
  });

  test("build: ephemeral, effort mapped to codex's levels (no minimal), sandbox per phase", () => {
    const a = codexAdapter.build(req({ spec: { harness: "codex", model: "openai/gpt-5.6-terra", thinking: "minimal" }, tools: "none" })).args;
    assert.ok(a.includes("--ephemeral"));
    assert.deepEqual(a.slice(a.indexOf("--model"), a.indexOf("--model") + 2), ["--model", "gpt-5.6-terra"]);
    assert.ok(a.includes('model_reasoning_effort="low"'));
    assert.deepEqual(a.slice(a.indexOf("--sandbox"), a.indexOf("--sandbox") + 2), ["--sandbox", "read-only"]);
    const max = codexAdapter.build(req({ spec: { harness: "codex", model: "gpt-6-luna", thinking: "max" } })).args;
    assert.ok(max.includes('model_reasoning_effort="max"'), "max is a real codex level now");
    assert.ok(max.includes("workspace-write"));
  });
});

describe("codex & antigravity catalogs", () => {
  const CODEX_CACHE = JSON.stringify({ models: [
    { slug: "gpt-reserve", visibility: "hide", supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }] },
    { slug: "gpt-6-luna", visibility: "list", supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"].map((effort) => ({ effort })) },
    { slug: "gpt-5.6-terra", visibility: "hide", supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"].map((effort) => ({ effort })) },
    { slug: "codex-auto-review", visibility: "hide", supported_reasoning_levels: [{ effort: "medium" }] },
  ] });
  const AGY_MODELS = "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\ngemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n";

  test("codex: hidden-but-usable models included, review helper excluded, real reasoning levels", () => {
    const ms = codexCatalog(CODEX_CACHE);
    assert.deepEqual(ms.map((m) => m.model).sort(), ["gpt-5.6-terra", "gpt-6-luna", "gpt-reserve"]);
    const terra = ms.find((m) => m.id === "gpt-5.6-terra")!;
    assert.deepEqual(terra.thinkingLevels, ["low", "medium", "high", "xhigh", "max"]); // "ultra" isn't a Silica level
    assert.equal(plannerThinking(terra), "high");
    assert.deepEqual(codexCatalog("not json"), []);
  });

  test("antigravity: effort variants fold into one model", () => {
    const ms = antigravityCatalog(AGY_MODELS);
    assert.equal(ms.length, 1);
    assert.equal(ms[0]!.model, "gemini-4-hydrogen");
    assert.equal(ms[0]!.name, "Gemini 4 Hydrogen");
    assert.deepEqual(ms[0]!.thinkingLevels, ["low", "medium", "high", "xhigh"]);
  });

  test("prices are borrowed by model id; unknown prices rank after priced models but before free ones", () => {
    const ref: CatalogModel = { harness: "pi", provider: "openai-codex", id: "gpt-5.6-terra", model: "openai-codex/gpt-5.6-terra", costIn: 2, costOut: 12, reasoning: true, toolcall: true, thinkingLevels: [] };
    const free: CatalogModel = { harness: "opencode", provider: "opencode", id: "big-pickle", model: "opencode/big-pickle", costIn: 0, costOut: 0, reasoning: true, toolcall: true, thinkingLevels: [] };
    const all = borrowPrices([...codexCatalog(CODEX_CACHE), ...antigravityCatalog(AGY_MODELS), free], [ref]);
    const terra = all.find((m) => m.id === "gpt-5.6-terra")!;
    assert.deepEqual([terra.costIn, terra.costOut], [2, 12]);
    const ranked = rankByStrength(all).map((m) => m.id);
    assert.equal(ranked[0], "gpt-5.6-terra");
    assert.equal(ranked.at(-1), "big-pickle", "free is last");
    assert.ok(ranked.indexOf("gemini-4-hydrogen") > ranked.indexOf("gpt-5.6-terra"));
    // executor for an unknown-price planner: priced models first, never the planner itself
    const hydrogen = all.find((m) => m.id === "gemini-4-hydrogen")!;
    const ex = executorCandidates(all, hydrogen).map((m) => m.id);
    assert.ok(!ex.includes("gemini-4-hydrogen"));
    assert.equal(ex.at(-1), "big-pickle");
  });

  test("specs for the new harnesses parse", () => {
    assert.deepEqual(parseModelSpec("antigravity:gemini-4-hydrogen:high"), { harness: "antigravity", model: "gemini-4-hydrogen", thinking: "high" });
    assert.deepEqual(parseModelSpec("codex:gpt-5.6-terra:medium"), { harness: "codex", model: "gpt-5.6-terra", thinking: "medium" });
  });
});

describe("pricing harnesses that report no cost", () => {
  test("Codex calls are priced from pi's catalog; config prices win; unknown models stay $0", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Ledger } = await import("../ledger.js");
    const { resetReferencePrices } = await import("../models.js");
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-"));
    writeFileSync(join(dir, "models-store.json"), JSON.stringify({
      "openai-codex": { models: [{ id: "gpt-5.6-terra", cost: { input: 2, output: 12, cacheRead: 0.2 } }] },
    }));
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    resetReferencePrices();
    try {
      const usage = { input: 1_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 0, costUsd: 0 };
      const base = { phase: "plan" as const, role: "planner" as const, durationMs: 1, toolCalls: 0, ok: true, usage };
      const l = new Ledger(join(dir, "ledger.jsonl"), { "gpt-6-luna": { input: 0.1, output: 0.5 } });
      const terra = l.add({ ...base, spec: { harness: "codex", model: "gpt-5.6-terra", thinking: "high" } });
      assert.ok(Math.abs(terra.costUsd - (2 + 1.2 + 0.2)) < 1e-9, `got ${terra.costUsd}`); // in + out + cache
      const luna = l.add({ ...base, spec: { harness: "codex", model: "gpt-6-luna" } });
      assert.ok(Math.abs(luna.costUsd - (0.1 + 0.05 + 0.01)) < 1e-9, "config price table, cacheRead default 10%");
      const hydrogen = l.add({ ...base, spec: { harness: "antigravity", model: "gemini-4-hydrogen" } });
      assert.equal(hydrogen.costUsd, 0);
      const reported = l.add({ ...base, usage: { ...usage, costUsd: 0.5 }, spec: { harness: "codex", model: "gpt-5.6-terra" } });
      assert.equal(reported.costUsd, 0.5, "a harness-reported cost is never overridden");
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
      resetReferencePrices();
    }
  });
});
