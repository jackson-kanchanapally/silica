process.env.SILICA_QUIET = "1";

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { codexAdapter } from "../adapters/codex.js";
import { opencodeAdapter } from "../adapters/opencode.js";
import { piAdapter } from "../adapters/pi.js";
import {
  commonFatal, PROMPT_ARG_LIMIT, PromptTooLargeError, runAdapter, useStdin, type Adapter,
} from "../adapters/runner.js";
import { buildContextPack, readFilesBlock, resolveInside } from "../context.js";
import type { RunEvent, RunRequest } from "../types.js";
import { runVerify } from "../verify.js";
import { tempDir } from "./fake.js";

/**
 * A fake harness: a Node one-liner selected by SCENARIO that prints JSONL like a real CLI.
 * Exercises the real spawn / parse / kill machinery in runAdapter.
 */
const SCRIPT = String.raw`
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const s = process.env.SCENARIO;
  if (s === "basic") {
    out({ t: "usage", in: 100, out: 5 });
    out({ t: "tool", name: "edit" });
    out({ t: "text", v: "thinking out loud" });
    out({ t: "tool", name: "bash" });
    out({ t: "usage", in: 50, out: 7 });
    out({ t: "text", v: "DONE: ok" });
  } else if (s === "echo-input") {
    let input = "";
    if (process.argv.length > 1 && process.argv.at(-1) !== "-") input = process.argv.at(-1);
    else for await (const c of process.stdin) input += c;
    out({ t: "text", v: "LEN=" + Buffer.byteLength(input) + (process.argv.at(-1) === "-" ? " via stdin" : " via argv") });
  } else if (s === "tool-loop") {
    for (let i = 0; i < 10; i++) out({ t: "tool", name: "read" });
    await sleep(30000);
  } else if (s === "grandchild") {
    const { spawn } = await import("node:child_process");
    const g = spawn("sleep", ["30"], { stdio: "ignore" });
    out({ t: "text", v: "PID=" + g.pid });
    await sleep(30000);
  } else if (s === "fatal-stderr") {
    process.stderr.write("level=ERROR Free usage limit reached\n");
    await sleep(30000);
  } else if (s === "fatal-split") {
    process.stderr.write("level=ERROR Free usage li");
    await sleep(150);
    process.stderr.write("mit reached\n");
    await sleep(30000);
  } else if (s === "fatal-no-newline") {
    process.stderr.write("error: usage limit reached");
  } else if (s === "silent") {
    out({ t: "text", v: "started" });
    await sleep(30000); // provider stops answering
  } else if (s === "pipe-holder-exit" || s === "pipe-holder-hang") {
    // A detached helper in its own process group that inherits (and holds) our stdout pipe.
    const { spawn } = await import("node:child_process");
    const h = spawn("sleep", ["30"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
    h.unref();
    out({ t: "text", v: "HOLDER=" + h.pid });
    if (s === "pipe-holder-hang") await sleep(30000);
  } else if (s === "stream-error") {
    out({ t: "error", v: "Codex error: The 'x' model is not supported when using Codex with a ChatGPT account." });
    await sleep(30000);
  }
})();
`;

const scripted: Adapter = {
  id: "scripted",
  binary: process.execPath,
  build(req) {
    const args = ["-e", SCRIPT];
    if (useStdin(req.prompt)) return { cmd: process.execPath, args: [...args, "-"], stdin: req.prompt };
    return { cmd: process.execPath, args: [...args, req.prompt] };
  },
  parse(line) {
    const e = line as any;
    if (e.t === "text") return [{ type: "text", text: e.v }];
    if (e.t === "tool") return [{ type: "tool", name: e.name, summary: "" }];
    if (e.t === "error") return [{ type: "error", text: e.v }];
    if (e.t === "usage") return [{ type: "usage", usage: { input: e.in, output: e.out, cacheRead: 0, cacheWrite: 0, costUsd: 0 } }];
    return [];
  },
  finalText: (s) => s.textsSinceLastTool.join("\n").trim(),
  fatal: (s) => commonFatal(s),
};

const req = (scenario: string, over: Partial<RunRequest> = {}): RunRequest => {
  process.env.SCENARIO = scenario;
  return { prompt: "hi", spec: { harness: "pi", model: "x/y" }, cwd: process.cwd(), tools: "none", timeoutMs: 20_000, ...over };
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await new Promise((r) => setTimeout(r, 50));
  return cond();
};

