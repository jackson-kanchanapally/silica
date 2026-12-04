process.env.SILICA_QUIET = "1";

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { buildContextPack, readFilesBlock } from "../context.js";
import { focusKeywords, focusText } from "../focus.js";
import { TaskSpec } from "../schemas.js";
import { FakeLLM, json, makePipeline, spec, tempDir, testConfig } from "./fake.js";

const filler = (name: string, n: number, indent = "  ") =>
  Array.from({ length: n }, (_, i) => `${indent}const ${name}${i} = ${i}; // ${name} detail`).join("\n");

/** A TS module: imports, three functions (one about coupons), a class with a coupon method. */
function sampleModule(): string {
  return [
    `import { money } from "./money.js";`,
    `import { catalog } from "./catalog.js";`,
    ``,
    `/** Adds two prices. */`,
    `export function add(a: number, b: number): number {`,
    filler("sum", 20),
    `  return a + b;`,
    `}`,
    ``,
    `export function applyCoupon(code: string): number {`,
    `  if (code === "PERCENT10") return 10;`,
    `  throw new Error("Invalid coupon: " + code);`,
    `}`,
    ``,
    `export function formatTotal(n: number): string {`,
    filler("fmt", 20),
    `  return money(n);`,
    `}`,
    ``,
    `export class Cart {`,
    `  private items: string[] = [];`,
    ``,
    `  /** Adds an item. */`,
    `  addItem(sku: string): void {`,
    filler("item", 30, "    "),
    `  }`,
    ``,
    `  discount(): number {`,
    `    return this.coupon ? applyCoupon(this.coupon) : 0;`,
    `  }`,
    ``,
    `  subtotal(): number {`,
    filler("line", 30, "    "),
    `  }`,
    `}`,
    ``,
  ].join("\n");
}

