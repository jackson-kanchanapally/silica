import { test } from "node:test";
import assert from "node:assert/strict";
import { Cart } from "../src/cart.js";
import { OutOfStockError } from "../src/errors.js";
import { Inventory } from "../src/inventory.js";
import { OrderBook } from "../src/orders.js";

const stocked = (stock) => {
  const inv = new Inventory();
  for (const [sku, qty] of Object.entries(stock)) inv.setStock(sku, qty);
  return inv;
};
const cart = (items) => {
  const c = new Cart();
  for (const [sku, qty] of Object.entries(items)) c.addItem(sku, qty);
  return c;
};

test("hidden: inventory counts and validation", () => {
  const inv = stocked({ apple: 10 });
  assert.equal(inv.onHand("apple"), 10);
  assert.equal(inv.reserved("apple"), 0);
  assert.equal(inv.available("apple"), 10);
  assert.equal(inv.available("tea"), 0);
  assert.throws(() => inv.setStock("pizza", 1), { message: "Unknown SKU: pizza" });
  assert.throws(() => inv.setStock("apple", -1));
  assert.throws(() => inv.setStock("apple", 1.5));
});

test("hidden: reserve is all-or-nothing and sums duplicate lines", () => {
  const inv = stocked({ apple: 5, tea: 2 });
  inv.reserve([{ sku: "apple", qty: 2 }, { sku: "apple", qty: 2 }]);
  assert.equal(inv.reserved("apple"), 4);
  assert.equal(inv.available("apple"), 1);
  let err;
  try {
    inv.reserve([{ sku: "tea", qty: 1 }, { sku: "apple", qty: 1 }, { sku: "apple", qty: 1 }]);
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof OutOfStockError);
  assert.ok(err instanceof Error);
  assert.equal(err.name, "OutOfStockError");
  assert.deepEqual([err.sku, err.requested, err.available], ["apple", 2, 1]);
  assert.equal(inv.reserved("tea"), 0, "nothing reserved on failure");
  assert.equal(inv.reserved("apple"), 4);
});

test("hidden: release and commit", () => {
  const inv = stocked({ mug: 4 });
  inv.reserve([{ sku: "mug", qty: 3 }]);
  inv.release([{ sku: "mug", qty: 1 }]);
  assert.equal(inv.reserved("mug"), 2);
  inv.commit([{ sku: "mug", qty: 2 }]);
  assert.equal(inv.onHand("mug"), 2);
  assert.equal(inv.reserved("mug"), 0);
  inv.release([{ sku: "mug", qty: 5 }]);
  assert.equal(inv.reserved("mug"), 0, "never below zero");
});

test("hidden: checkout creates reserved orders with sequential ids", () => {
  const inv = stocked({ apple: 10, coffee: 1 });
  const book = new OrderBook(inv);
  const c = cart({ apple: 3, coffee: 1 });
  const o1 = book.checkout(c);
  assert.equal(o1.id, "ORD-0001");
  assert.equal(o1.status, "reserved");
  assert.equal(o1.total, 3 * 120 + 1299);
  assert.deepEqual(o1.lines, c.lines());
  assert.equal(inv.reserved("apple"), 3);
  assert.equal(c.quantity("apple"), 3, "cart not modified");
  assert.throws(() => book.checkout(cart({ coffee: 1 })), OutOfStockError);
  const o2 = book.checkout(cart({ apple: 1 }));
  assert.equal(o2.id, "ORD-0002", "failed checkout doesn't consume an id");
  assert.equal(book.get("ORD-0001"), o1);
  assert.equal(book.get("ORD-9999"), undefined);
  o1.lines.push({ sku: "x" });
  assert.equal(c.lines().length, 2, "order lines are a copy");
});

test("hidden: empty cart", () => {
  const book = new OrderBook(new Inventory());
  assert.throws(() => book.checkout(new Cart()), { message: "Cart is empty" });
});

test("hidden: pay commits, cancel releases, state rules", () => {
  const inv = stocked({ tea: 5 });
  const book = new OrderBook(inv);
  const a = book.checkout(cart({ tea: 2 }));
  const b = book.checkout(cart({ tea: 1 }));
  book.pay(a.id);
  assert.equal(book.get(a.id).status, "paid");
  assert.equal(inv.onHand("tea"), 3);
  assert.equal(inv.reserved("tea"), 1);
  book.cancel(b.id);
  assert.equal(book.get(b.id).status, "cancelled");
  assert.equal(inv.reserved("tea"), 0);
  assert.equal(inv.available("tea"), 3);
  assert.throws(() => book.pay(a.id), { message: "Invalid order state" });
  assert.throws(() => book.cancel(a.id), { message: "Invalid order state" });
  assert.throws(() => book.pay(b.id), { message: "Invalid order state" });
  assert.throws(() => book.cancel("ORD-0042"), { message: "Order not found: ORD-0042" });
});