describe("runAdapter", () => {
  test("normalizes usage, tool calls and the final text", async () => {
    const events: RunEvent[] = [];
    const r = await runAdapter(scripted, req("basic"), (e) => events.push(e));
    assert.equal(r.exitCode, 0);
    assert.equal(r.finalText, "DONE: ok"); // only text after the last tool call
    assert.equal(r.toolCalls, 2);
    assert.deepEqual([r.usage.input, r.usage.output], [150, 12]);
    assert.equal(r.killedReason, undefined);
    assert.equal(events.filter((e) => e.type === "tool").length, 2);
  });

  test("small prompts go via argv (stdin on Windows), large prompts via stdin (no E2BIG)", async () => {
    const small = await runAdapter(scripted, req("echo-input", { prompt: "hello" }));
    // Windows caps a whole command line at 32,767 chars, so every prompt goes on stdin there.
    assert.equal(small.finalText, `LEN=5 via ${process.platform === "win32" ? "stdin" : "argv"}`);
    const big = "x".repeat(PROMPT_ARG_LIMIT * 3) + "✓"; // ~192 KiB: over Linux's 128 KiB per-arg limit
    const r = await runAdapter(scripted, req("echo-input", { prompt: big }));
    assert.equal(r.finalText, `LEN=${Buffer.byteLength(big)} via stdin`);
  });

  test("prompts over the hard cap are rejected before spawning", async () => {
    await assert.rejects(runAdapter(scripted, req("basic", { prompt: "x".repeat(5 * 1024 * 1024) })), PromptTooLargeError);
  });

  test("tool budget kills a runaway loop quickly", async () => {
    const r = await runAdapter(scripted, req("tool-loop", { maxToolCalls: 3 }));
    assert.equal(r.killedReason, "tool-budget");
    assert.ok(r.durationMs < 10_000, `took ${r.durationMs}ms`);
  });

  test("timeout kills the whole process group, grandchildren included", async () => {
    const r = await runAdapter(scripted, req("grandchild", { timeoutMs: 1500 }));
    assert.equal(r.killedReason, "timeout");
    const pid = Number(/PID=(\d+)/.exec(r.finalText)?.[1]);
    assert.ok(pid > 0);
    assert.ok(await waitFor(() => !alive(pid)), "grandchild `sleep 30` survived the timeout");
  });

  test("fatal provider error on stderr stops the run immediately", async () => {
    const r = await runAdapter(scripted, req("fatal-stderr"));
    assert.equal(r.killedReason, "fatal");
    assert.match(r.fatalError!, /usage limit reached/i);
    assert.ok(r.durationMs < 10_000);
  });

  test("fatal pattern split across stderr chunks is still detected", async () => {
    const r = await runAdapter(scripted, req("fatal-split"));
    assert.equal(r.killedReason, "fatal");
    assert.match(r.fatalError!, /usage limit reached/i);
  });

  test("fatal pattern on a final line without a newline is detected at exit", async () => {
    const r = await runAdapter(scripted, req("fatal-no-newline"));
    assert.match(r.fatalError ?? "", /usage limit reached/i);
  });

  test("synchronous spawn() throws become exit 127 (no exception escapes)", async () => {
    // A NUL byte in argv makes spawn() throw synchronously, the same path as EPERM/EACCES in sandboxes.
    const bad: Adapter = { ...scripted, build: () => ({ cmd: process.execPath, args: ["-e", "1", "a\u0000b"] }) };
    const events: RunEvent[] = [];
    const r = await runAdapter(bad, req("basic"), (e) => events.push(e));
    assert.equal(r.exitCode, 127);
    assert.match(r.error!, /failed to start/);
    assert.ok(events.some((e) => e.type === "stderr"));
  });

  test("stall watchdog: no output for the idle timeout stops the run early", async () => {
    const r = await runAdapter(scripted, req("silent", { idleTimeoutMs: 800 }));
    assert.equal(r.killedReason, "stalled");
    assert.ok(r.durationMs < 10_000, `took ${r.durationMs}ms`);
  });

  // Regression: on a real run, attempts lasted 977-1082s against a 600s timeout because a
  // process outside the killed group kept the stdout pipe open, so 'close' never fired.
  const killHolder = (text: string) => {
    const pid = Number(/HOLDER=(\d+)/.exec(text)?.[1]);
    if (pid) try { process.kill(pid, "SIGKILL"); } catch {}
  };

  test("timeout is enforced even when a detached helper holds the output pipe", async () => {
    const r = await runAdapter(scripted, req("pipe-holder-hang", { timeoutMs: 1000 }));
    killHolder(r.finalText);
    assert.equal(r.killedReason, "timeout");
    assert.ok(r.durationMs < 15_000, `took ${r.durationMs}ms; timeout not enforced`);
  });

  test("a normal exit is not held hostage by a detached helper holding the pipe", async () => {
    const r = await runAdapter(scripted, req("pipe-holder-exit"));
    killHolder(r.finalText);
    assert.equal(r.killedReason, undefined);
    assert.match(r.finalText, /HOLDER=/);
    assert.ok(r.durationMs < 10_000, `took ${r.durationMs}ms`);
  });

  test("fatal error reported inside the event stream is caught too", async () => {
    const r = await runAdapter(scripted, req("stream-error"));
    assert.equal(r.killedReason, "fatal");
    assert.match(r.error!, /not supported/);
  });

  test("missing binary returns exit 127 instead of throwing", async () => {
    const missing: Adapter = { ...scripted, build: () => ({ cmd: "silica-definitely-not-a-binary", args: [] }) };
    const r = await runAdapter(missing, req("basic"));
    assert.equal(r.exitCode, 127);
    assert.equal(r.finalText, "");
  });
});

