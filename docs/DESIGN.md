# Silica — Design & Plan

> Name: **Silica** (CLI `silica`, npm package `silica-code`; the bare `silica` name is taken on npm).
>
> Status: v0.1 alpha implemented · 2026-12-02. Phase 1 (MVP) and parts of Phase 2 (escalation ladder, executability check, triage, review, all three adapters) are built as a single package under `src/`. The monorepo split in §10 is deferred until the MCP server and plugins exist.
>
> Harness behaviors found during implementation, which adapters must handle:
> - **opencode** silently retries provider errors (e.g. free-tier quota) forever. Silica runs it with `--print-logs --log-level ERROR` and kills it on fatal errors.
> - **pi** reports provider errors inside the stream (`stopReason: "error"`) and still exits 0.
> - **Models inside a harness still try to use tools when none are offered.** With every opencode tool disabled, DeepSeek printed raw tool-call markup instead of an answer (3 of 3 runs). Every tool-less prompt now starts with a fixed "you have no tools" note (4 of 4 valid), and a reply with no JSON at all is asked for again rather than "repaired".
> - **opencode's tool schemas dominate small calls.** A one-line prompt cost 6.1k input tokens with the default tools and 1.9k with `tools: {"*": false}`; an executor turn ~10k vs ~5.4k with an allowlist of the 9 tools it needs.
> - **Windows**: npm installs CLIs as `.cmd` shims, which Node can't spawn without a shell, and cmd.exe can't carry multi-line prompts. Silica follows the shim to the real `.exe` or Node script, passes prompts on stdin (a Windows command line is capped at 32,767 chars), and kills process trees with `taskkill /T`.
> - Models listed by a harness are not necessarily usable on the account (e.g. ChatGPT-login Codex). `silica doctor --ping` sends a real one-line prompt to each role.

## 1. What it is

Silica is an open-source orchestrator that sits **on top of the coding agents you already use**: **pi**, **opencode** and **Codex CLI**. It splits a coding task between two kinds of models:

| Role | Model | What it does | Token profile |
|---|---|---|---|
| **Planner** | Strong, high thinking (e.g. top-tier Claude / GPT / Gemini) | Polishes the request, reads a compact context pack, writes a precise, checkable plan | Few turns, small input, high value per token |
| **Executor** | Cheap/fast (small Claude/GPT, Qwen, DeepSeek, local models…) | Runs the agent loop: reads files, edits, runs tests | Many turns, large input. This is where most tokens go |
| **Reviewer** (optional) | Strong | Reviews the final *diff* against the acceptance criteria | Small input (a diff), high leverage |

**The core bet:** in agentic coding, most tokens are spent in the *execution loop*: re-reading files, tool output, and the transcript re-sent every turn. That work goes to a cheap model. The expensive model only does the part where intelligence matters most: deciding *what* to do and checking *whether it was done*.

### Goals
1. **Quality:** pass rate on real tasks within ~5–10% of running the strong model alone.
2. **Cost:** ≤ 40% of the strong-model-alone cost on medium tasks. *These are targets to measure (§9), not claims.*
3. **Harness-agnostic:** works with pi, opencode and Codex, and the planner and executor may use **different** harnesses (e.g. plan with Codex on a ChatGPT subscription, execute with opencode on a cheap provider).
4. **No new credentials:** Silica never handles API keys. It drives the harnesses, which already hold your auth and subscriptions.
5. **Honest accounting:** every run produces a token and cost ledger and an estimate of what the strong model alone would have cost.

### Non-goals (v1)
- Building another coding agent or tool loop. We orchestrate; harnesses execute.
- A proxy or gateway that rewrites API traffic.
- A GUI. CLI first, with in-harness integrations.

## 2. Why naive "big plans, small executes" fails, and how we handle it

| Failure mode | Mitigation in Silica |
|---|---|
| Planner cost eats the savings on small tasks | **Triage** (§4.2): trivial tasks skip the planner; very hard tasks go straight to the strong model |
| Vague plans: the small model guesses and drifts | **Plan schema** with acceptance criteria, file targets and verify commands per step, plus an **executability check** in which the executor lists its questions *before* starting (§4.4) |
| Small model "finishes" but the work is wrong | **Deterministic verification gates** (tests, typecheck, lint, custom commands) after every step |
| Small model gets stuck in a loop and burns tokens | Per-step **turn and token budgets**, then an **escalation ladder** (§4.6) |
| Transcript bloat across a long task | **Fresh executor session per step** with only that step's context |
| The plan goes stale as the code changes | **Checkpoint replanning**: the planner sees a diff summary and amends only the remaining steps |
| Hidden per-turn overhead (MCP tool schemas, skills, context files) | Executor runs with a **minimal tool surface** (`pi --no-mcp --no-skills`, a restricted opencode agent, etc.) |

