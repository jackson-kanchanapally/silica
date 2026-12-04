---
name: silica
description: Hand a coding task to Silica, which has a strong model plan it and a cheaper model write the code on a separate git branch, verified by the project's tests. Use when the user invokes /silica or $silica, or asks to do a task "with Silica".
---

<!-- installed by `silica skill install`; `silica skill uninstall` removes it -->

# Silica

The user's text after `/silica` (or `$silica`) is the **task**. Drop the `/silica` or `$silica` word itself; pass everything after it verbatim. If there is no text, ask what they want built, then continue.

## Rules

- **Don't do the task yourself.** Don't read, write or edit the project's code for it. Silica does the work; your job is to run it, relay its plan and results, and ask the user when a decision is needed. This is what saves tokens.
- **Run `silica` outside the sandbox.** Silica calls model APIs (network) and creates a git branch (writes to `.git`), which a sandbox blocks. Request escalated permissions / to run outside the sandbox for every `silica` command except `silica --version`, with the justification: "Silica calls model APIs and creates a git branch in this repository."
- **Never run `silica plan` or `silica exec` inside the sandbox.** If you can't get permission to run outside it (the user declined, or your settings don't allow it), stop. Tell the user to approve running Silica outside the sandbox, or to run the same command in a terminal, and show them that command.
- Run commands from the project root. Always pass `--brief`. Add no other flags unless the user asks.
- Silica runs take minutes. Use a long command timeout (30 minutes) and let them finish.

## Steps

1. **Check Silica is available:** `silica --version`.
   - If it isn't found, try through the user's interactive shell, which loads tools installed via nvm and similar: `"$SHELL" -ic 'silica --version'`. If that works, run **every** later `silica` command the same way, keeping any heredoc outside the quotes, e.g. `"$SHELL" -ic 'silica plan --brief -f -' <<'SILICA_TASK'`.
   - If neither works, tell the user to install Silica (https://github.com/jackson-kanchanapally/silica, `npm link` after building) and stop.

2. **Check the working tree:** `git status --porcelain`. If anything is listed, tell the user Silica needs a clean working tree (it works on its own branch) and ask whether to commit their changes first. Don't commit without a yes.

3. **Plan.** Pass the task on stdin exactly as the user wrote it:

   ```bash
   silica plan --brief -f - <<'SILICA_TASK'
   <the user's task, verbatim>
   SILICA_TASK
   ```

   The output starts with `SILICA PLAN <run-id>`. Show the user the goal, any assumptions, the numbered steps and the planning cost, briefly. Then ask: **"Execute this plan?"** and wait.
   Skip the question only if the user already said to go ahead without asking.
   If the output starts with `SILICA RESULT: failed`, go to Troubleshooting.

4. **Execute** (after a yes): `silica exec <run-id> --yes --brief`

5. **Report** from the `SILICA RESULT` block: status, branch, changed files, tests, cost, and the `review` / `keep` / `discard` commands. Don't open the diff unless the user asks.

6. **Follow-ups:**
   - Keep the work: run the `keep:` command shown (switches to their branch and merges).
   - Throw it away: `silica undo <run-id> --yes`
   - Review it: show `git diff <base>...<branch>` (or a summary, if it's long).

## Troubleshooting

| Silica says | What to do |
|---|---|
| `No planner/executor configured` or `… is still the placeholder` | Run `silica init` (outside the sandbox; it tests the models, ~1 minute), then retry step 3. |
| `Working tree has uncommitted changes` | Step 2. |
| `usage limit`, `quota`, `402`, `authentication` | Relay the message. The user needs to top up, wait for the reset, or log in to that tool. Don't retry. |
| `SILICA RESULT: failed` after executing | Relay the error and the `failure details` file. Offer to retry with `silica exec <run-id> --yes --brief` after the user adjusts the task or plan, or to discard with `silica undo <run-id> --yes`. |