describe("adapters send large prompts via stdin", () => {
  const big = "y".repeat(PROMPT_ARG_LIMIT + 1);
  const base = { cwd: "/tmp", tools: "edit" as const, timeoutMs: 1 };
  for (const [a, harness] of [[piAdapter, "pi"], [opencodeAdapter, "opencode"], [codexAdapter, "codex"]] as const) {
    test(harness, () => {
      const smallCmd = a.build({ ...base, prompt: "small", spec: { harness, model: "p/m" } });
      if (process.platform === "win32") {
        // Windows: always stdin (32,767-char command-line cap), and the prompt never also lands in argv.
        assert.ok(smallCmd.stdin!.endsWith("small"));
        assert.ok(!smallCmd.args.some((x) => x.endsWith("small")), "prompt also in argv");
      } else {
        assert.equal(smallCmd.stdin, undefined);
        assert.ok(smallCmd.args.at(-1)!.endsWith("small"));
      }
      const cmd = a.build({ ...base, prompt: big, spec: { harness, model: "p/m" } });
      assert.ok(cmd.stdin!.endsWith(big));
      assert.ok(!cmd.args.some((x) => x.length > PROMPT_ARG_LIMIT), "prompt leaked into argv");
      if (harness === "codex") assert.equal(cmd.args.at(-1), "-");
    });
  }
});

// Verify commands run in the platform's shell: sh on POSIX, cmd.exe on Windows. Each test uses
// commands that shell understands and checks the same behaviour on both.
const WIN = process.platform === "win32";
/** Starts a 30 s grandchild process, writes its pid to grand.pid, then waits. */
const GRANDCHILD = WIN
  ? `"${process.execPath}" -e "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});` +
    `require('fs').writeFileSync('grand.pid',String(c.pid));setTimeout(()=>{},30000)"`
  : "sleep 30 & echo $! > grand.pid; wait";
// Node takes longer to start the grandchild than sh does, so Windows gets more time before the timeout.
const GRANDCHILD_TIMEOUT_MS = WIN ? 4000 : 800;
const PASS = WIN ? "exit 0" : "true";
const FAIL_3 = WIN ? "echo boom 1>&2 & exit 3" : "echo boom >&2; exit 3";

