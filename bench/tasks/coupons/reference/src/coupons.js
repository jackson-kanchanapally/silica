import { hasSku } from "./catalog.js";

export function getCoupon(code) {
  const upper = String(code).toUpperCase();
  if (upper === "PERCENT10") return { code: upper, discount: (cart) => Math.floor(cart.subtotal() / 10) };
  if (upper === "FLAT500") return { code: upper, discount: (cart) => (cart.subtotal() >= 2000 ? 500 : 0) };
  if (upper.startsWith("BOGO-")) {
    const sku = upper.slice(5).toLowerCase();
    if (hasSku(sku)) {
      return {
        code: upper,
        discount: (cart) => {
          const line = cart.lines().find((l) => l.sku === sku);
          return line ? Math.floor(line.qty / 2) * line.unitPrice : 0;
        },
      };
    }
  }
  throw new Error(`Invalid coupon: ${code}`);
}
