// Makes demo data for a cash-on-delivery (COD) store. Fake data only, same output every run (seeded).
// Output: data/shopify_orders.csv, data/delivery_sheet.csv, data/meta_campaigns.csv
const fs = require('fs');
const path = require('path');

let seed = 20261022;
const rand = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const weighted = (pairs) => { let r = rand(), s = 0; for (const [v, w] of pairs) { s += w; if (r < s) return v; } return pairs[pairs.length - 1][0]; };

const CAMPAIGNS = [
  { name: 'Demo_Prospecting_Broad', spend: 42000, share: 0.38, returnRate: 0.17 },
  { name: 'Demo_Retargeting_30d', spend: 14000, share: 0.22, returnRate: 0.07 },
  { name: 'Demo_Creator_Video', spend: 21000, share: 0.20, returnRate: 0.11 },
  { name: '(organic / direct)', spend: 0, share: 0.20, returnRate: 0.08 },
];
const CITIES = ['Cairo', 'Giza', 'Alexandria', 'Mansoura', 'Tanta', 'Assiut', 'Ismailia'];
const PRICES = [450, 690, 980, 1200, 1450];

const orders = [];
const delivery = [];
let n = 1001;
for (let day = 1; day <= 30; day++) {
  const perDay = 14 + Math.floor(rand() * 10);
  for (let k = 0; k < perDay; k++) {
    const c = weighted(CAMPAIGNS.map((x) => [x, x.share]));
    const qty = rand() < 0.2 ? 2 : 1;
    const total = pick(PRICES) * qty + 60; // + shipping
    const payment = rand() < 0.86 ? 'COD' : 'Card';
    const id = '#' + n++;
    const city = pick(CITIES);
    orders.push({ order_id: id, created_at: `2026-09-${String(day).padStart(2, '0')}`, utm_campaign: c.name, payment, city, total });

    // What really happened to the order (the courier / sales sheet)
    let status;
    if (payment === 'Card') status = rand() < 0.97 ? 'Delivered' : 'Refunded';
    else status = weighted([['Returned', c.returnRate], ['Cancelled', 0.05], ['Pending', day > 26 ? 0.35 : 0.01], ['Delivered', 1]]);
    delivery.push({ order_id: id, status, collected: status === 'Delivered' ? total : 0, shipping_cost: status === 'Cancelled' ? 0 : 45 });
  }
}

// Real-world mess the reconciliation must catch
orders.push({ order_id: '#9001', created_at: '2026-09-05', utm_campaign: '(organic / direct)', payment: 'COD', city: 'Cairo', total: 1260, note: 'TEST ORDER' });
orders.push({ order_id: '#9002', created_at: '2026-09-18', utm_campaign: '(organic / direct)', payment: 'COD', city: 'Cairo', total: 510, note: 'TEST ORDER' });
delivery.push({ ...delivery[40] }); // same order entered twice in the sheet
delivery.splice(77, 1); // order missing from the sheet

// Meta's own numbers: counts view-through and some orders twice, ignores returns
const meta = CAMPAIGNS.filter((c) => c.spend).map((c) => {
  const own = orders.filter((o) => o.utm_campaign === c.name && !o.note);
  const inflate = 1.12 + rand() * 0.18;
  return {
    campaign: c.name,
    spend: c.spend,
    reported_purchases: Math.round(own.length * inflate),
    reported_value: Math.round(own.reduce((s, o) => s + o.total, 0) * inflate),
  };
});

const toCsv = (rows) => {
  const cols = [...new Set(rows.flatMap(Object.keys))];
  return [cols.join(','), ...rows.map((r) => cols.map((c) => (r[c] ?? '')).join(','))].join('\n') + '\n';
};
const dir = path.join(__dirname, 'data');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'shopify_orders.csv'), toCsv(orders));
fs.writeFileSync(path.join(dir, 'delivery_sheet.csv'), toCsv(delivery));
fs.writeFileSync(path.join(dir, 'meta_campaigns.csv'), toCsv(meta));
console.log(`Demo data: ${orders.length} orders, ${delivery.length} sheet rows, ${meta.length} campaigns`);
