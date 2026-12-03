import { test } from "node:test";
import assert from "node:assert/strict";
import { Cart } from "../src/cart.js";
import { formatMoney } from "../src/money.js";

test("adds items and computes subtotal", () => {
  const c = new Cart();
  c.addItem("apple", 3);
  c.addItem("coffee");
  assert.equal(c.subtotal(), 3 * 120 + 1299);
  assert.equal(c.quantity("apple"), 3);
});

test("removes items", () => {
  const c = new Cart();
  c.addItem("tea", 2);
  c.removeItem("tea", 1);
  assert.equal(c.quantity("tea"), 1);
  c.removeItem("tea");
  assert.ok(c.isEmpty());
});

test("rejects bad input", () => {
  const c = new Cart();
  assert.throws(() => c.addItem("nope"), /Unknown SKU/);
  assert.throws(() => c.addItem("apple", 0), /positive integer/);
});

test("formats money", () => {
  assert.equal(formatMoney(1299), "$12.99");
  assert.equal(formatMoney(5), "$0.05");
});
