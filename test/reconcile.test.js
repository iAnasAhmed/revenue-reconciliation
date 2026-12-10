// Run: node --test test/   (from 02-revenue-reconciliation). Small synthetic fixtures only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseCsv, reconcile, money, InputError, SCHEMA } = require('../lib');

const O = (body) => parseCsv('order_id,created_at,utm_campaign,payment,total,note\n' + body, 'orders', SCHEMA.orders);
const L = (body) => parseCsv('order_id,status,collected,shipping_cost\n' + body, 'ledger', SCHEMA.ledger);
const M = (body) => parseCsv('campaign,spend,reported_purchases,reported_value\n' + body, 'meta', SCHEMA.meta);
const run = (o, l, m = '') => reconcile({ orders: O(o), ledger: L(l), meta: M(m) });
const balanced = (T) => {
  const parts = T.test_orders + T.cancelled + T.returned + T.refunded + T.pending + T.missing + T.conflict + T.delivered_adjustment + T.delivered_cash;
  assert.equal(parts, T.shopify_revenue, 'bridge must add up');
  assert.equal(T.residual, 0);
};
const noBadNumbers = (obj) => assert.ok(!/NaN|Infinity/.test(JSON.stringify(obj)));

test('clean join: counts, bridge and ROAS formulas', () => {
  const r = run(
    'A1,2026-09-01,C1,COD,1000,\nA2,2026-09-01,C1,COD,500,\nA3,2026-09-02,C1,Card,300,',
    'A1,Delivered,1000,45\nA2,Returned,0,45\nA3,Delivered,300,45',
    'C1,400,4,2000');
  const T = r.totals;
  assert.equal(T.shopify_revenue, 1800); assert.equal(T.delivered_cash, 1300); assert.equal(T.returned, 500);
  assert.equal(T.collected_cod, 1000); assert.equal(T.collected_card, 300);
  assert.equal(T.match_coverage_pct, 100); assert.equal(T.gap, 500); assert.equal(T.gap_pct_of_checkout, 27.8);
  assert.equal(T.shipping_lost_on_returns, 45); assert.equal(T.return_rate_pct, 33.3);
  balanced(T);
  const c = r.campaigns[0];
  assert.equal(c.roas_meta, 5); assert.equal(c.roas_shopify, 4.5); assert.equal(c.roas_real, 3.25);
  assert.equal(c.cost_per_delivered, 200);
});

test('leading-zero IDs stay strings and still match', () => {
  const r = run('007,2026-09-01,C1,COD,100,\n7,2026-09-01,C1,COD,200,', '007,Delivered,100,0\n7,Pending,0,0');
  assert.equal(r.totals.delivered_cash, 100); assert.equal(r.totals.pending, 200);
  assert.equal(r.totals.matched_orders, 2);
});

test('identical duplicate ledger rows count once', () => {
  const r = run('A1,2026-09-01,C1,COD,100,', 'A1,Delivered,100,0\nA1,Delivered,100,0');
  assert.equal(r.totals.delivered_cash, 100); assert.equal(r.totals.delivered_orders, 1);
  assert.equal(r.issues[0].type, 'duplicate_row');
});

test('conflicting duplicate ledger rows are held out, never counted as cash', () => {
  const r = run('A1,2026-09-01,C1,COD,100,\nA2,2026-09-01,C1,COD,50,', 'A1,Delivered,100,0\nA1,Returned,0,45\nA2,Delivered,50,0');
  const T = r.totals;
  assert.equal(T.delivered_cash, 50); assert.equal(T.conflict, 100); assert.equal(T.conflict_orders, 1);
  assert.equal(T.match_coverage_pct, 50);
  assert.ok(r.issues.some((i) => i.type === 'conflicting_rows' && i.order === 'A1'));
  balanced(T);
});

test('duplicate Shopify orders do not inflate order count or revenue', () => {
  const r = run('A1,2026-09-01,C1,COD,100,\nA1,2026-09-01,C1,COD,100,', 'A1,Delivered,100,0');
  assert.equal(r.totals.orders, 1); assert.equal(r.totals.shopify_revenue, 100);
  const c = run('A1,2026-09-01,C1,COD,100,\nA1,2026-09-01,C1,COD,900,', 'A1,Delivered,100,0');
  assert.equal(c.totals.orders, 1); assert.equal(c.totals.delivered_cash, 0); assert.equal(c.totals.conflict, 100);
  balanced(c.totals);
});

test('unmatched order is unknown (missing), not zero collection', () => {
  const r = run('A1,2026-09-01,C1,COD,100,\nA2,2026-09-01,C1,COD,70,', 'A1,Delivered,100,0\nZ9,Delivered,40,0');
  assert.equal(r.totals.missing, 70); assert.equal(r.totals.missing_orders, 1);
  assert.equal(r.totals.match_coverage_pct, 50);
  assert.ok(r.issues.some((i) => i.type === 'ledger_only' && i.order === 'Z9'));
  balanced(r.totals);
});

test('pending order sits in its own bucket and is left out of the return rate', () => {
  const r = run('A1,2026-09-01,C1,COD,100,\nA2,2026-09-01,C1,COD,100,', 'A1,Returned,0,45\nA2,Pending,0,45');
  assert.equal(r.totals.pending, 100); assert.equal(r.totals.return_rate_pct, 100);
});

test('partial refund: collected part is cash, the rest is the refund, counted once', () => {
  const r = run('A1,2026-09-01,C1,Card,1000,', 'A1,Refunded,600,0');
  assert.equal(r.totals.delivered_cash, 600); assert.equal(r.totals.refunded, 400);
  balanced(r.totals);
});

