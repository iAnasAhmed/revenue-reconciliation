// Reconciliation logic, kept free of file I/O so it can be tested with small fixtures.
// Money is handled in integer piastres (1 EGP = 100) and converted back to EGP only for output.
'use strict';

const STATUSES = ['Delivered', 'Returned', 'Cancelled', 'Refunded', 'Pending'];
const SCHEMA = {
  orders: ['order_id', 'created_at', 'utm_campaign', 'payment', 'total'],
  ledger: ['order_id', 'status', 'collected', 'shipping_cost'],
  meta: ['campaign', 'spend', 'reported_purchases', 'reported_value'],
};

class InputError extends Error {}

/** CSV parser: handles quoted cells, escaped quotes ("") and CRLF. Returns array of objects of strings. */
function parseCsv(text, name, required) {
  const rows = [];
  let row = [], cell = '', q = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (q) throw new InputError(`${name}: unclosed quote`);
  row.push(cell);
  if (row.some((c) => c !== '')) rows.push(row);
  if (!rows.length) throw new InputError(`${name}: file is empty`);
  const head = rows[0].map((h) => h.trim());
  const missing = required.filter((c) => !head.includes(c));
  if (missing.length) throw new InputError(`${name}: missing column(s) ${missing.join(', ')}`);
  return rows.slice(1).map((r, i) => {
    if (r.length > head.length) throw new InputError(`${name} line ${i + 2}: ${r.length} cells but ${head.length} columns`);
    const o = { _line: i + 2 };
    head.forEach((h, j) => { o[h] = (r[j] ?? '').trim(); });
    return o;
  });
}

/** "1,450.5" style values are rejected; plain decimals only. Blank → error unless allowBlank (→ null). */
function money(v, where, allowBlank = false) {
  if (v === '' || v == null) {
    if (allowBlank) return null;
    throw new InputError(`${where}: value is blank`);
  }
  if (!/^-?\d+(\.\d{1,2})?$/.test(v)) throw new InputError(`${where}: "${v}" is not a number`);
  const [i, f = ''] = v.replace('-', '').split('.');
  const minor = Number(i) * 100 + Number((f + '00').slice(0, 2));
  return v.startsWith('-') ? -minor : minor;
}
const count = (v, where, allowBlank) => {
  const m = money(v, where, allowBlank);
  if (m === null) return null;
  if (m % 100 !== 0 || m < 0) throw new InputError(`${where}: "${v}" is not a whole count`);
  return m / 100;
};

const egp = (minor) => (minor === null ? null : minor / 100);
const round = (v, d) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const ratio = (a, b, d = 2) => (a === null || b === null || b === 0 ? null : round(a / b, d));
const pct = (a, b) => (b ? round((a / b) * 100, 1) : null);
const same = (a, b) => JSON.stringify({ ...a, _line: 0 }) === JSON.stringify({ ...b, _line: 0 });

/** Rows → one row per ID. Identical repeats are kept once; conflicting repeats are returned separately. */
function dedupe(rows, kind, issues) {
  const groups = new Map();
  for (const r of rows) {
    if (!r.order_id) throw new InputError(`${kind} line ${r._line}: order_id is blank`);
    if (!groups.has(r.order_id)) groups.set(r.order_id, []);
    groups.get(r.order_id).push(r);
  }
  const clean = new Map(), conflicts = new Map();
  for (const [id, g] of groups) {
    if (g.length === 1) { clean.set(id, g[0]); continue; }
    if (g.every((r) => same(r, g[0]))) {
      clean.set(id, g[0]);
      issues.push({ type: kind === 'orders' ? 'duplicate_order' : 'duplicate_row', order: id, copies: g.length });
    } else {
      conflicts.set(id, g);
      issues.push({ type: kind === 'orders' ? 'conflicting_order' : 'conflicting_rows', order: id, copies: g.length });
    }
  }
  return { clean, conflicts };
}

