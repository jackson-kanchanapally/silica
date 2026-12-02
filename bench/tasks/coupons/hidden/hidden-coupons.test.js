import { test } from "node:test";
import assert from "node:assert/strict";
import { Cart } from "../src/cart.js";
import { getCoupon } from "../src/coupons.js";

const cart = (items) => {
  const c = new Cart();
  for (const [sku, qty] of Object.entries(items)) c.addItem(sku, qty);
  return c;
};

test("hidden: no coupon", () => {
  const c = cart({ apple: 2 });
  assert.equal(c.discount(), 0);
  assert.equal(c.total(), 240);
});

test("hidden: PERCENT10 floors the discount", () => {
  const c = cart({ coffee: 1, apple: 1 }); // 1419
  c.applyCoupon("PERCENT10");
  assert.equal(c.discount(), 141);
  assert.equal(c.total(), 1278);
});

test("hidden: codes are case-insensitive", () => {
  const c = cart({ mug: 1 });
  c.applyCoupon("percent10");
  assert.equal(c.discount(), 85);
});

test("hidden: FLAT500 respects the minimum and activates later", () => {
  const c = cart({ mug: 2 }); // 1700
  c.applyCoupon("FLAT500");
  assert.equal(c.discount(), 0);
  assert.equal(c.total(), 1700);
  c.addItem("tea"); // 2199
  assert.equal(c.discount(), 500);
  assert.equal(c.total(), 1699);
});

test("hidden: FLAT500 at exactly 2000", () => {
  const c = cart({ banana: 25 }); // 2000
  c.applyCoupon("FLAT500");
  assert.equal(c.total(), 1500);
});

test("hidden: BOGO", () => {
  const c = cart({ apple: 5, tea: 1 }); // 600 + 499
  c.applyCoupon("BOGO-apple");
  assert.equal(c.discount(), 240);
  assert.equal(c.total(), 859);
  c.applyCoupon("bogo-APPLE");
  assert.equal(c.discount(), 240);
  const none = cart({ tea: 3 });
  none.applyCoupon("BOGO-apple");
  assert.equal(none.discount(), 0);
});

test("hidden: replacing and removing coupons", () => {
  const c = cart({ coffee: 2 }); // 2598
  c.applyCoupon("PERCENT10");
  c.applyCoupon("FLAT500");
  assert.equal(c.discount(), 500);
  c.removeCoupon();
  assert.equal(c.discount(), 0);
  assert.equal(c.total(), 2598);
});

test("hidden: invalid codes throw and keep the current coupon", () => {
  const c = cart({ coffee: 1 });
  c.applyCoupon("PERCENT10");
  assert.throws(() => c.applyCoupon("NOPE"), { message: "Invalid coupon: NOPE" });
  assert.throws(() => c.applyCoupon("BOGO-pizza"), { message: "Invalid coupon: BOGO-pizza" });
  assert.equal(c.discount(), 129);
  assert.throws(() => getCoupon("free-stuff"), { message: "Invalid coupon: free-stuff" });
  assert.ok(getCoupon("FLAT500"));
});

test("hidden: existing behavior unchanged", () => {
  const c = cart({ apple: 3 });
  assert.equal(c.subtotal(), 360);
  c.removeItem("apple");
  assert.ok(c.isEmpty());
  assert.equal(c.total(), 0);
});