test('discount at the door on a delivered order shows as an adjustment, not lost silently', () => {
  const r = run('A1,2026-09-01,C1,COD,1000,', 'A1,Delivered,950,0');
  assert.equal(r.totals.delivered_adjustment, 50); balanced(r.totals);
});

test('no campaigns or spend: ROAS and cost per delivery are N/A', () => {
  const r = run('A1,2026-09-01,(organic / direct),COD,100,', 'A1,Delivered,100,0');
  const c = r.campaigns[0];
  assert.equal(c.spend, null); assert.equal(c.roas_meta, null); assert.equal(c.roas_real, null); assert.equal(c.cost_per_delivered, null);
  noBadNumbers(r);
});

test('spend with zero deliveries: cost per delivery N/A, ROAS 0, no Infinity', () => {
  const r = run('A1,2026-09-01,C1,COD,100,', 'A1,Returned,0,45', 'C1,500,1,100');
  const c = r.campaigns[0];
  assert.equal(c.cost_per_delivered, null); assert.equal(c.roas_real, 0); assert.equal(c.roas_meta, 0.2);
  noBadNumbers(r);
});

test('Meta-only campaign stays visible; missing Meta value is N/A, not zero', () => {
  const r = run('A1,2026-09-01,C1,COD,100,', 'A1,Delivered,100,0', 'C1,100,,\nC2,300,2,900');
  const c1 = r.campaigns.find((c) => c.campaign === 'C1'), c2 = r.campaigns.find((c) => c.campaign === 'C2');
  assert.equal(c1.meta_value, null); assert.equal(c1.roas_meta, null); assert.equal(c1.roas_real, 1);
  assert.equal(c2.shopify_orders, 0); assert.equal(c2.roas_real, 0); assert.equal(c2.return_rate_pct, null);
  assert.ok(r.issues.some((i) => i.type === 'meta_only_campaign'));
});

test('zero spend gives N/A ROAS', () => {
  const r = run('A1,2026-09-01,C1,COD,100,', 'A1,Delivered,100,0', 'C1,0,1,100');
  assert.equal(r.campaigns[0].roas_meta, null); assert.equal(r.campaigns[0].roas_real, null);
});

test('CSV: quoted cells with commas, CRLF and decimals in minor units', () => {
  const rows = parseCsv('order_id,created_at,utm_campaign,payment,total\r\nA1,2026-09-01,"Sale, ""big""",COD,10.05\r\n', 'o', SCHEMA.orders);
  assert.equal(rows[0].utm_campaign, 'Sale, "big"');
  assert.equal(money('10.05', 'x'), 1005); assert.equal(money('0.1', 'x'), 10);
});

test('CSV: bad input is rejected clearly, never turned into zero', () => {
  assert.throws(() => parseCsv('order_id,total\nA1,5', 'o', SCHEMA.orders), /missing column/);
  assert.throws(() => run('A1,2026-09-01,C1,COD,,', ''), InputError);
  assert.throws(() => run('A1,2026-09-01,C1,COD,1.450,', ''), /not a number/);
  assert.throws(() => run('A1,2026-09-01,C1,COD,100,', 'A1,Delivered,abc,0'), /not a number/);
  assert.throws(() => run('A1,2026-09-01,C1,COD,100,', 'A1,Lost,0,0'), /unknown status/);
  assert.throws(() => parseCsv('a\n"x', 'o', ['a']), /unclosed quote/);
});

test('demo fixture reproduces the saved regression baseline', () => {
  const dir = path.join(__dirname, '..', 'data');
  const f = (n, c) => parseCsv(fs.readFileSync(path.join(dir, n), 'utf8'), n, c);
  const T = reconcile({ orders: f('shopify_orders.csv', SCHEMA.orders), ledger: f('delivery_sheet.csv', SCHEMA.ledger), meta: f('meta_campaigns.csv', SCHEMA.meta) }).totals;
  assert.deepEqual(
    [T.orders, T.delivered_orders, T.returned_orders, T.shopify_revenue, T.delivered_cash, T.gap, T.test_orders, T.cancelled, T.returned, T.refunded, T.pending, T.missing],
    [572, 463, 57, 693260, 568420, 124840, 1770, 23430, 66740, 510, 30880, 1510]);
  assert.equal(T.gap_pct_of_checkout, 18); assert.equal(T.checkout_over_collected_pct, 22);
  balanced(T);
});

// Cross-checks the write-up in the portfolio workspace (../CASE-STUDIES.md). Skipped when the repo runs alone.
const CASE_STUDIES = path.join(__dirname, '..', '..', 'CASE-STUDIES.md');
test('case study figures match the generated summary', { skip: !fs.existsSync(CASE_STUDIES) && 'CASE-STUDIES.md is not in this repo' }, () => {
  const s = require('../summary.json');
  const cs = fs.readFileSync(CASE_STUDIES, 'utf8');
  const sec = cs.slice(cs.indexOf('## 2.'), cs.indexOf('## 3.'));
  const n = (v) => v.toLocaleString('en-US');
  const p = s.campaigns.find((c) => c.campaign === 'Demo_Prospecting_Broad');
  for (const v of [n(s.totals.shopify_revenue), n(s.totals.delivered_cash), n(s.totals.gap), s.totals.gap_pct_of_checkout.toFixed(1) + '%', s.totals.match_coverage_pct + '%', p.roas_meta + '×', p.roas_real + '×'])
    assert.ok(sec.includes(v), `case study is missing ${v}`);
});
