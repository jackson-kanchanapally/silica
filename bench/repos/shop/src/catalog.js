const PRICES = {
  apple: 120,
  banana: 80,
  coffee: 1299,
  mug: 850,
  tea: 499,
};

/** Price in cents. Throws for unknown SKUs. */
export function getPrice(sku) {
  const price = PRICES[sku];
  if (price === undefined) throw new Error(`Unknown SKU: ${sku}`);
  return price;
}

export function hasSku(sku) {
  return Object.hasOwn(PRICES, sku);
}

export function listSkus() {
  return Object.keys(PRICES);
}
