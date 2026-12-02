import { getPrice } from "./catalog.js";
import { getCoupon } from "./coupons.js";

export class Cart {
  #lines = new Map(); // sku -> qty
  #coupon = null;

  addItem(sku, qty = 1) {
    if (!Number.isInteger(qty) || qty <= 0) throw new Error("Quantity must be a positive integer");
    getPrice(sku); // validates the SKU
    this.#lines.set(sku, (this.#lines.get(sku) ?? 0) + qty);
  }

  removeItem(sku, qty = Infinity) {
    const current = this.#lines.get(sku);
    if (current === undefined) return;
    const next = current - qty;
    if (next > 0) this.#lines.set(sku, next);
    else this.#lines.delete(sku);
  }

  quantity(sku) {
    return this.#lines.get(sku) ?? 0;
  }

  lines() {
    return [...this.#lines].map(([sku, qty]) => {
      const unitPrice = getPrice(sku);
      return { sku, qty, unitPrice, lineTotal: unitPrice * qty };
    });
  }

  isEmpty() {
    return this.#lines.size === 0;
  }

  subtotal() {
    return this.lines().reduce((sum, l) => sum + l.lineTotal, 0);
  }

  applyCoupon(code) {
    this.#coupon = getCoupon(code);
  }

  removeCoupon() {
    this.#coupon = null;
  }

  discount() {
    if (!this.#coupon) return 0;
    return Math.min(this.#coupon.discount(this), this.subtotal());
  }

  total() {
    return this.subtotal() - this.discount();
  }
}
