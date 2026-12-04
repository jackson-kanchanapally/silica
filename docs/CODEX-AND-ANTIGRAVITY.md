# Using Silica with Codex CLI and Google Antigravity

This guide covers the two newest harnesses: OpenAI's **Codex CLI** (`codex`) and Google's **Antigravity CLI** (`agy`). It goes from installation to your first task, and covers how to choose a setup, what it costs, and how to fix common problems.

For Silica in general (all commands, configuration, safety, benchmarking), see the [User Guide](GUIDE.md).

- [1. What you get](#1-what-you-get)
- [2. Install and log in](#2-install-and-log-in)
- [3. Check what Silica can see](#3-check-what-silica-can-see)
- [4. Set up a project](#4-set-up-a-project)
- [5. Run a task](#5-run-a-task)
- [5b. Run a task from the chat: `/silica` and `$silica`](#5b-run-a-task-from-the-chat-silica-and-silica)
- [6. Choosing a setup](#6-choosing-a-setup)
- [7. Costs and quotas](#7-costs-and-quotas)
- [8. What Silica does with each tool](#8-what-silica-does-with-each-tool)
- [9. Troubleshooting](#9-troubleshooting)
- [10. Known limitations](#10-known-limitations)

---

## 1. What you get

Silica splits a coding task between a **strong planner** and a **cheap executor**. With these two harnesses you can:

- use **Codex CLI** on your ChatGPT login (or an OpenAI API key) for either role,
- use **Antigravity** on your Google account for either role,
- **mix** them, and mix either with pi or opencode. For example, Antigravity plans and Codex executes.

Silica drives both tools in their official headless modes, with your existing logins. It never sees or stores your credentials.

Tested versions: **Codex CLI 0.173.0**, **Antigravity CLI 1.5.22**. In those tests, a full Silica run on the benchmark's medium task passed all hidden tests with both harnesses.

---

## 2. Install and log in

You need **Node.js 20+**, **git**, and Silica itself (see the [User Guide §3](GUIDE.md#3-install)). Then set up whichever of the two you want.

### Codex CLI

```bash
npm install -g @openai/codex
codex login            # opens a browser: sign in with ChatGPT (or use an API key)
codex login status     # confirm you're logged in
codex exec "Reply with exactly: PONG"   # should print PONG
```

Run `codex` interactively once if you haven't before. It writes `~/.codex/models_cache.json`, the list of models your account can use, and Silica reads that list.

### Google Antigravity CLI

Install Google Antigravity, which ships the `agy` command, following [Google's instructions](https://antigravity.google/docs/cli/headless/). Then:

```bash
agy install            # puts agy on your PATH, if it isn't already
agy                    # start once interactively and sign in with your Google account
agy models             # lists the models your account can use
agy usage              # shows your remaining quota
```

Headless runs (the mode Silica uses) reuse the sign-in from that interactive session. Without it they fail with an `authentication required` error instead of hanging.

---

## 3. Check what Silica can see

```bash
silica models --harness codex
silica models --harness antigravity
silica models                      # everything, from every installed harness
```

Example output from a real account:

```
#  spec                 in/1M  out/1M  thinking
1  codex:gpt-5.6-terra  $2     $12     low,medium,high,xhigh,max  ← planner
2  codex:gpt-5.6-luna   $0.2   $1.2    low,medium,high,xhigh,max
3  codex:gpt-6-luna     $0.1   $0.5    low,medium,high,xhigh,max  ← executor
4  codex:gpt-reserve    ?      ?       low,medium,high,xhigh,max

#  spec                           in/1M  out/1M  thinking
1  antigravity:gemini-4-hydrogen  ?      ?       low,medium,high,xhigh  ← planner
```

How to read this:
- **Specs** have no provider prefix: `codex:<model>` and `antigravity:<model>`. Add a thinking level with a third part: `codex:gpt-5.6-terra:high`.
- **Codex models** come from Codex's own list for your account. That includes models Codex hides from its model picker but that work (`gpt-5.6-terra` above). Codex's internal review helper is left out.
- **Prices**: Codex and Antigravity don't publish prices. Silica borrows list prices from pi's catalog when pi is installed and knows the model. `?` means no price is known anywhere, and such models rank after priced ones.
- **Antigravity** lists effort variants (`gemini-4-hydrogen-low`, `…-high`, …). Silica folds them into one model and sets the level with `--effort`.
- The `thinking` column shows the levels each model accepts. Silica only ever uses those.

---

## 4. Set up a project

From your project's root, with your work committed:

```bash
silica init
```

With no flags, `silica init` ranks **every** model from every installed harness. It pings them strongest-first, skips any your account can't use, and writes the strongest working model as planner and a cheap working model as executor. If you have pi or opencode too, the winner may be on one of those.

To choose the harnesses yourself, pass the specs:

```bash
# Codex only
silica init --planner codex:gpt-5.6-terra:high --executor codex:gpt-6-luna

# Antigravity only (one model family: plan at high effort, execute at low)
silica init --planner antigravity:gemini-4-hydrogen:high --executor antigravity:gemini-4-hydrogen:low

# Mixed: Antigravity plans, Codex executes
silica init --planner antigravity:gemini-4-hydrogen:high --executor codex:gpt-6-luna

# Auto-pick just one role: give the other
silica init --planner codex:gpt-5.6-terra:high
```

Then verify with a real one-line prompt to each model:

```bash
silica doctor --ping
```

```
▸ Harnesses
  ✓ pi 1.1.0
  ✓ opencode 1.19.0
  ✓ codex codex-cli 0.173.0
  ✓ antigravity 1.5.22

▸ Config
  ✓ planner  codex:gpt-5.6-terra:high
  ✓ executor antigravity:gemini-4-hydrogen:low
  verify: npm test
```

The specs are saved in `.silica/config.yaml`. You can edit them there at any time, or override them for one run with `--planner` / `--executor`.

---

## 5. Run a task

Exactly as with any other harness:

```bash
silica run "add a coupon system to the cart: PERCENT10, FLAT500 (min 2000 cents), BOGO-<sku>; add tests"
```

Silica polishes the request, plans, shows you the plan, executes it step by step on a `silica/…` branch, runs your tests after every step, and has the planner review the final diff. Then review and merge the branch, or throw it away:

```bash
git diff main...silica/<branch>
silica report          # tokens and cost per phase and model
silica undo            # discard the run's branch
```

Useful variations:

```bash
silica plan "…"        # stop after the plan, edit .silica/runs/<id>/plan.json, then:
silica exec <id>
silica run --yes "…"   # no approval prompt (scripts / CI)
silica run --executor codex:gpt-5.6-luna "…"   # one-off model override
```

**Real results** (benchmark medium task, hidden tests the models never saw):

| Setup | Hidden tests | Tokens (new / cached / out) | Time |
|---|---|---|---|
| Codex: `gpt-5.6-terra:high` plans, `gpt-6-luna` executes | ✅ 9/9 | 192.9k (97.5k / 88.3k / 7.0k) | 177s |
| Antigravity: `gemini-4-hydrogen` high plans, low executes | ✅ 9/9 | 106.2k (64.7k / 32.2k / 9.3k) | 103s |

---

## 5b. Run a task from the chat: `/silica` and `$silica`

You can also start Silica without leaving the Antigravity or Codex chat, including the Codex VS Code extension. Install the `silica` skill once:

```bash
silica skill install          # installs for every tool set up on this machine
silica skill install --codex  # or pick: --codex, --antigravity, --project (into this repo, to share)
silica skill uninstall        # removes only the files Silica installed
```

Then, in a **new** chat:

| Tool | Type |
|---|---|
| Antigravity | `/silica add a search box that filters products by name; add tests` |
| Codex (CLI or VS Code extension) | `$silica add a search box that filters products by name; add tests` (Codex calls skills with `$`; type `$` to see them) |

What happens:

1. The agent checks Silica is installed and your working tree is clean. If it isn't clean, it asks before committing anything.
2. It runs `silica plan --brief` with your task and shows you the plan, then asks **"Execute this plan?"** Nothing has changed yet.
3. After your yes, it runs `silica exec … --yes --brief` and reports: the branch, changed files, test result, cost, and the commands to keep or discard the work.
4. Say "keep it" or "discard it" and it runs the matching command.

The chat's own (expensive) model never writes the code. It only relays Silica's compact `--brief` output, so it stays cheap.

**Approvals.** Silica needs network access (to call the models) and has to create a git branch, and both tools' sandboxes block those:
- **Codex** asks you to approve running `silica` outside its sandbox. Approve it, optionally for the session. If you decline, Codex stops and explains; it won't do the task itself.
- **Antigravity** reruns the command outside its sandbox on its own, or asks, depending on your permission settings.

Tested end to end in Antigravity (plan → "yes" → working code on a branch, tests passing). In Codex the skill loads and follows the same steps up to the approval prompt, which needs the interactive chat.

## 6. Choosing a setup

| If you have… | Suggested setup | Why |
|---|---|---|
| Codex only | `codex:<strongest>:high` plans, `codex:<cheapest>` executes | a real strong/cheap model split; let `silica init` pick |
| Codex **and pi** with the same OpenAI login | plan through **pi** (`pi:openai-codex/<model>`), execute through either | every Codex CLI call carries ~14.5k tokens of built-in instructions. Planning and review calls are short, so that overhead dominates them, and pi's equivalent call is ~2.5k |
| Antigravity only | the same model, `:high` plans and `:low` executes | your account may offer a single model family, so the saving comes from lower thinking on routine work |
| Antigravity **and** Codex | Antigravity plans, Codex's cheapest model executes | uses your Google quota for the thinking-heavy part and a cheap model for the many execution turns |

`silica bench` measures any setup on your own accounts: Silica vs the strong model alone vs the cheap model alone, scored by hidden tests. Pass the setup with `--planner` / `--executor`:

```bash
silica bench --tasks coupons --configs silica,strong --reps 2 \
  --planner codex:gpt-5.6-terra:high --executor codex:gpt-6-luna
```

---

## 7. Costs and quotas

| | Codex CLI | Antigravity |
|---|---|---|
| What you pay with | your ChatGPT plan's Codex usage, or API credit | your Google account's Antigravity quota (weekly and 5-hour limits) |
| Check remaining | your ChatGPT / OpenAI account pages | `agy usage` |
| Cost in `silica report` | list-price **estimate**, from pi's catalog (if pi is installed) | **unknown** ($0 shown) unless you add a price |
| Out of quota | Silica stops immediately with the provider's message | Silica stops immediately with the provider's message |

To get cost estimates for Antigravity (or override Codex's), add list prices to `.silica/config.yaml` in USD per 1M tokens. The numbers below are placeholders; use the real prices for your model:

```yaml
prices:
  gemini-4-hydrogen: { input: 2, output: 12, cacheRead: 0.2 }   # placeholder values
```

A price you configure is only used when the harness reports no cost itself.

---

## 8. What Silica does with each tool

You don't need this to use Silica, but it helps when debugging.

| | Codex CLI | Antigravity |
|---|---|---|
| Command | `codex exec --json --ephemeral --skip-git-repo-check -C <project>` | `agy --output-format stream-json --print=<prompt>` |
| Planning and review (answer only, no edits) | `--sandbox read-only` | `--mode plan` (answers without running tools) |
| Executing steps | `--sandbox workspace-write` | your account's default mode |
| Thinking level | `-c model_reasoning_effort=<low…max>` | `--effort <low…max>` |
| Very long prompts (> 64 KiB) | sent on stdin (`codex exec -`) | sent on stdin as a stream-json message |
| Your session history | untouched (`--ephemeral`) | headless runs are stateless |

Thinking levels Silica asks for are mapped to what each tool accepts. Neither has `minimal` or `off`, so those become `low`.

---

## 9. Troubleshooting

| Message | Cause | Fix |
|---|---|---|
| `codex not found` / `agy not found` in `silica doctor` | not installed or not on PATH | §2; for `agy`, run `agy install` |
| `The '<model>' model is not supported when using Codex with a ChatGPT account` | that model isn't on your plan | pick another from `silica models --harness codex`; `silica init` skips these automatically |
| `no Codex model cache yet: run \`codex\` once` | Codex hasn't written its model list | run `codex` interactively once |
| `model not found in Codex's model list` / `` model not found in `agy models` `` | typo, or the model isn't on your account | copy the spec from `silica models` |
| `authentication required` (Antigravity) | no cached sign-in | run `agy` interactively once and sign in |
| `usage limit reached`, `quota`, `402`… | out of quota or credit | wait for the reset (`agy usage`), top up, or switch harness |
| `warning: --mode auto is not available for this account` | harmless notice from `agy` | nothing: Silica uses your account's default mode |
| `$silica` / `/silica` isn't recognized | skill not installed, or the chat was open before installing | `silica skill install`, then start a **new** chat |
| Codex says it can't run Silica: escalated commands aren't allowed | you declined the approval, or your Codex settings forbid running outside the sandbox | approve the prompt, or run `silica` in a terminal instead (§5) |
| A step stops with `stalled` | the model provider stopped answering (or, rarely, `agy` waited on a permission it couldn't ask for) | Silica stops it after 5 minutes of silence and continues the escalation ladder. Re-run with `silica exec <id>` if needed |
| Costs show `$0` for Antigravity | Antigravity publishes no prices | add a `prices:` entry (§7) |

Every model call is logged in `.silica/runs/<id>/ledger.jsonl`. Attach it and `run.json` when you report a problem.

---

## 10. Known limitations

- **Codex per-call overhead.** About 14.5k input tokens of built-in instructions on every call, even a one-line answer. Most of it is cached after the first call, but it still makes Codex the expensive route for Silica's short planning and review calls.
- **Antigravity with one model family.** If `agy models` shows a single model, planner and executor are the same model at different efforts. All tokens then count as strong-model tokens in reports, and savings come only from adaptive thinking.
- **No prices for Antigravity**, so savings estimates for it need a `prices:` entry.
- **Model lists change.** Re-run `silica init --force` after your plan changes or new models appear, so Silica re-ranks and re-verifies.
- **Tested versions.** The adapters are tested against Codex CLI 0.173.0 and Antigravity CLI 1.5.22. After upgrading either tool, run `silica doctor --ping`, and `silica bench --reps 1` if you want to confirm results.
