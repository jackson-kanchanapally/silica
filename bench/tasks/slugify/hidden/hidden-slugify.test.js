import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/text.js";

test("hidden: basic punctuation and case", () => {
  assert.equal(slugify("Hello, World!"), "hello-world");
  assert.equal(slugify("Already-a-slug"), "already-a-slug");
  assert.equal(slugify("ABC 123"), "abc-123");
});

test("hidden: diacritics", () => {
  assert.equal(slugify("  Crème Brûlée  "), "creme-brulee");
  assert.equal(slugify("Ångström façade"), "angstrom-facade");
});

test("hidden: collapses runs and trims hyphens", () => {
  assert.equal(slugify("a--b__c"), "a-b-c");
  assert.equal(slugify("---"), "");
  assert.equal(slugify(""), "");
  assert.equal(slugify("  --x--  "), "x");
});

test("hidden: maxLength", () => {
  assert.equal(slugify("abc def ghi", 7), "abc-def");
  assert.equal(slugify("abc def ghi", 4), "abc");
  assert.equal(slugify("x".repeat(100)).length, 80);
});

test("hidden: non-string input", () => {
  assert.throws(() => slugify(42), TypeError);
  assert.throws(() => slugify(null), TypeError);
});
