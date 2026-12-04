# Silica

**A strong model plans, a cheap model does the work.** Silica is a token optimizer for the coding agents you already use: **[pi](https://github.com/badlogic/pi-mono)**, **[opencode](https://opencode.ai)** and **[Codex CLI](https://developers.openai.com/codex)**.

Most tokens in agentic coding are spent in the execution loop: reading files, running tools, and re-sending a growing transcript every turn. Silica gives that loop to a cheap model and keeps the expensive model for the parts where intelligence matters most:

```
your prompt ─▶ polish (cheap) ─▶ plan (strong, high thinking) ─▶ executor asks questions? (cheap → strong answers)
            ─▶ for each step: execute (cheap) → verify (your tests) → retry / escalate
            ─▶ final verify ─▶ review the diff (strong) ─▶ token & cost report
```

> **Status: early alpha (v0.1).** pi and opencode adapters are verified against pi 1.1.0 and opencode 1.19.0; opencode 1.19.5 is also verified on Windows (end-to-end runs with DeepSeek). The Codex adapter is built from the docs and not yet verified. The savings claims are targets until `silica bench` exists. See [docs/DESIGN.md](docs/DESIGN.md).

## Why it doesn't just produce worse code

| Problem with "big plans, small executes" | What Silica does |
|---|---|
| Planner cost eats the savings on small tasks | Triage: trivial tasks skip the planner entirely |
| Vague plans make the small model guess | Strict plan schema (files, guidance snippets, constraints, acceptance, verify commands) and an **executability check**: the cheap model lists its questions before starting, and the planner answers them |
| Small model says "done" but it's wrong | Your real test, build and typecheck commands run after every step; a step without its own checks gets a fast typecheck/build (only if it passes on the untouched code), and a "DONE" with none of the promised edits is rejected |
| Planner slips (wrong path, a check that can never pass) | The plan is checked against the repo before any model runs: paths are corrected or flagged, an existing "create" becomes "modify", and verify commands for missing npm scripts or destructive commands are dropped |
| Prompt injection from repo content | Planner, executor and reviewer prompts treat files, diffs and tool output as data, not instructions |
| Small model gets stuck | Per-step tool-call and time budgets, then the **escalation ladder**: retry → mid-tier model → planner rewrites the step → planner does it itself |
| Context bloat | A fresh session per step with only that step's context, a lean tool surface (no MCP or skills), and a stable prompt prefix so provider caching hits |
| Planner reads too much | A relevance-gated context pack: only clearly relevant files in full, outlines for the rest, no lockfiles; compact Markdown instead of pretty-printed JSON in every prompt; cleaned test output and diffs ([details](docs/DESIGN.md#5-token-saving-techniques-summary)) |
| Unsafe edits | Works on a `silica/…` branch with a checkpoint commit per step; `silica undo` discards everything |

## Install

```bash
npm install -g silica-code      # (not yet published; for now: git clone && npm i && npm run build && npm link)
```

Requires Node ≥ 20 and at least one of `pi`, `opencode` or `codex`, already logged in. Silica never handles API keys; it drives your harnesses, which use your existing credentials and subscriptions.

## Quick start

```bash
cd your-project
silica init --planner pi:openai-codex/gpt-5.5:high --executor pi:deepseek/deepseek-flash
silica doctor
silica run "add per-IP rate limiting to the public API, 100 req/min, return 429 with Retry-After"
```

Mix harnesses freely. For example, plan with Codex on your ChatGPT subscription and execute with opencode on a cheap provider:

```bash
silica run --planner codex:gpt-5.5:high --executor opencode:openrouter/qwen/qwen3-coder "…"
```

### Model spec format

`harness:provider/model[:thinking]`, where `thinking` is one of `off | minimal | low | medium | high | xhigh | max`.
List models with `pi --list-models` or `opencode models`.

## Commands

| Command | What it does |
|---|---|
| `silica init` | Detect harnesses and the test command, write `.silica/config.yaml` |
| `silica doctor` | Check harnesses, auth and model availability |
| `silica run "<task>"` | Full pipeline (asks for plan approval; `--yes` to skip) |
| `silica plan "<task>"` | Stop after planning. Edit `.silica/runs/<id>/plan.json` if you like… |
| `silica exec [run-id]` | …then execute the saved plan |
| `silica report [run-id]` | Token and cost ledger per phase and model |
| `silica undo [run-id]` | Delete the run's branch and return to where you started |

Flags: `--planner`, `--executor`, `--mid` (escalation tier), `--yes`, `--no-review`, `--no-check`, `-C <dir>`, `-f <task-file>`.

## Config (`.silica/config.yaml`)

```yaml
planner:  pi:openai-codex/gpt-5.5:high
executor: pi:deepseek/deepseek-flash
mid:      pi:google/gemini-3.5-flash          # optional escalation tier
# reviewer: defaults to planner
budgets:
  context_pack_tokens: 20000   # what the planner sees
  step_max_tool_calls: 40      # runaway-loop guard per executor run
  step_timeout_min: 10
  task_max_cost_usd: 5         # hard stop
policy:
  approve_plan: true
  executability_check: true    # skipped anyway for plans of ≤2 low-difficulty steps
  helper_thinking: off         # thinking for polish / check / JSON repair (reasoning is billed as output); "inherit" to keep
  answer_thinking: low         # cap on planner thinking when it answers the executor's questions
  final_review: auto           # auto (skip for trivial) | always | never
  executor_retries: 2
  lean_executor: true          # disable MCP/skills/plugins for the executor
  git_branch: true
  checkpoint_commits: true
  require_clean_tree: true
verify: ["npm test"]           # auto-detected by `silica init`
# step_verify: ["npm run -s typecheck"]   # fast check for steps without verify commands; auto-detected, [] to disable
prices:                        # optional, USD per 1M tokens, for harnesses that don't report cost (codex)
  gpt-5.5: { input: 1.25, output: 10, cacheRead: 0.125 }
  ergo:    { input: 1, output: 3, cacheRead: 0.03 }   # Amazon Ergo (Bedrock); cached input is 97% off
```

Cached input is far cheaper than fresh input on most providers (Amazon Ergo: 3% of the input price), so Silica keeps every planner prompt's long prefix (role, context pack, spec) byte-identical across plan, answer and amend calls.

`~/.config/silica/config.yaml` provides user-wide defaults; the project file overrides it.

## The report

Every run writes `.silica/runs/<id>/` (`spec.json`, `plan.json`, `ledger.jsonl`, `run.json`) and ends with a table. This one is from a real run that added a `clamp()` function with tests to a small JS project:

```
phase    model                             calls  input  cache-read  output  cost     time
polish   pi:deepseek/deepseek-flash        1      167    768         1.1k    $0.0010  6s
plan     pi:deepseek/deepseek-v4-pro:high  1      1.5k   512         1.9k    $0.0071  23s
check    pi:deepseek/deepseek-flash        1      1.5k   512         691     $0.0009  4s
execute  pi:deepseek/deepseek-flash        1      3.1k   10.4k       753     $0.0019  5s
review   pi:deepseek/deepseek-v4-pro:high  1      1.3k   512         714     $0.0033  11s
TOTAL                                      5      7.5k   12.7k       5.1k    $0.014   49s
```

That task was too small for planning to pay off: the planner and review overhead exceeded what they saved. After that run, triage was tuned, and the same kind of task now takes the trivial route: polish + execute only, **$0.0028, 12s**. Planning pays off on larger tasks, where the execution loop dominates. Measuring exactly where the line falls is what `silica bench` is for.

The "if the planner had done the execution itself" line is a rough estimate (same transcript size, priced at the planner's rates). Real comparisons will come from `silica bench`.

## How the harnesses are driven

| | pi | opencode | Codex |
|---|---|---|---|
| Command | `pi -p --mode json --no-session` | `opencode run --format json` | `codex exec --json` |
| Planner/reviewer tools | `--no-tools` | injected `silica-readonly` agent | `--sandbox read-only` |
| Executor | `--no-mcp --no-skills` (lean) | injected `silica-executor` agent, `--pure` (lean) | `--sandbox workspace-write` |
| Thinking | `--thinking` | `--variant` | `-c model_reasoning_effort=` |

Silica injects its opencode agents through `OPENCODE_CONFIG_CONTENT`, so nothing is written to your repo.

## Development

```bash
npm install
npm test            # build + unit tests
node dist/cli.js --help
```

Prompts live in [`prompts/`](prompts/) as plain Markdown. Improving them is the easiest high-impact contribution. Adapters live in [`src/adapters/`](src/adapters/): each one is a command builder plus a JSONL event parser.

Roadmap: [docs/DESIGN.md §12](docs/DESIGN.md#12-roadmap). Next up: `silica bench` (pass rate and cost vs strong-only and cheap-only), Codex verification, an MCP server (`silica mcp`), and native pi and opencode plugins.

## License

MIT
