# Silica

**A strong model plans, a cheap model does the work.** Silica is a token optimizer for the coding agents you already use: **[pi](https://github.com/badlogic/pi-mono)**, **[opencode](https://opencode.ai)**, **[Codex CLI](https://developers.openai.com/codex)** and **[Google Antigravity](https://antigravity.google/docs/cli/headless/)** (`agy`).

Most tokens in agentic coding are spent in the execution loop: reading files, running tools, and re-sending a growing transcript every turn. Silica gives that loop to a cheap model and keeps the expensive model for the parts where intelligence matters most:

```
your prompt ─▶ polish (cheap) ─▶ plan (strong, high thinking) ─▶ executor asks questions? (cheap → strong answers)
            ─▶ for each step: execute (cheap) → verify (your tests) → retry / escalate
            ─▶ final verify ─▶ review the diff (strong) ─▶ token & cost report
```

> **Status: early alpha.** All four adapters are verified against real installs: pi 1.1.0, opencode 1.19.0, Codex CLI 0.173.0, Antigravity CLI 1.5.22. Savings are measured with `silica bench` (see the [User Guide](docs/GUIDE.md)). Design notes: [docs/DESIGN.md](docs/DESIGN.md).

## Why it doesn't just produce worse code

| Problem with "big plans, small executes" | What Silica does |
|---|---|
| Planner cost eats the savings on small tasks | Triage: trivial tasks skip the planner entirely |
| Vague plans make the small model guess | Strict plan schema (files, guidance snippets, constraints, acceptance, verify commands) and an **executability check**: the cheap model lists its questions before starting, and the planner answers them |
| Small model says "done" but it's wrong | Your real test, build and typecheck commands run after every step |
| Small model gets stuck | Per-step tool-call and time budgets, then the **escalation ladder**: retry → mid-tier model → planner rewrites the step → planner does it itself |
| Context bloat | A fresh session per step with only that step's context, a lean tool surface (no MCP or skills), and a stable prompt prefix so provider caching hits |
| Unsafe edits | Works on a `silica/…` branch with a checkpoint commit per step; `silica undo` discards everything |

> 📖 **New here? Read the [User Guide](docs/GUIDE.md)**: install, setup, workflows, configuration, troubleshooting.
> Using **Codex CLI** or **Google Antigravity**? See [Using Silica with Codex and Antigravity](docs/CODEX-AND-ANTIGRAVITY.md).

## Install

```bash
git clone https://github.com/jackson-kanchanapally/silica.git
cd silica && npm install && npm run build && npm link   # npm package `silica-code` coming soon
```

Requires Node ≥ 20 and at least one of `pi`, `opencode`, `codex` or `agy` (Antigravity), already logged in. Silica never handles API keys; it drives your harnesses, which use your existing credentials and subscriptions.

## Quick start

```bash
cd your-project
silica init       # picks the strongest model you can use as planner, a cheap one as executor
silica run "add per-IP rate limiting to the public API, 100 req/min, return 429 with Retry-After"
```

**Silica doesn't hard-code models.** `silica init` reads the models your own pi/opencode are logged in to, ranks them by strength (price is the proxy: providers charge most for their flagship), and **pings** them strongest-first. Models your account can't use (plan restrictions, exhausted quota, no credit) are skipped. The planner gets the strongest model that actually answers, at the strongest sensible thinking level *that model accepts*. The executor gets the cheapest working model, preferring the planner's own provider.

```
▸ Finding the best models you can use
  planner: trying the strongest models first…
    ✗ pi:openai-codex/gpt-6-astra  The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.
    …
  ✓ planner:  pi:openai-codex/gpt-5.6-terra:xhigh  $2/$12 per 1M in/out · #5 of 40 by strength, strongest that answered
  ✓ executor: pi:openai-codex/gpt-6-luna  $0.1/$0.5 per 1M in/out · cheapest working model from the same provider
```

See the full ranking any time with `silica models`. To choose yourself, pass `--planner`/`--executor` to `init` or to any command.

### Model spec format

`harness:provider/model[:thinking]`, where `thinking` is one of `off | minimal | low | medium | high | xhigh | max`. Planner and executor may use different harnesses.

## Commands

| Command | What it does |
|---|---|
| `silica init` | Detect harnesses and the test command, pick and verify models, write `.silica/config.yaml` |
| `silica models` | List every model your pi/opencode can use, ranked by strength |
| `silica doctor [--ping]` | Check harnesses, auth and model availability |
| `silica run "<task>"` | Full pipeline (asks for plan approval; `--yes` to skip) |
| `silica plan "<task>"` | Stop after planning. Edit `.silica/runs/<id>/plan.json` if you like… |
| `silica exec [run-id]` | …then execute the saved plan |
| `silica report [run-id]` | Token and cost ledger per phase and model |
| `silica bench` | Run the benchmark: Silica vs the strong model alone vs the cheap model alone, scored by hidden tests |
| `silica skill install` | Add `/silica` (Antigravity) and `$silica` (Codex, incl. the VS Code extension) to your agent's chat ([how](docs/CODEX-AND-ANTIGRAVITY.md#5b-run-a-task-from-the-chat-silica-and-silica)) |
| `silica undo [run-id] [--yes]` | Delete the run's branches and return to where you started (asks first; `--yes` for scripts) |

Flags: `--planner`, `--executor`, `--mid` (escalation tier), `--yes`, `--no-review`, `--no-check`, `-C <dir>`, `-f <task-file>`.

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
  executability_check: true
  final_review: auto           # auto: review non-trivial tasks against the spec (light thinking unless hard/escalated)
  executor_retries: 2
  lean_executor: true          # disable MCP/skills/plugins for the executor
  adaptive_thinking: true      # same planner model, lighter reasoning for routine phases; hard tasks keep full thinking
  git_branch: true
  checkpoint_commits: true
  require_clean_tree: true
verify: ["npm test"]           # auto-detected by `silica init`
prices:                        # optional, USD per 1M tokens, for harnesses that don't report cost (Antigravity; Codex is priced from pi's catalog when available)
  <model-id>: { input: 1.25, output: 10, cacheRead: 0.125 }
```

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

| | pi | opencode | Codex CLI | Antigravity (`agy`) |
|---|---|---|---|---|
| Verified with | 1.1.0 | 1.19.0 | 0.173.0 | 1.5.22 |
| Command | `pi -p --mode json --no-session` | `opencode run --format json` | `codex exec --json --ephemeral` | `agy --print=… --output-format stream-json` |
| Planner/reviewer tools | `--no-tools` | injected `silica-readonly` agent | `--sandbox read-only` | `--mode plan` |
| Executor | `--no-mcp --no-skills` (lean) | injected `silica-executor` agent, `--pure` (lean) | `--sandbox workspace-write` | account's default mode |
| Thinking | `--thinking` | `--variant` | `-c model_reasoning_effort=` | `--effort` |
| Large prompts (> 64 KiB) | stdin | stdin | `codex exec -` (stdin) | `--input-format stream-json` (stdin) |
| Model catalog for `silica models` | `pi --list-models` + catalog file | `opencode models --verbose` | `~/.codex/models_cache.json` | `agy models` |
| Cost reported | yes | yes | no: priced from pi's catalog (or `prices:`) | no: unknown unless set in `prices:` |

Silica injects its opencode agents through `OPENCODE_CONFIG_CONTENT`, so nothing is written to your repo.

**Notes on Codex and Antigravity**
- **Codex CLI** adds about 14.5k tokens of built-in instructions to *every* call. For Silica's tool-less phases (polish, plan, review), the same OpenAI model costs noticeably more through `codex` than through pi's `openai-codex` provider with the same ChatGPT login. Silica's ledger prices Codex calls from pi's catalog, so `silica report` shows that.
- **Antigravity** accounts may offer a single model family (e.g. `gemini-4-hydrogen` at low/medium/high/xhigh effort). Then Silica can only split work by *thinking level*, not by model, so savings come from adaptive thinking, not from a cheaper executor model. Antigravity publishes no prices, so costs show as unknown unless you add a `prices:` entry.

## Development

```bash
npm install
npm test            # build + all tests (~4s, no network, no API keys)
node dist/cli.js --help
```

The test suite drives the whole pipeline with a scripted fake model runner ([src/test/fake.ts](src/test/fake.ts)): escalation ladder, BLOCKED/fatal handling, JSON repair, budgets, git branching and undo. It also exercises the real process machinery (stdin prompts, timeouts and process-group kills, fail-fast errors) through a small Node script standing in for a harness.

Prompts live in [`prompts/`](prompts/) as plain Markdown. Improving them is the easiest high-impact contribution. Adapters live in [`src/adapters/`](src/adapters/): each one is a command builder plus a JSONL event parser.

Roadmap: [docs/DESIGN.md §12](docs/DESIGN.md#12-roadmap). Next up: cheap-model-first routing, harder benchmark tasks, an MCP server (`silica mcp`), and native pi and opencode plugins.

## License

MIT