describe("focusText: coarse-to-fine, question-aware file compression", () => {
  test("short files and keyword-less calls come back unchanged", () => {
    const short = "export function a() {}\n";
    assert.deepEqual(focusText(short, "a.ts", ["a"]), { text: short, keptLines: 2, totalLines: 2 });
    const t = sampleModule();
    assert.equal(focusText(t, "m.ts", []).text, t);
  });

  test("matching functions whole, others as signature + marker, imports kept", () => {
    const v = focusText(sampleModule(), "m.ts", ["coupon"]);
    assert.ok(v.keptLines < v.totalLines * 0.5, `${v.keptLines}/${v.totalLines}`);
    assert.match(v.text, /^import \{ money \} from ".\/money.js";\nimport \{ catalog \}/);
    assert.match(v.text, /export function applyCoupon\(code: string\): number \{\n  if \(code === "PERCENT10"\) return 10;\n  throw new Error\("Invalid coupon: " \+ code\);\n\}/);
    assert.match(v.text, /export function add\(a: number, b: number\): number \{\n  … \(\d+ lines not shown\)/);
    assert.ok(!v.text.includes("sum3"), "non-matching body elided");
    assert.ok(!v.text.includes("Adds two prices"), "a collapsed function's doc comment goes with its body");
  });

  test("a large matching class is split into members: matching ones whole, the rest as signatures", () => {
    const v = focusText(sampleModule(), "m.ts", ["coupon"]);
    assert.match(v.text, /export class Cart \{/);
    assert.match(v.text, /  discount\(\): number \{\n    return this\.coupon \? applyCoupon\(this\.coupon\) : 0;\n  \}/);
    assert.match(v.text, /  addItem\(sku: string\): void \{\n    … \(\d+ lines not shown\)/);
    assert.match(v.text, /  subtotal\(\): number \{\n    … \(\d+ lines not shown\)/);
    assert.ok(!v.text.includes("item7") && !v.text.includes("line7"));
    assert.match(v.text, /\n\}\n?$/, "the class's closing brace is kept");
  });

  test("inside a huge matching member, only the lines around each match stay", () => {
    const body = Array.from({ length: 200 }, (_, i) => (i === 120 ? "  const rate = couponRate();" : `  step${i}();`));
    const t = ["export function checkout() {", ...body, "}", ""].join("\n");
    const v = focusText(t, "c.ts", ["coupon"]);
    assert.match(v.text, /^export function checkout\(\) \{\n  … \(\d+ lines not shown\)\n  step117\(\);\n  step118\(\);\n  step119\(\);\n  const rate = couponRate\(\);\n  step121\(\);/);
    assert.ok(!v.text.includes("step50();") && v.keptLines < 15);
  });

  test("Python: def/class blocks, decorators and docstrings travel with their function", () => {
    const t = [
      "import os", "",
      "def unrelated():", ...Array.from({ length: 30 }, (_, i) => `    x${i} = ${i}`), "",
      "@cache", "def get_coupon(code):", "    return COUPONS[code.lower()]", "",
      "class Cart:", ...Array.from({ length: 20 }, (_, i) => `    a${i} = ${i}`), "",
    ].join("\n");
    const v = focusText(t, "shop.py", ["coupon"]);
    assert.match(v.text, /@cache\ndef get_coupon\(code\):\n    return COUPONS\[code\.lower\(\)\]/);
    assert.match(v.text, /def unrelated\(\):\n  … \(\d+ lines not shown\)/);
    assert.ok(!v.text.includes("x5 = 5"));
  });

  test("Markdown: sections by heading", () => {
    const t = ["# Guide", "intro", "", "## Install", ...Array.from({ length: 60 }, (_, i) => `step ${i}`), "", "## Coupons", "Use PERCENT10.", ""].join("\n");
    const v = focusText(t, "GUIDE.md", ["coupon"]);
    assert.match(v.text, /## Install\n  … \(\d+ lines not shown\)/);
    assert.match(v.text, /## Coupons\nUse PERCENT10\./);
  });

  test("focusKeywords: identifiers and curated keywords, not every word of a sentence", () => {
    const k = focusKeywords(
      ["Coupons", "cart"],
      ["Let `readFilesBlock` cap the number of files per call, using inlineFiles and max_files in v2"],
      ["export function applyDiscount(cart) { return cart.total(); }"],
    );
    assert.deepEqual(k.sort(), ["applydiscount", "cart", "coupons", "inlinefiles", "max_files", "readfilesblock", "total", "v2"].sort().filter((w) => w.length >= 3));
    assert.ok(!k.includes("number") && !k.includes("call") && !k.includes("function"));
    assert.deepEqual(focusKeywords(["కూపన్ రద్దు"], []), ["కూపన్", "రద్దు"]); // Unicode words survive
  });

  test("keywords common in the file are ignored there (IDF), the rarest one always counts", () => {
    // "const" is on almost every line of the sample: alone it would keep everything.
    const v = focusText(sampleModule(), "m.ts", ["const", "coupon"]);
    assert.equal(v.text, focusText(sampleModule(), "m.ts", ["coupon"]).text);
    const only = focusText(sampleModule(), "m.ts", ["const"]);
    assert.ok(only.keptLines > 0); // the only keyword is also the rarest: it still counts
  });

  test("keywords are case-insensitive and Unicode-safe (Telugu), and output is deterministic", () => {
    const te = "కూపన్";
    const t = ["export function a() {", filler("a", 30), "}", "", `export function b() { return "${te}"; }`, "", "export function c() {", filler("c", 30), "}", ""].join("\n");
    const v1 = focusText(t, "t.ts", [te]);
    const v2 = focusText(t, "t.ts", [te]);
    assert.equal(v1.text, v2.text);
    assert.ok(v1.text.includes(`return "${te}"`) && !v1.text.includes("a5 = 5"));
    assert.equal(focusText(t, "t.ts", ["COUPON".toLowerCase(), "CoUpOn"]).keptLines, focusText(t, "t.ts", ["coupon"]).keptLines);
  });
});

describe("focused views in prompts", () => {
  test("executor: read-only files may be focused, files the step edits are always whole", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "cart.ts"), sampleModule());
    writeFileSync(join(cwd, "edit.ts"), sampleModule());
    const block = readFilesBlock(cwd, ["edit.ts", "cart.ts"], 100_000, 20, {
      keywords: ["coupon"], only: new Set(["cart.ts"]), minTokens: 50,
    });
    const [editPart, readPart] = block.split("### cart.ts");
    assert.ok(editPart!.includes("sum3") && editPart!.includes("item7"), "edited file shown whole");
    assert.match(readPart!, /^ \(focused view: \d+ of \d+ lines; read the file if you need the rest\)/);
    assert.ok(!readPart!.includes("sum3"));
  });

  test("a request written only in Telugu still ranks files by its words", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "messages.ts"), `export const INVALID = "కూపన్ చెల్లదు";\n`);
    writeFileSync(join(cwd, "other.ts"), "export const x = 1;\n");
    const pack = buildContextPack(cwd, ["కూపన్ సందేశం మార్చండి"], 20_000);
    assert.deepEqual(pack.files, ["messages.ts"]);
  });

  test("planner: a large core file gets a focused view instead of being pasted whole", () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, "src"));
    const big = sampleModule() + Array.from({ length: 40 }, (_, i) => `export function other${i}() {\n${filler("o" + i, 12)}\n}\n`).join("\n");
    writeFileSync(join(cwd, "src", "cart.ts"), big);
    const pack = buildContextPack(cwd, ["coupon"], 20_000);
    assert.deepEqual(pack.focused, ["src/cart.ts"]);
    assert.ok(!pack.files.includes("src/cart.ts"));
    assert.match(pack.text, /### src\/cart\.ts \(focused view: \d+ of \d+ lines; ask with need_files for the whole file\)/);
    assert.ok(pack.text.includes("export function applyCoupon") && !pack.text.includes("o7_3 = 3"));
  });
});