describe("verify", () => {
  test("timeout kills the command's whole process group", async () => {
    const cwd = tempDir();
    const t0 = Date.now();
    const r = await runVerify([GRANDCHILD], cwd, GRANDCHILD_TIMEOUT_MS);
    assert.equal(r.ok, false);
    assert.equal(r.failures[0]!.code, 124);
    assert.match(r.failures[0]!.output, /timed out/);
    assert.ok(Date.now() - t0 < GRANDCHILD_TIMEOUT_MS + 7200, "verify did not return promptly");
    const pid = Number(readFileSync(join(cwd, "grand.pid"), "utf8"));
    assert.ok(await waitFor(() => !alive(pid)), "background `sleep 30` survived the verify timeout");
  });

  test("synchronous spawn() throw in a verify command becomes a failure, not an exception", async () => {
    const r = await runVerify(["echo a\u0000b"], tempDir());
    assert.equal(r.ok, false);
    assert.equal(r.failures[0]!.code, 127);
    assert.match(r.failures[0]!.output, /failed to start/);
  });

  test("passing and failing commands", async () => {
    const r = await runVerify([PASS, FAIL_3], tempDir());
    assert.deepEqual(r.ran, [PASS, FAIL_3]);
    assert.equal(r.failures.length, 1);
    assert.equal(r.failures[0]!.code, 3);
    assert.match(r.failures[0]!.output, /boom/);
  });
});

describe("context containment", () => {
  /**
   * A project with a secret next to it and two links that escape to it:
   * - `linkdir/`: a directory link (a junction on Windows, which needs no special rights), always created;
   * - `link.txt`: a file symlink. Windows only allows those with Developer Mode or admin rights, so
   *   there it may be missing (`fileLink: false`); everywhere else it is always created and tested.
   */
  const setup = () => {
    const outer = tempDir();
    const cwd = join(outer, "project");
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "ok.ts"), "export const ok = 1;");
    writeFileSync(join(cwd, ".env"), "API_KEY=sk-secret");
    writeFileSync(join(outer, "outside.txt"), "TOP SECRET OUTSIDE");
    symlinkSync(outer, join(cwd, "linkdir"), "junction"); // "junction" is ignored off Windows: a plain dir symlink
    let fileLink = true;
    try {
      symlinkSync(join(outer, "outside.txt"), join(cwd, "link.txt"));
    } catch (e: any) {
      if (!(WIN && e.code === "EPERM")) throw e;
      fileLink = false;
    }
    return { outer, cwd, fileLink };
  };

  test("resolveInside rejects traversal, absolute paths, escaping symlinks and secrets", () => {
    const { outer, cwd, fileLink } = setup();
    assert.ok(resolveInside(cwd, "src/ok.ts"));
    assert.ok(resolveInside(cwd, "./src/../src/ok.ts"));
    assert.equal(resolveInside(cwd, "../outside.txt"), undefined);
    assert.equal(resolveInside(cwd, join(outer, "outside.txt")), undefined);
    assert.equal(resolveInside(cwd, "linkdir/outside.txt"), undefined);
    if (fileLink) assert.equal(resolveInside(cwd, "link.txt"), undefined);
    assert.equal(resolveInside(cwd, ".env"), undefined);
    assert.equal(resolveInside(cwd, "/etc/passwd"), undefined);
  });

  test("a root-level file whose name starts with '..' is not mistaken for a parent path", () => {
    const { cwd } = setup();
    writeFileSync(join(cwd, "..notes.md"), "fine");
    assert.ok(resolveInside(cwd, "..notes.md"));
    assert.equal(resolveInside(cwd, ".."), undefined);
  });

  test("context pack ranks files by content keywords and includes them in full", () => {
    const { cwd } = setup();
    writeFileSync(join(cwd, "src", "billing.ts"), "export function chargeInvoice() { /* stripe */ }");
    writeFileSync(join(cwd, "src", "other.ts"), "export const unrelated = true;");
    const pack = buildContextPack(cwd, ["stripe invoice"], 5000);
    assert.equal(pack.files[0], "src/billing.ts");
    assert.match(pack.text, /chargeInvoice/);
    assert.doesNotMatch(pack.text, /sk-secret|TOP SECRET/); // .env and the escaping symlink stay out
  });

  test("readFilesBlock never leaks refused files into a prompt", () => {
    const { outer, cwd } = setup();
    const block = readFilesBlock(cwd, ["src/ok.ts", "../outside.txt", "link.txt", "linkdir/outside.txt", ".env", join(outer, "outside.txt"), "nope.ts"], 10_000);
    assert.match(block, /export const ok = 1/);
    assert.doesNotMatch(block, /TOP SECRET|sk-secret/);
    assert.match(block, /### \.\.\/outside\.txt\n\(refused/);
    assert.match(block, /### \.env\n\(refused/);
    assert.match(block, /### linkdir\/outside\.txt\n\(refused/);
    assert.match(block, /### nope\.ts\n\(not found\)/);
  });
});