## 3. Architecture

```
                    ┌──────────────────────────────────────────────────────────┐
 user prompt ──────▶│ 1. Intake & Polish ──▶ TaskSpec                           │
                    │ 2. Triage ──────────▶ trivial │ standard │ hard           │
                    │ 3. Context Pack (deterministic: repo map, grep, git)     │
                    │ 4. Plan  (PLANNER, high thinking) ──▶ Plan JSON           │
                    │ 5. Executability check (EXECUTOR asks questions)         │
                    │ 6. Approve gate (show plan + cost estimate)              │
                    │ 7. For each step:                                        │
                    │      execute (EXECUTOR) → verify → retry/escalate        │
                    │      checkpoint commit; replan if needed                 │
                    │ 8. Final review (REVIEWER on the diff)                   │
                    │ 9. Ledger & report                                       │
                    └───────────────┬──────────────────────────────────────────┘
                                    │ Runner interface
              ┌─────────────────────┼─────────────────────┐
         pi adapter          opencode adapter        codex adapter
     pi -p --mode json     opencode run --format    codex exec --json
     (or --mode rpc)       json (or serve + SDK)    (--output-schema)
```

### 3.1 Runner (adapter) interface

Every harness is wrapped in the same small interface. The core never knows which harness it is talking to.

```ts
interface Runner {
  id: "pi" | "opencode" | "codex";
  detect(): Promise<{ installed: boolean; version?: string; authed?: boolean }>;
  run(req: RunRequest): AsyncIterable<RunEvent>;   // streamed, normalized events
}

interface RunRequest {
  prompt: string;
  systemAppend?: string;          // role instructions (planner / executor)
  model: string;                  // "provider/model"
  thinking?: "off" | "low" | "medium" | "high" | "max";
  cwd: string;
  tools: "none" | "read-only" | "edit";  // mapped to harness flags
  outputSchema?: JSONSchema;      // for structured planner output
  budget: { maxTurns?: number; maxTokens?: number; timeoutMs: number };
}

type RunEvent =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; summary: string }
  | { type: "usage"; input: number; output: number; cacheRead?: number; cacheWrite?: number; costUsd?: number }
  | { type: "done"; finalText: string; exitCode: number };
```

### 3.2 Adapter mapping (verified against local CLIs: pi 1.1.0, opencode 1.19.0, codex-cli 0.173.0, agy 1.5.22)

| Concern | pi | opencode | Codex CLI | Antigravity (`agy`) |
|---|---|---|---|---|
| Headless run | `pi -p "<prompt>"` | `opencode run "<prompt>"` | `codex exec "<prompt>"` | `agy --print="<prompt>"` |
| Machine output | `--mode json` | `--format json` | `--json` (JSONL) | `--output-format stream-json` |
| Model | `--model provider/id` | `-m provider/model` | `--model <id>` | `--model <id>` |
| Thinking | `--thinking off…max` | `--variant <level>` | `-c model_reasoning_effort=low…max` | `--effort low…max` |
| Extra instructions | `--append-system-prompt` | prompt prefix (agents via `OPENCODE_CONFIG_CONTENT`) | prompt prefix | prompt prefix |
| Restrict tools | `--no-tools`, `--no-mcp`, `--no-skills` | agent permissions | `--sandbox read-only\|workspace-write` | `--mode plan` (no tools) |
| Large prompts | stdin | stdin | `codex exec -` | `--input-format stream-json` on stdin |
| Ephemeral session | `--no-session` | new session per run | `--ephemeral` | stateless by default |
| Usage reporting | per assistant message | per step | per turn (`input_tokens` includes cached) | per step (sums to the result total) |
| Errors | in-stream `stopReason:"error"`, exit 0 | silent retries; caught via `--print-logs` | `error` + `turn.failed`, exit 1 | `result.status != SUCCESS` |
| Model catalog | `--list-models` + `models-store.json` | `models --verbose` | `~/.codex/models_cache.json` | `agy models` |