describe("prompt caching: stable prefixes (providers only reuse an identical prefix)", () => {
  test("every planner call starts with the same bytes, and so does every executor step", async () => {
    const cwd = tempDir();
    const step = (id: string, file: string, deps: string[] = []) => ({ id, title: `create ${file}`, instructions: `create ${file}`, depends_on: deps });
    const fake = new FakeLLM({
      plan: () => json({ summary: "s", steps: [step("s1", "a.txt"), step("s2", "b.txt", ["s1"]), step("s3", "c.txt", ["s2"])] }),
      check: () => json({ questions: [{ step: "s1", question: "Which encoding?" }] }),
      answer: () => json({ answers: [{ id: "q1", answer: "UTF-8" }] }),
      execute: (c) => {
        const m = /^create (\w\.txt)/m.exec(c.req.prompt.slice(c.req.prompt.indexOf("# YOUR STEP")));
        if (m) writeFileSync(join(cwd, m[1]!), "x");
        return "DONE";
      },
    });
    const p = makePipeline(cwd, fake, testConfig({ verify: [] }));
    const s = TaskSpec.parse({ ...spec(), original_request: "make three files" });
    assert.equal(await p.execute(s, await p.plan(s)), true);

    const planner = fake.calls.filter((c) => c.kind === "plan" || c.kind === "answer");
    assert.equal(planner.length, 2);
    const cut = (t: string) => t.slice(0, t.indexOf("## Your task now"));
    assert.ok(cut(planner[0]!.req.prompt).length > 100);
    assert.equal(cut(planner[1]!.req.prompt), cut(planner[0]!.req.prompt));
    assert.equal(planner[1]!.req.systemAppend, planner[0]!.req.systemAppend);

    const exec = fake.calls.filter((c) => c.kind === "execute");
    assert.equal(exec.length, 3);
    const head = (t: string) => t.slice(0, t.indexOf("# PREVIOUSLY COMPLETED STEPS"));
    for (const e of exec.slice(1)) {
      assert.equal(head(e.req.prompt), head(exec[0]!.req.prompt));
      assert.equal(e.req.systemAppend, exec[0]!.req.systemAppend);
    }
    // No timestamps, run ids or other per-call noise anywhere in what's sent.
    for (const c of fake.calls) assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|20260101-000000-test/.test(c.req.prompt + (c.req.systemAppend ?? "")));
  });
});
