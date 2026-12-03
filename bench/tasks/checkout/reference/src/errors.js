export class OutOfStockError extends Error {
  constructor(sku, requested, available) {
    super(`Out of stock: ${sku} (requested ${requested}, available ${available})`);
    this.name = "OutOfStockError";
    this.sku = sku;
    this.requested = requested;
    this.available = available;
  }
}