Adapters pin the harness versions they support. `silica doctor` reports any mismatch, and contract tests per adapter run in CI against the real CLIs.

## 4. Pipeline in detail

### 4.1 Intake & prompt polish → `TaskSpec`

The raw prompt is rewritten into a structured spec. This runs on the **executor model** because it's cheap, and the planner corrects it later if needed.

```yaml
goal: "Add per-IP rate limiting to the public API"
context: "Express app in src/server; Redis already available"
requirements:
  - "Limit 100 req/min per IP on /api/public/*"
  - "Return 429 with Retry-After header"
non_goals: ["No changes to authenticated routes"]
acceptance:
  - "npm test passes"
  - "New tests cover limit exceeded and reset"
assumptions:            # never silently invented; always shown to the user
  - "Use existing Redis client in src/lib/redis.ts"
open_questions: []      # if ambiguity is high → ask the user (max 3) in interactive mode
```

Rule: polishing **clarifies and structures**. It never adds scope. Anything inferred goes under `assumptions` and is visible to the user.

### 4.2 Triage

A cheap classification decides the route (heuristics first, small-model call when unclear):

| Route | Signal | Path |
|---|---|---|
| **trivial** | single file, rename, typo, config tweak | Polished prompt → executor directly. No planner. |
| **standard** | multi-file feature or fix with clear acceptance | Full pipeline |
| **hard** | architecture, concurrency, security-sensitive, novel algorithm, vague spec | Planner writes **code-level guidance** (signatures and key snippets) for risky steps, or the user opts for strong-model execution |

The router logs its decision and the outcome. In Phase 4 those logs train better routing (§8).

### 4.3 Context pack (deterministic, no LLM)

The planner shouldn't spend expensive tokens exploring. Silica builds a budgeted pack (default ~15–25k tokens):
- repo map: file tree plus symbol outline (tree-sitter), ranked by relevance to the TaskSpec keywords
- contents of the top-N relevant files or functions
- `AGENTS.md` / `CLAUDE.md` / README excerpts, package manifest, test command
- `git status` and recent commits touching the relevant files

If the planner needs more, it can request specific files in one extra round (`need_files: [...]`) rather than running a free-form tool loop.

### 4.4 Plan (planner) → `Plan` JSON

```jsonc
{
  "summary": "Add Redis-backed rate limiter middleware for public routes",
  "steps": [
    {
      "id": "s1",
      "title": "Create rate limiter middleware",
      "files": { "create": ["src/middleware/rateLimit.ts"], "read": ["src/lib/redis.ts"] },
      "instructions": "Implement rateLimit({ windowMs, max }) using INCR + EXPIRE on key `rl:<ip>` ...",
      "guidance": "export function rateLimit(opts: { windowMs: number; max: number }): RequestHandler",
      "constraints": ["Do not modify src/lib/redis.ts", "No new dependencies"],
      "acceptance": ["Returns 429 with Retry-After when count > max"],
      "verify": ["npx tsc --noEmit"],
      "depends_on": [],
      "difficulty": "low"          // drives executor choice and budgets
    }
  ],
  "final_verify": ["npm test"],
  "risks": ["Clock skew across instances — acceptable for v1"]
}
```

How detailed the plan is depends on the executor's strength: a weaker executor gets more explicit `instructions` and `guidance`. The planner is told which executor model will run each step.

**Executability check:** before execution, the executor model reads the plan and answers: *"Can you do each step without guessing? List questions."* If it has questions, the planner answers them inline. This costs one cheap call plus one short strong call, and catches most vague plans before tokens are burned.

### 4.5 Execute → verify

For each step, in dependency order:
1. Start a **fresh executor session** with the role prompt, the step, the relevant file list and a one-paragraph summary of previous steps. Never the full prior transcript.
2. Enforce budgets (max turns, tokens, time).
3. Run the step's `verify` commands. Feed back only a **trimmed failure output** (failing test names plus the last ~60 lines), not the whole log.
4. On success, make a **checkpoint commit** on the `silica/<task>` branch so rollback is one command.

Executor prompt template (abridged):
```
You are executing ONE step of a reviewed plan. Do exactly this step; do not refactor or
expand scope. Touch only the listed files unless strictly necessary (then explain why).
When done, reply with: DONE + one-line summary, or BLOCKED + the specific question.
<step json>
```

