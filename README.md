# Revenue reconciliation (COD store)

[![CI](https://github.com/iAnasAhmed/revenue-reconciliation/actions/workflows/ci.yml/badge.svg)](https://github.com/iAnasAhmed/revenue-reconciliation/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Case study: https://anasahmed-portfolio.pages.dev/projects/revenue-reconciliation/

How much of checkout revenue became recorded collected value, what explains the gap, and how that changes campaign ROAS. **Synthetic demo data only.**

## Data flow
`data/*.csv` → `reconcile.js` (rules in `lib.js`) → `summary.json` + `summary.js` → `scripts/export-web-data.js` → `web/public/data/recon.json` → `/02-revenue-reconciliation/`.
Generated files: the three CSVs (by `generate-data.js`), `summary.json`, `summary.js`, `recon.json`.

| Source | File | Period | Gives |
|---|---|---|---|
| Shopify | `shopify_orders.csv` | Sep 2026 | checkout value per order, UTM campaign, payment (COD/Card) |
| Delivery ledger | `delivery_sheet.csv` | same orders | status, value recorded as collected, courier shipping cost |
| Meta | `meta_campaigns.csv` | Sep 2026 | spend, Meta-reported purchases and value |

## Rules
- Orders join by `order_id`, kept as text (leading zeros are kept).
- **Duplicates:** an identical repeat counts once and is flagged. Conflicting repeats, in either file, are held out as "conflicting" and never counted as cash.
- **Statuses** stay separate: Delivered, Returned, Cancelled, Refunded and Pending. An order missing from the ledger is *unknown*, not zero. Match coverage is matched orders out of non-test orders.
- **Bridge:** checkout value = test + cancelled + returned + refunded + pending + missing + conflicting + delivered-for-less + collected. It is computed in whole piastres, and the run fails if the leftover is not 0. For each order, `total − collected` lands in that order's status bucket once. So a partial refund appears exactly once.
- **"Collected"** is the value the ledger records as received, COD cash plus prepaid card, and the two are shown separately. It is not a bank settlement and not profit. Return shipping cost is a separate cost, not part of the gap.
- **ROAS:** all three use the Meta spend as the one denominator: Meta-reported value, Shopify value by UTM, and collected value. Meta attribution and UTMs do not identify the same orders. Campaigns are matched by exact name. Meta-only and UTM-only campaigns stay visible.
- **N/A rather than 0 or Infinity:** missing or zero spend gives N/A ROAS. No deliveries gives N/A cost per delivery. No settled orders gives N/A return rate. Missing Meta value gives N/A.
- **Input checks:** required columns, quoted cells, and money as a plain decimal. A blank or malformed number stops the run with the file and line. It is never read as 0.

## Run
```
node generate-data.js
node reconcile.js
node --test
```
Needs Node 20 or newer. No install step: it uses only Node's built-in modules. `summary.json` holds the result the case study page shows.

## Limitations
There are no payout or settlement records and no product costs. One currency, one month. Pending orders may still be paid.