function reconcile({ orders: rawOrders, ledger: rawLedger, meta: rawMeta }, period = null) {
  const issues = [];
  const O = dedupe(rawOrders, 'orders', issues);
  const L = dedupe(rawLedger, 'ledger', issues);

  // Shopify orders: a conflicting Shopify duplicate keeps its first row's total but cannot be matched.
  const orders = [];
  for (const [id, r] of O.clean) orders.push({ ...r, conflict: false });
  for (const [id, g] of O.conflicts) orders.push({ ...g[0], conflict: true });
  for (const o of orders) {
    o.total_m = money(o.total, `shopify_orders line ${o._line} total`);
    o.test = /test/i.test(o.note || '');
  }

  const buckets = { test: 0, cancelled: 0, returned: 0, refunded: 0, pending: 0, missing: 0, conflict: 0, delivered_adjustment: 0 };
  const collected = { all: 0, cod: 0, card: 0, other: 0 };
  const counts = { orders: orders.length, test: 0, eligible: 0, matched: 0, missing: 0, conflict: 0, Delivered: 0, Returned: 0, Cancelled: 0, Refunded: 0, Pending: 0 };
  let checkout = 0, returnShipping = 0;
  const rows = []; // eligible (non-test) orders with outcome

  for (const o of orders) {
    checkout += o.total_m;
    if (o.test) { buckets.test += o.total_m; counts.test++; issues.push({ type: 'test_order', order: o.order_id, amount: egp(o.total_m) }); continue; }
    counts.eligible++;
    const row = { campaign: o.utm_campaign || '(none)', total: o.total_m, status: null, collected: 0 };
    rows.push(row);
    if (o.conflict || L.conflicts.has(o.order_id)) { row.status = 'Conflict'; buckets.conflict += o.total_m; counts.conflict++; continue; }
    const s = L.clean.get(o.order_id);
    if (!s) { row.status = 'Missing'; buckets.missing += o.total_m; counts.missing++; issues.push({ type: 'missing_in_sheet', order: o.order_id, amount: egp(o.total_m) }); continue; }
    if (!STATUSES.includes(s.status)) throw new InputError(`delivery_sheet line ${s._line}: unknown status "${s.status}"`);
    const got = money(s.collected, `delivery_sheet line ${s._line} collected`);
    const ship = money(s.shipping_cost, `delivery_sheet line ${s._line} shipping_cost`);
    counts.matched++; counts[s.status]++;
    row.status = s.status; row.collected = got;
    const key = s.status === 'Delivered' ? 'delivered_adjustment' : s.status.toLowerCase();
    buckets[key] += o.total_m - got; // a partial refund or discount at the door lands here, once
    const pay = (o.payment || '').toLowerCase();
    collected.all += got; collected[pay === 'cod' ? 'cod' : pay === 'card' ? 'card' : 'other'] += got;
    if (s.status === 'Returned') returnShipping += ship;
  }
  for (const id of L.clean.keys()) if (!O.clean.has(id) && !O.conflicts.has(id)) issues.push({ type: 'ledger_only', order: id });

  const explained = Object.values(buckets).reduce((a, b) => a + b, 0);
  const residual = checkout - explained - collected.all;
  const gap = checkout - collected.all;
  const settled = counts.Delivered + counts.Returned + counts.Refunded;

  // Campaigns: Shopify UTM names ∪ Meta campaign names; spend from Meta is the one denominator for all three ROAS.
  const meta = new Map();
  for (const m of rawMeta) {
    if (!m.campaign) throw new InputError(`meta_campaigns line ${m._line}: campaign is blank`);
    if (meta.has(m.campaign)) throw new InputError(`meta_campaigns: campaign "${m.campaign}" appears twice`);
    meta.set(m.campaign, {
      spend: money(m.spend, `meta_campaigns line ${m._line} spend`, true),
      purchases: count(m.reported_purchases, `meta_campaigns line ${m._line} reported_purchases`, true),
      value: money(m.reported_value, `meta_campaigns line ${m._line} reported_value`, true),
    });
  }
  const names = [...new Set([...rows.map((r) => r.campaign), ...meta.keys()])];
  const campaigns = names.map((name) => {
    const rs = rows.filter((r) => r.campaign === name);
    const m = meta.get(name) || null;
    const spend = m ? m.spend : null;
    const shopify = rs.reduce((a, r) => a + r.total, 0);
    const cash = rs.reduce((a, r) => a + r.collected, 0);
    const n = (st) => rs.filter((r) => r.status === st).length;
    const settledC = n('Delivered') + n('Returned') + n('Refunded');
    const roas = (v) => (spend && v !== null ? round(v / spend, 2) : null);
    if (!m && name !== '(organic / direct)') issues.push({ type: 'campaign_not_in_meta', order: name });
    if (m && !rs.length) issues.push({ type: 'meta_only_campaign', order: name });
    return {
      campaign: name, in_meta: !!m, in_shopify: rs.length > 0,
      spend: egp(spend),
      meta_purchases: m ? m.purchases : null, shopify_orders: rs.length, delivered_orders: n('Delivered'),
      meta_value: m ? egp(m.value) : null, shopify_value: egp(shopify), cash_collected: egp(cash),
      roas_meta: roas(m ? m.value : null), roas_shopify: roas(shopify), roas_real: roas(cash),
      return_rate_pct: pct(n('Returned'), settledC),
      cost_per_delivered: spend && n('Delivered') ? round(spend / 100 / n('Delivered'), 0) : null,
    };
  }).sort((a, b) => (b.spend ?? -1) - (a.spend ?? -1));

  return {
    period,
    currency: 'EGP',
    totals: {
      shopify_revenue: egp(checkout),
      test_orders: egp(buckets.test), cancelled: egp(buckets.cancelled), returned: egp(buckets.returned),
      refunded: egp(buckets.refunded), pending: egp(buckets.pending), missing: egp(buckets.missing),
      conflict: egp(buckets.conflict), delivered_adjustment: egp(buckets.delivered_adjustment),
      delivered_cash: egp(collected.all), collected_cod: egp(collected.cod), collected_card: egp(collected.card), collected_other: egp(collected.other),
      residual: egp(residual),
      gap: egp(gap),
      gap_pct_of_checkout: pct(gap, checkout),
      checkout_over_collected_pct: collected.all ? pct(gap, collected.all) : null,
      shipping_lost_on_returns: egp(returnShipping),
      orders: counts.orders, test_order_count: counts.test, eligible_orders: counts.eligible,
      matched_orders: counts.matched, missing_orders: counts.missing, conflict_orders: counts.conflict,
      match_coverage_pct: pct(counts.matched, counts.eligible),
      delivered_orders: counts.Delivered, returned_orders: counts.Returned, cancelled_orders: counts.Cancelled,
      refunded_orders: counts.Refunded, pending_orders: counts.Pending,
      return_rate_pct: pct(counts.Returned, settled),
    },
    campaigns,
    issues,
  };
}

module.exports = { parseCsv, reconcile, money, InputError, SCHEMA };