### 4.6 Escalation ladder

```
executor retry (with trimmed error)  ×2
  → mid-tier model on the same step   ×1
    → planner amends the step (or splits it)   → back to the executor
      → planner model executes the step itself
        → stop and report to the user
```
Each escalation is logged with the reason. Steps that often need escalation help tune routing.

### 4.7 Final review (optional, on by default for standard and hard)

The planner receives the **git diff plus the TaskSpec acceptance list** (not the transcript) and returns `approve` or a list of concrete fix steps, which go back through §4.5. A diff is small, so this is the cheapest high-value use of the strong model.

### 4.8 Ledger & report

Every call records harness, model, phase, step, tokens (input, output, cache) and cost. Cost comes from harness-reported usage when available, otherwise a price table (sourced from models.dev, which opencode also uses). The report shows:

```
Task: add rate limiting              Result: ✅ all checks pass
Phase        Model              In tok   Out tok   Cost
polish       small              3.1k     0.6k      $0.001
plan         strong (high)      21.4k    4.2k      $0.21
execute ×4   small              188k     9.8k      $0.06
review       strong             6.3k     0.9k      $0.05
Total                                              $0.32
Est. strong-only (same transcript size)            $1.41   → 77% saved
```

The "strong-only" figure is an **estimate** and is labeled as one. Real comparisons come from the benchmark (§9).

## 5. Token-saving techniques (summary)

