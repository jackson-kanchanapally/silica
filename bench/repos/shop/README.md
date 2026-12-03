# shop

A tiny shopping-cart library (ES modules, no dependencies). Prices are integer cents.

- `src/catalog.js`: product catalog (`getPrice`, `hasSku`, `listSkus`)
- `src/cart.js`: `Cart` with line items and subtotal
- `src/money.js`: `formatMoney`

Tests use `node:test` and live in `test/`; run `npm test`.
