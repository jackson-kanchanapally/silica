export class OrderBook {
  #inventory;
  #orders = new Map();
  #seq = 0;

  constructor(inventory) {
    this.#inventory = inventory;
  }

  checkout(cart) {
    if (cart.isEmpty()) throw new Error("Cart is empty");
    const lines = cart.lines();
    this.#inventory.reserve(lines);
    const id = `ORD-${String(++this.#seq).padStart(4, "0")}`;
    const order = { id, lines: lines.map((l) => ({ ...l })), total: cart.subtotal(), status: "reserved" };
    this.#orders.set(id, order);
    return order;
  }

  get(id) {
    return this.#orders.get(id);
  }

  #mustGet(id) {
    const o = this.#orders.get(id);
    if (!o) throw new Error(`Order not found: ${id}`);
    if (o.status !== "reserved") throw new Error("Invalid order state");
    return o;
  }

  pay(id) {
    const o = this.#mustGet(id);
    this.#inventory.commit(o.lines);
    o.status = "paid";
  }

  cancel(id) {
    const o = this.#mustGet(id);
    this.#inventory.release(o.lines);
    o.status = "cancelled";
  }
}