1. Expensive model never runs the tool loop. It sees a curated pack, a plan and a diff.
2. Fresh context per step, with no ever-growing transcript.
3. Minimal executor tool surface: disable MCP, skills and unused tools (their schemas are re-sent every turn).
4. Trimmed tool output for verify failures.
5. **Prompt-cache-friendly ordering**: a stable prefix (role prompt, repo map, plan) and the variable step last, so providers' prompt caching hits across steps.
6. Triage, so the planner is skipped where it doesn't pay.
7. Budgets and early escalation, so stuck loops don't burn tokens.
8. **Relevance-gated context pack**: BM25-style ranking (rare keywords weigh more, long files don't win by size). The token budget is a ceiling, not a target: only clearly relevant files go in full, large half-relevant files and prose docs get an outline instead (the planner can ask for them with `need_files`), and lockfiles and minified bundles are never included. Files shown in full are not repeated in the repo map, which groups paths by directory.
9. **Compact model-facing formats**: specs, plans and steps are rendered as Markdown with empty fields and bookkeeping (route, keywords, ids, `depends_on`) left out, so `guidance` code reaches the executor unescaped. Planner and reviewer are told to omit empty JSON fields, which cuts strong-model output tokens.
10. **Clean tool output**: verify output loses ANSI codes, progress redraws, passing-test lines and repeated lines before a model sees it. Review and amend diffs leave out lockfiles and are cut at file or hunk boundaries.
11. **Lean tool-less calls**: planner, reviewer, polish and check calls run without skills, prompt templates or context files (pi `--no-context-files`, since AGENTS.md/CLAUDE.md are already in the pack). Codex, which has no "no tools" switch, is told not to explore.
12. **No wasted escalation**: a verify command that is missing (exit 127) or refused skips the remaining executor retries and goes straight to the planner's amend, and the executability check is capped at 5 questions.
13. **Thinking only where it pays**: reasoning tokens are billed as output (typically 3-5× input; Amazon Ergo's model card notes an always-reasoning model "uses more output tokens on simple ones"). Polish, the executability check and JSON repair run with thinking off (`policy.helper_thinking`), and the planner answers the executor's questions at a lighter level (`policy.thinking.answer`, via adaptive thinking). Plan, amend and review keep the configured level. The question round itself is skipped for plans of at most two low-difficulty steps.
14. **Deterministic guards (accuracy at no model cost)**: `src/checks.ts` validates every plan, amended step and review fix against the repo before execution (path repair by unique file name, existing "create" → "modify", verify commands for missing package scripts or destructive commands dropped, unresolved paths turned into notes for the executor). A step is never accepted on the model's word alone: steps without verify commands run a fast typecheck/build (`step_verify`, auto-detected, used only if it passes on the untouched code), and a step that names files to create or modify fails if nothing changed or a file to create is missing. Following Amazon Ergo's model card ("code that looks right and fails"; resistance to instructions planted in content it reads), the reviewer gets a short checklist of those failure patterns and every role treats repository content as data.
15. **Focused file views (coarse-to-fine compression, no model needed)**: `src/focus.ts` applies the idea behind LongLLMLingua's question-aware coarse-to-fine compression using code structure instead of a scoring LM. A file is cut into top-level blocks (declarations; headed sections in prose). Blocks that mention the task's keywords stay whole, and the rest shrink to their signature plus "… (N lines not shown)". A large matching class or object is split member by member the same way, and a large matching function keeps only the lines around each match. The keywords are chosen like a question-aware compressor would: the spec's curated keywords, identifiers from the request (`backticked`, camelCase, snake_case), and names in the step's guidance code. A keyword found on more than 20% of a file's lines is ignored there, as IDF does in BM25. Where it applies: in the planner's context pack, a core file over 3k tokens, or one too big for the remaining budget, becomes a focused view if that is at most 60% of the file; the planner can still ask for the whole file with `need_files`. For the executor, files a step only *reads* are focused above 1.5k tokens, while files it *modifies* are always whole, because edit tools need the exact text. Views are deterministic, so prompts keep a stable prefix. On a scripted task over this repo whose steps read the 9k-token `src/pipeline.ts`, executor prompt tokens fell 42% (31.2k → 18.0k) and the planner pack fit two more relevant files in the same budget.
16. **Stable prefixes for provider caching**: Anthropic, OpenAI and vLLM/SGLang only reuse a prefix that is identical token for token. A cache hit costs about 0.1× the input price on Anthropic and OpenAI. Every planner call (plan, answer, amend) starts with the same system role and shared context, and every executor step starts with the same role, goal and requirements. Per-step content comes after that. A test (`focus.test.ts`, "prompt caching") fails if a timestamp, run id or reordering ever breaks this.
17. (Later) **Plan cache**: reuse plans for repeated task shapes, such as "add endpoint like X".

## 6. Integration modes

1. **Standalone CLI** (MVP): `silica run "add rate limiting"`. This mode works with all three harnesses.
2. **MCP server**: `silica mcp` exposes `silica_plan`, `silica_delegate_step` and `silica_report`. Any MCP-capable harness (Codex, opencode, pi) can then let its *strong* session delegate grunt work to a cheap model mid-conversation.
3. **Native integrations** (Phase 3):
   - **pi extension**: a `/silica` command and a `delegate` tool inside the pi TUI (`pi install silica`).
   - **opencode**: ship `silica-planner` and `silica-executor` agent definitions plus a plugin (`opencode plugin silica`), so it works natively with opencode's agent and subagent system.
   - **Codex**: via the MCP server plus an `AGENTS.md` snippet that tells Codex when to delegate.

## 7. Configuration

`.silica/config.yaml` in the repo, which overrides `~/.config/silica/config.yaml`. This matches the schema in `src/config.ts`:

```yaml
# Roles: "harness:provider/model[:thinking]" or { harness, model, thinking }
planner:  codex:<strong-model>:high
executor: opencode:<provider>/<cheap-model>:low
mid:      opencode:<provider>/<mid-model>:medium   # optional escalation tier
# reviewer: <spec>                                 # optional, defaults to planner

budgets:
  context_pack_tokens: 20000     # what the planner sees
  step_max_tool_calls: 40        # runaway-loop guard per executor run
  step_timeout_min: 10
  planner_timeout_min: 10
  task_max_cost_usd: 5           # hard stop

policy:
  approve_plan: true             # human gate before execution (--yes to skip)
  executability_check: true      # skipped automatically for single low-difficulty plans
  final_review: auto             # auto (skip for trivial) | always | never
  executor_retries: 2
  lean_executor: true            # no MCP/skills/plugins for the executor
  git_branch: true
  checkpoint_commits: true
  require_clean_tree: true

verify: ["npm test"]             # auto-detected by `silica init` when empty

prices:                          # optional, USD per 1M tokens, for harnesses that don't report cost
  <model-id>: { input: 1.25, output: 10, cacheRead: 0.125 }
```

Not built yet: named **profiles** (e.g. `default` vs `local`), selected with `--profile`. Until then, use the user-level vs. project-level files and the `--planner/--executor/--mid` flags.

## 8. Safety & trust

- **Work on a branch** (`silica/<slug>`) with checkpoint commits. Never touch the user's working branch directly. `silica undo` resets it.
- Executors run inside the harness's own sandbox and permission model. Silica never enables "auto-approve everything" unless the user opts in.
- Hard **cost ceiling** per task.
- **No telemetry** by default. The ledger stays local (`.silica/runs/`).
- Prompts and plans are stored locally so runs can be inspected, replayed and shared as bug reports (with a redaction pass for secrets).

## 9. Evaluation (what makes this credible as open source)

`silica bench` runs a task suite three ways and publishes the table:

| Config | Pass rate | Total cost | Tokens | Wall time | Escalation rate |
|---|---|---|---|---|---|
| strong-only | baseline | baseline | | | — |
| cheap-only | | | | | — |
| **silica** (strong plans, cheap executes) | target ≥ 90–95% of baseline | target ≤ 40% of baseline | | | |

- **Suite:** ~30 self-contained fixture repos with hidden tests (bug fixes, small features, refactors, multi-file changes), plus an optional SWE-bench-Lite subset.
- Run each config multiple times and report variance, since a single run is noise.
- Every prompt or routing change must not regress the bench. CI runs a small smoke subset.

## 10. Tech choices

- **TypeScript on Node ≥ 20**: same ecosystem as pi and opencode, uses the opencode SDK directly, and distributes via `npx silica`.
- `zod` for TaskSpec and Plan schemas (also exported as JSON Schema for Codex `--output-schema`).
- `execa` for spawning harnesses, `tree-sitter` (WASM) for the repo map, `simple-git` for checkpoints.
- **License: MIT** (chosen for the public repo).
- Monorepo layout:

```
silica/
  packages/
    core/            # pipeline, schemas, ledger, budgets, escalation
    adapters/        # pi, opencode, codex runners + contract tests
    context/         # repo map, relevance ranking, context pack
    cli/             # silica run|plan|exec|report|bench|doctor|init|undo
    mcp/             # MCP server
    integrations/    # pi extension, opencode plugin + agent files, codex AGENTS snippet
  prompts/           # versioned role prompts (polish, plan, executability, execute, review)
  bench/             # fixture repos + runner
  docs/
```

Prompts are **versioned files**, not strings in code, so contributors can improve them through PRs that get checked against the bench.

## 11. CLI surface

```
silica init [--planner S --executor S]   # detect harnesses + test command, write .silica/config.yaml
silica doctor [--ping]      # harnesses, auth, exact model match; --ping sends a real 1-line prompt
silica run "<task>"         # full pipeline
silica plan "<task>"        # stop after the plan (writes .silica/runs/<id>/plan.json)
silica exec [run-id]        # execute a saved (possibly hand-edited) plan; re-runs get a fresh branch
silica report [run-id]      # token/cost ledger
silica undo [run-id]        # delete the run's branches, return to the starting branch/commit
silica bench [--suite smoke]   # planned
silica mcp                     # planned: MCP server
```

## 12. Roadmap

| Phase | Scope | Exit criterion |
|---|---|---|
| **0: Spike** (≈1 week) | Drive pi and opencode headless, parse JSON events and usage; confirm Codex flags. Hand-run 10 tasks: strong-plan + cheap-exec vs strong-only. | Evidence that the core bet holds (or doesn't) before building more |
| **1: MVP** | CLI, config, polish → plan → sequential execute → verify → retry, branch and checkpoints, ledger. **One adapter (opencode or pi)**. | `silica run` completes 70%+ of the smoke suite |
| **2: Robustness** | Triage, executability check, escalation ladder, final review, replanning, all 3 adapters, mixed-harness profiles | Bench table published in the README |
| **3: Integrations** | MCP server, pi extension, opencode plugin and agents, Codex AGENTS snippet; docs site | Usable from inside each harness |
| **4: Smarter** | Parallel independent steps in git worktrees, plan cache, router learning from the run history, cost-aware model picking | Better cost per pass than Phase 2 on the bench |

## 13. Open questions

1. Final name (check npm and GitHub availability).
2. ~~MIT or Apache-2.0~~ Decided: MIT.
3. Should the executability check be on by default, or only for `standard`/`hard`? Decide from bench data.
4. Polish with the cheap model (current default) or with the planner? Measure the quality difference.
5. How much freedom should executors get to touch files outside the plan's `files`? Proposed: allowed, but the change must be justified in the step summary and is flagged in review.
