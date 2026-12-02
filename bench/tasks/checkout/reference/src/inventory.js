import { getPrice } from "./catalog.js";
import { OutOfStockError } from "./errors.js";

const totals = (lines) => {
  const m = new Map();
  for (const { sku, qty } of lines) m.set(sku, (m.get(sku) ?? 0) + qty);
  return m;
};

export class Inventory {
  #onHand = new Map();
  #reserved = new Map();

  setStock(sku, qty) {
    getPrice(sku);
    if (!Number.isInteger(qty) || qty < 0) throw new Error("Invalid quantity");
    this.#onHand.set(sku, qty);
  }

  onHand(sku) {
    return this.#onHand.get(sku) ?? 0;
  }

  reserved(sku) {
    return this.#reserved.get(sku) ?? 0;
  }

  available(sku) {
    return this.onHand(sku) - this.reserved(sku);
  }

  reserve(lines) {
    const t = totals(lines);
    for (const [sku, qty] of t) {
      if (qty > this.available(sku)) throw new OutOfStockError(sku, qty, this.available(sku));
    }
    for (const [sku, qty] of t) this.#reserved.set(sku, this.reserved(sku) + qty);
  }

  release(lines) {
    for (const [sku, qty] of totals(lines)) this.#reserved.set(sku, Math.max(0, this.reserved(sku) - qty));
  }

  commit(lines) {
    for (const [sku, qty] of totals(lines)) {
      this.#onHand.set(sku, this.onHand(sku) - qty);
      this.#reserved.set(sku, Math.max(0, this.reserved(sku) - qty));
    }
  }
}
