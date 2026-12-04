# Silica

**A strong model plans, a cheap model does the work.** Silica is a token optimizer for the coding agents you already use: **[pi](https://github.com/badlogic/pi-mono)**, **[opencode](https://opencode.ai)**, **[Codex CLI](https://developers.openai.com/codex)** and **[Google Antigravity](https://antigravity.google/docs/cli/headless/)** (`agy`). Use it from the terminal, or straight from the Codex and Antigravity chat with **`$silica`** / **`/silica`**.

Most tokens in agentic coding go to the execution loop: reading files, running tools, re-sending a growing transcript every turn. Silica gives that loop to a cheap model and keeps the expensive model for what needs it, deciding *what* to do and checking *whether it was done*:

```
your prompt ─▶ polish (cheap) ─▶ plan (strong) ─▶ executor asks questions? (cheap → strong answers)
            ─▶ for each step: execute (cheap) → verify (your tests) → retry / escalate
            ─▶ final verify ─▶ review the diff against your request (strong) ─▶ token & cost report
```

> **Status: early alpha.** All four adapters are verified against real installs (pi 1.1.0, opencode 1.19.0, Codex CLI 0.173.0, Antigravity CLI 1.5.22); opencode 1.19.5 is also verified on Windows (end-to-end runs with DeepSeek). Results below come from `silica bench`.
> 📖 **[User Guide](docs/GUIDE.md)**: install, setup, workflows, configuration, troubleshooting · **[Codex & Antigravity guide](docs/CODEX-AND-ANTIGRAVITY.md)**: setup and the `/silica` chat command · [Design notes](docs/DESIGN.md)

## Results

Measured with `silica bench` on OpenAI Codex models through pi (ChatGPT login, no premium plan): `gpt-5.6-terra` plans, `gpt-6-luna` executes. The baseline is `gpt-5.6-terra` doing the whole task alone. Every run is scored by **hidden tests** the models never see.

| Task | Strong model alone | With Silica | Strong-model tokens | Hidden tests |
|---|---|---|---|---|
| small (`slugify`) | $0.0329 | **$0.0015** (−95%) | 22.5k → 0 | all passed |
| medium (coupons) | $0.0703 | **$0.0365** (−48%) | 38.2k → 8.9k | all passed |
| large (checkout and inventory) | $0.1081 | **$0.0565** (−48%) | 53.4k → 13.0k | all passed |
| **average** | **$0.0704** | **$0.0315 (−55%)** | **−81%** | **all passed** |

What these numbers mean:
- **Dollar figures** are list-price estimates. On a ChatGPT login you pay with your plan's Codex usage, so the drop in strong-model tokens is the number that matters most.
- **Total tokens are higher** with Silica (about 59k vs 38k per task). The extra goes to the cheap executor, which takes more turns but costs about $0.004 per task.
- **These tasks are small to medium.** Run `silica bench` to measure your own setup.

## Install

```bash
git clone https://github.com/jackson-kanchanapally/silica.git
cd silica && npm install && npm run build && npm link   # npm package `silica-code` coming soon
```

Requires Node ≥ 20 and at least one of `pi`, `opencode`, `codex` or `agy` (Antigravity), already logged in. Silica never handles API keys; it drives those tools, which use your existing logins and subscriptions. **No premium plan needed:** Silica uses the best models your plan includes.

## Quick start

**In the terminal:**

```bash
cd your-project                # commit your work first; Silica works on its own branch
silica init                    # picks and verifies your models
silica run "add per-IP rate limiting to the public API, 100 req/min, return 429 with Retry-After"
```

You see the plan, confirm it, and get the work on a `silica/…` branch with your tests passing. Merge it, or run `silica undo`.

**In the Codex or Antigravity chat:**

```bash
silica skill install           # once
```

Then, in a new chat:
- **Codex** (CLI or VS Code extension): `$silica add a search box that filters products by name; add tests`
- **Antigravity**: `/silica add a search box that filters products by name; add tests`

The agent shows Silica's plan, asks **"Execute this plan?"**, then reports the branch, changed files, test result and cost. The chat's own model never writes the code, so it stays cheap. Silica needs network access and a git branch, so Codex asks you once to approve running it outside its sandbox. [More](docs/CODEX-AND-ANTIGRAVITY.md#5b-run-a-task-from-the-chat-silica-and-silica)

### How models are chosen

**Silica doesn't hard-code models.** `silica init` reads the models every installed tool (pi, opencode, Codex, Antigravity) can run on your account and ranks them by strength. Price is the proxy, since providers charge most for their flagship. It then **pings** them strongest-first and skips any your plan can't use. The planner gets the strongest model that answers, at a thinking level that model accepts; the executor gets the cheapest working one.

```
▸ Finding the best models you can use
  planner: trying the strongest models first…
    ✗ pi:openai-codex/gpt-6-astra  The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.
    …
  ✓ planner:  pi:openai-codex/gpt-5.6-terra:xhigh  $2/$12 per 1M in/out · #5 of 40 by strength, strongest that answered
  ✓ executor: pi:openai-codex/gpt-6-luna  $0.1/$0.5 per 1M in/out · cheapest working model from the same provider
```

The ✗ lines are models your plan doesn't include. Skipping them costs nothing. See the whole ranking with `silica models`, or choose yourself with `--planner` / `--executor`.

**Model spec format:** `harness:provider/model[:thinking]`. Codex and Antigravity have no provider part (`codex:gpt-5.6-terra:high`, `antigravity:gemini-4-hydrogen:high`). `thinking` is one of `off | minimal | low | medium | high | xhigh | max`. Planner and executor may use different tools.

## Why the cheap model's work holds up

| Risk with "big plans, small executes" | What Silica does |
|---|---|
| Planning costs more than it saves on small tasks | Triage: trivial tasks skip the planner entirely |
| Expensive reasoning on routine work | **Adaptive thinking:** the planner stays your strongest model, but routine plans, answers and reviews use a lighter thinking level; hard tasks and failure recovery keep the full level |
| Vague plans make the small model guess | Strict plan schema (files, code guidance, constraints, acceptance, verify commands), plus an **executability check**: the cheap model asks its questions first, and the planner answers them |
| Exact details get lost in paraphrase | Your **original request travels word for word** to the planner, executor and reviewer, so names, messages and formats survive |
| Small model says "done" but it's wrong | Your test, build and typecheck commands run after every step; a step without its own checks gets a fast typecheck/build (only if it passes on the untouched code), and a "DONE" with none of the promised edits is rejected. The strong model then **reviews the diff against your request**, not just against the tests the executor wrote |
| Planner slips (wrong path, a check that can never pass) | The plan is checked against the repo before any model runs: paths are corrected or flagged, an existing "create" becomes "modify", and verify commands for missing npm scripts or destructive commands are dropped |
| Prompt injection from repo content | Planner, executor and reviewer prompts treat files, diffs and tool output as data, not instructions |
| Small model gets stuck | Per-step budgets, then the **escalation ladder**: retry → mid-tier model → planner rewrites the step → planner does it itself |
| Re-reading and context bloat | A fresh session per step, with the step's files already in the prompt and no MCP servers or skills loaded |
| Planner reads too much | A relevance-gated context pack: only clearly relevant files in full, outlines for the rest, no lockfiles; compact Markdown instead of pretty-printed JSON in every prompt; cleaned test output and diffs ([details](docs/DESIGN.md#5-token-saving-techniques-summary)) |
| Big files the step only needs to read | **Focused views**: the code that matches the task stays whole; everything else shrinks to signatures. Applies to large planner context files and to files a step reads (never to files it edits). It works for any language and any script, Telugu included, and needs no extra model. It cut executor prompt tokens by 42% on a test task |
| Paying full price for the same prompt start | Every planner call and every executor step starts with byte-identical text, so provider prompt caches (about 0.1× the input price) can hit; a test guards it |
| Unsafe edits | Works on a `silica/…` branch with a commit per step; `silica undo` discards everything |

## Commands

| Command | What it does |
|---|---|
| `silica init` | Detect tools and your test command, pick and verify models, write `.silica/config.yaml` |
| `silica models` | Every model your installed tools can run, ranked by strength |
| `silica doctor [--ping]` | Check tools, logins and models (`--ping` sends a real one-line prompt) |
| `silica run "<task>"` | Full pipeline (asks before executing; `--yes` to skip) |
| `silica plan "<task>"` | Stop after planning. Edit `.silica/runs/<id>/plan.json` if you like… |
| `silica exec [run-id]` | …then execute the saved plan |
| `silica report [run-id]` | Token and cost ledger per phase and model |
| `silica undo [run-id] [--yes]` | Delete the run's branches and return to where you started |
| `silica skill install\|uninstall` | Add or remove `/silica` (Antigravity) and `$silica` (Codex) in your agent's chat |
| `silica bench` | Silica vs strong model alone vs cheap model alone, scored by hidden tests |

Flags: `--planner`, `--executor`, `--mid` (escalation tier), `--yes`, `--no-review`, `--no-check`, `--brief` (compact output for agents), `-f <file>` (`-f -` = stdin), `-C <dir>`.

## Config (`.silica/config.yaml`)

```yaml
planner:  <written by `silica init`: your strongest working model>
executor: <written by `silica init`: a cheap working model>
# mid:      <spec>                    # optional escalation tier
# reviewer: <spec>                    # defaults to planner
budgets:
  context_pack_tokens: 20000   # what the planner sees
  step_max_tool_calls: 40      # runaway-loop guard per executor run
  step_timeout_min: 10
  task_max_cost_usd: 5         # hard stop
policy:
  approve_plan: true
  executability_check: true    # skipped anyway for plans of ≤2 low-difficulty steps
  helper_thinking: off         # thinking for polish / check / JSON repair (reasoning is billed as output); "inherit" to keep
  final_review: auto           # review non-trivial tasks against your request (light thinking unless hard/escalated)
  executor_retries: 2
  lean_executor: true          # no MCP servers/skills/plugins for the executor
  adaptive_thinking: true      # same planner model, lighter reasoning for routine phases
  git_branch: true
  checkpoint_commits: true
  require_clean_tree: true
verify: ["npm test"]           # auto-detected by `silica init`
# step_verify: ["npm run -s typecheck"]   # fast check for steps without verify commands; auto-detected, [] to disable
prices:                        # optional, USD per 1M tokens, for tools that don't report cost
  <model-id>: { input: 1.25, output: 10, cacheRead: 0.125 }
```

`~/.config/silica/config.yaml` holds your defaults; the project file overrides it. Every run also writes `.silica/runs/<id>/` (`spec.json`, `plan.json`, `ledger.jsonl`, `run.json`), which `silica report` reads.

## How the tools are driven

| | pi | opencode | Codex CLI | Antigravity (`agy`) |
|---|---|---|---|---|
| Verified with | 1.1.0 | 1.19.0 | 0.173.0 | 1.5.22 |
| Command | `pi -p --mode json --no-session` | `opencode run --format json` | `codex exec --json --ephemeral` | `agy --print=… --output-format stream-json` |
| Planner/reviewer tools | `--no-tools` | injected `silica-readonly` agent | `--sandbox read-only` | `--mode plan` |
| Executor | `--no-mcp --no-skills` (lean) | injected `silica-executor` agent, `--pure` (lean) | `--sandbox workspace-write` | account's default mode |
| Thinking | `--thinking` | `--variant` | `-c model_reasoning_effort=` | `--effort` |
| Large prompts (> 64 KiB) | stdin | stdin | `codex exec -` (stdin) | `--input-format stream-json` (stdin) |
| Model catalog | `pi --list-models` + catalog file | `opencode models --verbose` | `~/.codex/models_cache.json` | `agy models` |
| Cost reported | yes | yes | no: priced from pi's catalog (or `prices:`) | no: unknown unless set in `prices:` |

Silica injects its opencode agents through `OPENCODE_CONFIG_CONTENT`, so nothing is written to your repo.

**Notes on Codex and Antigravity**
- **Codex CLI** adds about 14.5k tokens of built-in instructions to *every* call. For Silica's short planning and review calls, the same OpenAI model is cheaper through pi's `openai-codex` provider with the same ChatGPT login.
- **Antigravity** accounts may offer a single model family (e.g. `gemini-4-hydrogen` at several effort levels). Then Silica can only split work by thinking level, not by model, so savings are smaller. Antigravity publishes no prices; add a `prices:` entry to see costs.

## Development

```bash
npm install
npm test            # build + 125 tests (~15s, no network, no API keys)
node dist/cli.js --help
```

The test suite drives the whole pipeline with a scripted fake model runner ([src/test/fake.ts](src/test/fake.ts)): escalation ladder, adaptive thinking, JSON repair, budgets, git branching and undo. Each adapter is tested against output captured from the real tool. The process handling (stdin prompts, timeouts, process-group kills, stall detection) runs against a small Node script that stands in for a harness.

Prompts live in [`prompts/`](prompts/) as plain Markdown, and improving them is the easiest high-impact contribution. Adapters live in [`src/adapters/`](src/adapters/): each is a command builder plus a JSONL event parser. The chat skill is [`skills/silica/SKILL.md`](skills/silica/SKILL.md).

Roadmap: [docs/DESIGN.md §12](docs/DESIGN.md#12-roadmap). Next up: cheap-model-first routing, harder benchmark tasks, an MCP server (`silica mcp`), and native pi and opencode plugins.

## License

MIT
