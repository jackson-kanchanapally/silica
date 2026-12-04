# Silica User Guide

Everything you need to install Silica, set it up with your coding agent, and use it day to day.

- [1. What Silica does](#1-what-silica-does)
- [2. Requirements](#2-requirements)
- [3. Install](#3-install)
- [4. Set up a project](#4-set-up-a-project)
- [5. Your first task](#5-your-first-task)
- [6. Everyday workflows](#6-everyday-workflows)
- [7. Choosing models](#7-choosing-models)
- [8. Configuration reference](#8-configuration-reference)
- [9. Command reference](#9-command-reference)
- [10. Understanding a run](#10-understanding-a-run)
- [11. Safety: what Silica will and won't touch](#11-safety-what-silica-will-and-wont-touch)
- [12. Measuring savings with `silica bench`](#12-measuring-savings-with-silica-bench)
- [13. Troubleshooting](#13-troubleshooting)
- [14. FAQ](#14-faq)

---

## 1. What Silica does

Silica puts two models to work on one coding task:

| Role | Model | Job |
|---|---|---|
| **Planner** | strong and expensive, often with high thinking | writes a precise, step-by-step plan, answers the executor's questions, reviews the final diff |
| **Executor** | cheap and fast | polishes your request, then does the actual work: reads files, edits, runs tests |

Silica doesn't run models itself. It drives the coding agent you already use (**pi**, **opencode** or **Codex CLI**) in headless mode, with that agent's own logins and subscriptions. It never asks for API keys.

A run looks like this:

```
your request
  → polish        cheap model turns it into a clear spec (goal, requirements, acceptance, assumptions)
  → triage        trivial tasks skip the planner entirely
  → plan          strong model writes steps: files, instructions, code guidance, verify commands
  → check         cheap model lists anything unclear; strong model answers
  → approve       you see the plan and confirm
  → execute       cheap model does each step in a fresh session; your tests run after every step
                  failures escalate: retry → mid-tier model → planner rewrites the step → planner does it
  → final verify  full test suite
  → review        strong model reviews the diff against the spec
  → report        tokens and cost per phase and model
```

All changes land on a separate `silica/…` git branch with one commit per step. You review and merge it yourself.

---

## 2. Requirements

- **Node.js 20 or newer** (`node --version`)
- **git** (recommended; without it you lose checkpoints, `undo` and the final review)
- At least one supported agent, **installed and logged in**:

| Agent | Status | Install / log in | Check it works |
|---|---|---|---|
| [pi](https://github.com/badlogic/pi-mono) | supported, tested with 1.1.0 | see pi's docs | `pi --list-models` |
| [opencode](https://opencode.ai) | supported, tested with 1.19.0 | see opencode's docs | `opencode models` |
| [Codex CLI](https://developers.openai.com/codex) | supported, tested with 0.173.0 | `npm install -g @openai/codex`, then `codex login` | `codex exec "say hi"` |
| [Google Antigravity CLI](https://antigravity.google/docs/cli/headless/) (`agy`) | supported, tested with 1.5.22 | install Antigravity, run `agy` once interactively to sign in | `agy models` |

If your agent can't answer a prompt on its own, Silica can't either. Sort out the agent's login first.

**Codex and Antigravity specifics** (full walkthrough: [Using Silica with Codex and Antigravity](CODEX-AND-ANTIGRAVITY.md))
- Codex specs have no provider prefix: `codex:<model>[:thinking]`. Silica reads the models your account can use from `~/.codex/models_cache.json` (written by Codex itself), including usable models Codex hides from its picker. Codex reports no cost; Silica prices its calls from pi's catalog when pi is installed.
- Every Codex CLI call carries about 14.5k tokens of built-in instructions, so short planning and review calls cost more through `codex` than through pi with the same OpenAI login. If you have both, `silica models` lists both routes; consider pi for the planner.
- Antigravity specs: `antigravity:<model>[:thinking]`, e.g. `antigravity:gemini-4-hydrogen:high`. Effort variants listed by `agy models` (`…-low`, `…-high`) are folded into one model, and Silica sets the level with `--effort`.
- An Antigravity account may offer a single model family. Then planner and executor are the same model at different thinking levels, so savings come only from adaptive thinking. Antigravity reports no prices; add a `prices:` entry if you want costs in reports.

---

## 3. Install

Silica isn't on npm yet. Install from source:

```bash
git clone https://github.com/jackson-kanchanapally/silica.git
cd silica
npm install
npm run build
npm link          # makes the `silica` command available everywhere
```

Check it:

```bash
silica --version
silica --help
```

To update later: `git pull && npm install && npm run build`.

> Once published, this becomes `npm install -g silica-code`.

---

## 4. Set up a project

Run these from the root of the project you want Silica to work on.

### 4.1 Initialize: Silica picks your models

```bash
silica init
```

Silica doesn't ship with a "default model". It uses **the best model your own setup can run**:

1. It reads every model your pi/opencode is logged in to (`pi --list-models` plus pi's price catalog, and `opencode models --verbose`).
2. It ranks them by strength. Price is the proxy, because providers charge most for their flagship. Special-purpose models (research agents, computer-use, image, realtime) are excluded.
3. It **pings** the candidates strongest-first and skips any your account can't use. That covers plan restrictions (e.g. a ChatGPT login that can't use a model), exhausted quota, and missing credit. A whole provider is skipped as soon as one of its models reports an account problem.
4. **Planner** = the strongest model that answered, at `high` thinking if that model accepts it. Otherwise it gets the nearest *stronger* level (`xhigh`, then `medium`, `max`…), and only levels the model actually supports are used.
5. **Executor** = the cheapest model that answered, preferring the planner's own provider.

A real run:

```
▸ Finding the best models you can use
  40 usable models found; verifying picks with a one-line prompt each
  planner: trying the strongest models first…
    ✗ pi:openai-codex/gpt-6-astra  Codex error: The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.
    ✗ pi:openai-codex/gpt-5.5  Codex error: The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.
    …
  ✓ planner:  pi:openai-codex/gpt-5.6-terra:xhigh  $2/$12 per 1M in/out · #5 of 40 by strength, strongest that answered
  executor: trying the cheapest models first…
  ✓ executor: pi:openai-codex/gpt-6-luna  $0.1/$0.5 per 1M in/out · cheapest working model from the same provider
  ✓ wrote .silica/config.yaml
  verify: npm test
```

The pings cost a fraction of a cent; failures cost nothing. `init` also:
- detects your test command (`npm test`, `pnpm test`, `cargo test`, `go test ./...`, `pytest`…),
- writes `.silica/config.yaml` and `.silica/.gitignore` (which keeps run logs out of git).

If no test command was detected, add one under `verify:` in the config (see [§8](#8-configuration-reference)). **Silica is much more reliable when it can run your tests.**

Re-run `silica init --force` after you log in to a new provider or your plan changes, so Silica re-picks.

### 4.2 See the ranking, or choose yourself

```bash
silica models                 # every model you can use, strongest first, with prices and thinking levels
silica models --harness opencode
```

```
#   spec                                  in/1M  out/1M  thinking
1   pi:openai-codex/gpt-6-astra           $10    $50     minimal,low,medium,high,xhigh,max  ← planner
5   pi:openai-codex/gpt-5.6-terra         $2     $12     minimal,xhigh,max
14  pi:deepseek/deepseek-v4-pro           $1.32  $3.96   high,max
…
```

The `thinking` column shows the levels each model actually accepts. A level a model doesn't list (e.g. `high` on a model that only offers `minimal,xhigh`) isn't a valid choice for it.

To pick models yourself, pass a **spec**, either to `init` (saved in the config) or to any single command:

```
harness:provider/model[:thinking]
```

| Part | Values |
|---|---|
| `harness` | `pi`, `opencode`, `codex` or `antigravity` |
| `provider/model` | exactly as `silica models` (or your agent) lists it |
| `thinking` (optional) | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |

```bash
silica init --planner pi:<provider>/<model>:high            # auto-picks only the executor
silica run --executor opencode:<provider>/<model> "…"       # one-off override
```

Planner and executor can use **different agents**, e.g. plan with Codex on a subscription and execute with opencode on a cheap provider. Codex and Antigravity specs have no provider prefix (`codex:<model>[:thinking]`, `antigravity:<model>[:thinking]`). Colons inside model names are fine (`opencode:ollama/qwen3:8b`).

### 4.3 Check everything works

```bash
silica doctor --ping
```

```
▸ Harnesses
  ✓ pi 1.1.0
  ✓ opencode 1.19.0
  · codex not found

▸ Config
  ✓ planner  pi:openai-codex/gpt-5.6-terra:xhigh
  ✓ executor pi:openai-codex/gpt-6-luna
  verify: npm test
```

`--ping` sends a one-line prompt to each model (a fraction of a cent). Use it, because it catches problems a plain check can't: a model listed by your agent but not usable on your account, an exhausted quota, or a missing login.

---

## 5. Your first task

Commit or stash your work first. By default Silica refuses to start on a dirty working tree.

```bash
silica run "add a clamp(value, min, max) function to the math module; throw if min > max; add tests"
```

What you'll see (shortened from a real run):

```
▸ Polishing request
  Add a clamp(value, min, max) function to src/math.js, throwing when min > max, with tests.
    • Return min when value is below min, max when above, value otherwise.
    • Throw an error when min > max.
    ~ assume: Bounds are inclusive.
  route: standard

▸ Planning (standard)
  context pack: ~208 tokens, 3 files in full

▸ Executability check (executor reviews the plan)
  ✓ no questions; plan is clear to the executor

▸ Plan
  s1 Implement clamp and add tests [low] ~src/math.js ~test/math.test.js
      verify: npm test
  ? Execute this plan? [Y/n]

▸ Step s1: Implement clamp and add tests
    · read {"path":"src/math.js"}
    · edit {"path":"src/math.js", …}
    · bash {"command":"npm test"}
  ✓ verified: npm test

▸ Final verification
  ✓ npm test

▸ Final review (strong model reviews the diff)
  ✓ approved: The clamp function is implemented and exported correctly…

▸ Token & cost report
phase    model                             calls  input  cache-read  output  cost     time
polish   pi:deepseek/deepseek-flash        1      167    768         1.1k    $0.0010  6s
plan     pi:deepseek/deepseek-v4-pro:high  1      1.5k   512         1.9k    $0.0071  23s
…
✓ done on branch silica/add-a-clamp-value-min-max-func-lh2q.
```

Then review and merge like any branch:

```bash
git diff main...silica/add-a-clamp-value-min-max-func-lh2q
git checkout main && git merge silica/add-a-clamp-value-min-max-func-lh2q
```

Don't like the result? Throw it away:

```bash
silica undo
```

**Tips for good results**
- Say *what* and *how you'll know it's done*: "…and add tests", "must return 429 with Retry-After".
- Name files, functions or modules if you know them.
- Read the `~ assume:` lines. If an assumption is wrong, stop (`n` at the prompt) and rephrase.
- For long requests, put them in a file: `silica run -f task.md`.

---

## 6. Everyday workflows

### 6.1 Plan first, review, then execute

```bash
silica plan "migrate the user settings page to the new form library"
# → prints the plan and saves it to .silica/runs/<id>/plan.json
```

Open `.silica/runs/<id>/plan.json`, adjust anything (instructions, files, verify commands, step order), then:

```bash
silica exec <id>       # or just `silica exec` for the latest run
```

Run IDs look like `20261202-151453-lh2q`; any unique prefix or suffix works (`silica exec lh2q`).

### 6.2 Non-interactive (scripts, CI)

```bash
silica run --yes "fix the failing date parsing test"
```

`--yes` skips the plan approval. Without a terminal and without `--yes`, Silica stops after planning rather than run an unapproved plan. Exit codes: `0` success, `1` failure (including a failed `silica plan`).

### 6.3 Re-running after a failure

If a step fails after the whole escalation ladder, the run stops and saves details to `.silica/runs/<id>/failure-<step>.json`. Fix the cause (or edit `plan.json`) and run:

```bash
silica exec <id>
```

Each `exec` gets a fresh branch (`…-2`, `-3`). Earlier attempt branches are kept and remembered, and `silica undo <id>` removes all of them. If you run `exec` while standing on a previous attempt's branch, the new attempt builds on top of it.

### 6.4 Override models for one run

```bash
silica run --planner codex:<model>:high --executor pi:<provider>/<model> "…"   # specs from `silica models`
silica run --mid pi:<provider>/<model> "…"          # add an escalation tier
silica run --no-review --no-check "…"               # skip review and the executability check
```

### 6.5 See what a run cost

```bash
silica report            # latest run
silica report lh2q       # a specific run
```

---

## 7. Choosing models

| Role | Good choice | Why |
|---|---|---|
| planner | your strongest model, **medium or high** thinking | plans are short but must be right |
| executor | a fast, cheap model that's decent at tool use | it does most of the reading, editing and test runs |
| mid (optional) | something in between | catches steps the executor fails on before paying for the planner |
| reviewer (optional) | defaults to the planner | reviews only the diff, which is cheap |

What we've measured so far (see [§12](#12-measuring-savings-with-silica-bench)):

- **Small tasks**: Silica routes them as *trivial* and skips the planner. That came out about **64% cheaper** than the strong model alone, with the same correctness.
- **High thinking is expensive.** On larger tasks, an `xhigh` planner produced 7–12k output tokens per plan, ~80% of it hidden reasoning (the plan itself was ~2k). That made planning cost about as much as the strong model doing the whole task. Silica handles this with **adaptive thinking** (on by default): the planner model stays your strongest, but standard-task plans, answers and reviews use a lighter level the model accepts. Hard tasks and failure recovery keep the full level.
- Prompt caching makes re-sent context cheap, so output and reasoning tokens usually dominate cost. Keep that in mind when picking thinking levels.

Thinking levels map to each agent's own setting: pi `--thinking`, opencode `--variant` (provider-specific; not every model accepts every level), Codex `model_reasoning_effort`.

---

## 8. Configuration reference

Silica reads `~/.config/silica/config.yaml` (your defaults) and then `.silica/config.yaml` in the project (which wins). Command-line flags win over both.

```yaml
# Roles: "harness:provider/model[:thinking]" or { harness, model, thinking }
planner:  pi:openai-codex/gpt-5.6-terra:xhigh   # written by `silica init`: strongest model that answered
executor: pi:openai-codex/gpt-6-luna           # written by `silica init`: cheapest working model
# mid:      <spec>                             # optional escalation tier
# reviewer: <spec>                             # optional, defaults to planner

budgets:
  context_pack_tokens: 20000   # how much project context the planner gets
  step_max_tool_calls: 40      # stop an executor that's looping
  step_timeout_min: 10         # per executor attempt
  planner_timeout_min: 10      # per planner/reviewer call
  task_max_cost_usd: 5         # hard stop for the whole task

policy:
  approve_plan: true           # ask before executing (--yes skips)
  executability_check: true    # executor reviews the plan first (skipped for 1-step easy plans)
  final_review: auto           # auto = review every non-trivial task against the spec (light thinking for
                               #        standard ones, full after escalation or on hard tasks) | always | never
  executor_retries: 2          # same-model retries before escalating
  lean_executor: true          # run the executor without MCP servers/skills/plugins (fewer tokens per turn)
  adaptive_thinking: true      # same planner model, lighter reasoning for routine phases (only ever lowers)
  thinking:                    # the most each phase may use; snapped to a level the model accepts
    plan_standard: medium      #   planning a standard task (hard tasks keep the configured level)
    answer: low                #   answering the executor's questions
    review: low                #   reviewing a diff (hard tasks keep the configured level)
  inline_files_tokens: 8000    # current contents of a step's files, put in its prompt (0 = off)
  git_branch: true             # work on a silica/… branch
  checkpoint_commits: true     # one commit per completed step
  require_clean_tree: true     # refuse to start with uncommitted changes

verify:                        # run after every step and at the end; auto-detected if empty
  - npm test
  # - npx tsc --noEmit
  # - npm run lint

prices:                        # optional, USD per 1M tokens, for agents that don't report cost (Codex)
  <model-id>: { input: 1.25, output: 10, cacheRead: 0.125 }
```

Notes:
- **`verify`**: plans also contain per-step verify commands chosen by the planner. Commands that look destructive (`rm -rf /`, `sudo`, `git push`, `curl … | sh`…) are refused, never run.
- **`lean_executor`**: turn it off if your executor *needs* an MCP server or skill to do the work.
- **`task_max_cost_usd`** only counts cost the agents report (or that `prices:` lets Silica compute). Subscription-based providers may report `$0`.

---

## 9. Command reference

| Command | What it does |
|---|---|
| `silica init [--planner S] [--executor S] [--mid S] [--force]` | Detect agents and test command, write `.silica/config.yaml` |
| `silica doctor [--ping]` | Check agents, logins and exact model names; `--ping` sends a real one-line prompt |
| `silica run "<task>"` | Full pipeline |
| `silica plan "<task>"` | Stop after planning; plan saved under `.silica/runs/<id>/` |
| `silica exec [run-id]` | Execute a saved (possibly edited) plan |
| `silica report [run-id]` | Token and cost table for a run |
| `silica undo [run-id] [--yes]` | Delete the run's branches and go back to where it started |
| `silica bench [...]` | Compare Silica vs strong-only vs cheap-only on test tasks ([§12](#12-measuring-savings-with-silica-bench)) |
| `silica skill install\|uninstall [--codex] [--antigravity] [--project]` | Add or remove the `silica` skill: `/silica` in Antigravity, `$silica` in Codex ([details](CODEX-AND-ANTIGRAVITY.md#5b-run-a-task-from-the-chat-silica-and-silica)) |

| Flag | Applies to | Meaning |
|---|---|---|
| `--planner S`, `--executor S`, `--mid S` | run, plan, exec, doctor, bench | override models for this command |
| `-y, --yes` | run, exec, undo | skip confirmation |
| `--no-review` | run, exec | skip the final diff review |
| `--no-check` | run, plan | skip the executability check |
| `-f, --file PATH` | run, plan | read the task from a file |
| `-C, --cwd DIR` | all | run as if started in `DIR` |
| `--brief` | run, plan, exec | compact plan/result output instead of the progress log (what the chat skill uses) |
| `-f -` | run, plan | read the task from stdin |

---

## 10. Understanding a run

### Routes

| Route | When | What runs |
|---|---|---|
| `trivial` | small, well-specified change in 1–2 files | polish → execute → verify (no planner, no review) |
| `standard` | normal feature or fix | full pipeline |
| `hard` | architecture, concurrency, security, vague specs | full pipeline; the planner adds code-level guidance; `difficulty: high` steps go to `mid` if configured |

### Files in `.silica/runs/<id>/`

| File | Contents |
|---|---|
| `spec.json` | the polished request |
| `plan.json` | the plan (edit it and `silica exec <id>`) |
| `ledger.jsonl` | one line per model call: phase, model, tokens, cost, time |
| `run.json` | status, branches, starting point |
| `failure-<step>.json` | the last failure of a step that couldn't be completed |

Statuses: `planning`, `planned`, `executing`, `done`, `failed`, `budget-exceeded`, `aborted`.

### Reading the report

```
phase    model                             calls  input  cache-read  output  cost     time
execute  pi:deepseek/deepseek-flash        1      3.1k   10.4k       753     $0.0019  5s
```

- **input**: uncached input tokens; **cache-read**: input served from the provider's prompt cache (much cheaper); **output**: includes reasoning tokens.
- The "if the planner model had done the execution itself" line is a rough estimate. Use `silica bench` for real comparisons.

---

## 11. Safety: what Silica will and won't touch

- **Your branch is never modified.** Work happens on `silica/<task>-<id>`, with one commit per step.
- **`silica undo`** deletes the run's branches. It only discards uncommitted changes when you're *on* one of the run's branches; if you're elsewhere, your checkout is left alone. It always asks first (use `--yes` in scripts).
- **Files sent to models**: Silica builds the planner's context from files *inside your project only*. It refuses paths that escape the project (`../`, absolute paths, symlinks pointing outside) and never sends `.env*`, private keys, `.npmrc`/`.netrc`, `.ssh/`, `.aws/` or `.git/` internals. The executor runs inside your agent's normal permission and sandbox model.
- **Commands**: per-step verify commands that look destructive are refused.
- **Costs**: `budgets.task_max_cost_usd` is a hard stop.
- **No telemetry.** Run logs stay in `.silica/runs/` on your machine.

---

## 12. Measuring savings with `silica bench`

`silica bench` runs built-in tasks (small, medium, large) three ways and scores each run with **hidden tests** the models never see:

- `silica`: your planner + executor through Silica
- `strong`: your planner model doing the whole task alone
- `cheap`: your executor model doing the whole task alone

```bash
silica bench --check                       # free: validate the tasks themselves
silica bench --reps 2                      # all tasks × 3 configs × 2 repetitions
silica bench --tasks coupons --configs silica,strong --reps 3
silica bench --planner pi:<provider>/<model>:medium   # try a different planner thinking level
```

It costs real tokens: each run is a full agent session. Results are saved to `.silica/bench/<timestamp>/` (`report.md`, `results.json`). If a provider runs out of credit mid-benchmark, the benchmark stops and those runs are excluded from the pass rates rather than counted as failures.

---

## 13. Troubleshooting

| Message | Cause | Fix |
|---|---|---|
| `No planner/executor configured` | no config yet | `silica init` |
| `planner is still the placeholder …` | `init` found no working model for that role | log in to a provider in pi/opencode, then `silica init --force`, or set it by hand from `silica models` |
| `model not found in pi --list-models` / `opencode models` | typo or wrong provider prefix | copy the exact id from the list |
| `ping failed: … not supported when using Codex with a ChatGPT account` | model listed but not available on your account | choose another model; `silica doctor --ping` to confirm |
| `usage limit reached`, `Insufficient Balance`, `402`, `quota` | provider out of quota or credit | top up or switch provider; Silica stops immediately instead of retrying |
| `ping failed: empty reply twice` | the model answered with reasoning only | retry; if it persists, lower its thinking level |
| `Working tree has uncommitted changes` | dirty tree | commit or stash, or set `policy.require_clean_tree: false` |
| `Plan approval needed but no terminal is attached` | running from a script | add `--yes` |
| `Task cost $… exceeded budget $…` | hit `task_max_cost_usd` | raise it, or use cheaper models / lower thinking |
| `step s2 failed after N attempts` | the step failed even after the full escalation ladder (5 attempts, 6 with a `mid` model) | see `failure-s2.json`, then fix the cause or edit `plan.json`, and `silica exec <id>` |
| `… keeps trying to call tools instead of answering` | a model ignores "no tools" in planning/review steps | use a different model for that role |
| `refused to run: command looks destructive` | a plan's verify command matched the safety filter | edit the command in `plan.json` |
| `not a git repository: no checkpoints…` | project isn't a git repo | `git init && git add -A && git commit -m init` for full features |

Still stuck? Every model call is in `.silica/runs/<id>/ledger.jsonl`; run with `NO_COLOR=1` and attach the output and `run.json` when you open an issue.

---

## 14. FAQ

**Does Silica send my code anywhere?**
Only to the model providers your agent already uses: part of your project (the planner's context pack, sensitive files excluded) and whatever files the executor reads while working. Silica itself has no server and no telemetry.

**Do I need API keys?**
No. Silica uses your agent's existing login. If `pi` / `opencode` / `codex` works on its own, Silica works.

**Can I use local models?**
Yes, if your agent supports them (e.g. `opencode:ollama/qwen3:8b`). A local executor plus a hosted planner is a natural fit.

**Does it work without git?**
Yes, but there are no checkpoints, no branch, no `undo` and no final review (it needs a diff). Strongly recommended to use git.

**Will it always save money?**
No. Trivial tasks skip the planner and are reliably cheaper. On larger tasks, savings depend on how much the planner's thinking costs compared with the execution it offloads. Measure your own setup with `silica bench`.

**Can I stop a run?**
Yes, Ctrl-C. Silica kills the agent processes it started. Completed steps are already committed on the run's branch; resume with `silica exec <id>` or discard with `silica undo <id>`.
