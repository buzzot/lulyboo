'use strict';
// Supply-chain planning (Plan → Buy → Ship → Store → Deliver), read-only on everything else in the portal.
//
//   Source   Business Central's "Planning Availability" report (Excel), uploaded by hand for now (a later
//            read-only API refresh replaces the upload; everything below stays the same). One upload = one
//            snapshot row in plan_snapshots: per item the stock on hand and every dated requirement / receipt.
//   Portal   Supplier POs are matched to the portal's PO lines (PO number + SKU) to find where the goods really
//            are — ready-to-ship check, container ETD / ETA, delivery, receiving — and when they reach the
//            warehouse. That date replaces Business Central's PO date when the portal knows better.
//   Engine   Per item: projected balance by day — firm orders only (customer orders) and with forecasts
//            ("PROJECTION…" orders). Customer orders are filled in ship-date order: on time · complete later
//            (waiting for a PO) · can't complete (no PO). Restock advice: the lowest balance with forecasts,
//            plus safety stock, rounded up to full cartons; order-by = first short day − lead time.
//   Costs    Read from what the portal already records (PO value, supplier payments, forwarder invoices, customs
//            entries) plus expenses added here (plan_expenses). Nothing in those modules is changed.

const PL = require('./planning');

const LEAD_DAYS = 75;       // production (45) + to ETD (7) + ocean to LA (18) + port → warehouse (5)
const TO_ETD = 7; const TRANSIT = 18; const TO_WH = 5;
const HORIZON = 180;        // restock advice looks this many days ahead
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const n0 = (v) => Number(v) || 0;
const nsku = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const day = (v) => (v ? String(v).slice(0, 10) : null);
const days = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);

// ── Parse the report ──────────────────────────────────────────────────────────
const SKU_RE = /^[A-Z0-9][A-Z0-9-]{1,12} ?\d{2,4}[A-Z]?$/i;
/** "11/30/26" · "11/30/2026" · Excel serial → YYYY-MM-DD */
function isoOf(v) {
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10);
  const m = String(v || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/); if (!m) return null;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
}
const cells = (row) => (row || []).map((x, i) => ({ i, v: typeof x === 'string' ? x.trim() : x })).filter((c) => c.v !== '' && c.v != null);
const isForecast = (party, doc) => /PROJECTION/i.test(String(party || '')) || /^PROJECTION/i.test(String(doc || ''));

/** rows (from the xlsx reader) → { report_date, items: [{ sku, name, avail, rows: [...] }] } */
function parseRows(rows) {
  const items = []; let cur = null; let cols = null; let reportDate = null;
  for (const row of rows) {
    const cs = cells(row); if (!cs.length) continue;
    if (!reportDate) { const d = cs.find((c) => typeof c.v === 'string' && /^[A-Z][a-z]+ \d{1,2}, \d{4}$/.test(c.v)); if (d) reportDate = new Date(`${d.v} 12:00 UTC`).toISOString().slice(0, 10); }
    const txt = cs.map((c) => String(c.v));
    if (txt[0] === 'Date' && txt.includes('Projected Balance')) { cols = {}; for (const c of cs) cols[String(c.v)] = c.i; continue; }
    if (cs.length === 2 && typeof cs[0].v === 'string' && SKU_RE.test(cs[0].v) && typeof cs[1].v === 'string' && !isoOf(cs[0].v)) {
      cur = { sku: cs[0].v.replace(/\s+/g, ' '), name: cs[1].v, avail: 0, rows: [] }; items.push(cur); continue;
    }
    if (cur && txt[0] === 'Available Inventory') { cur.avail = n0(cs[1]?.v); continue; }
    const date = isoOf(cs[0].v);
    if (!cur || !date) continue;
    const at = (k) => (cols && cols[k] != null ? row[cols[k]] : undefined);
    let r;
    if (cols && at('Projected Balance') !== undefined && at('Projected Balance') !== '') {
      r = { supplier: String(at('Supplier Name') || '').trim(), customer: String(at('Customer Name') || '').trim(), gross: n0(at('Gross Requirement')), planned: n0(at('Planned Receipts')),
        scheduled: n0(at('Scheduled Receipts')), balance: n0(at('Projected Balance')), type: String(at('Document Type') || '').trim(), doc: String(at('Document No.') || '').trim() };
    } else {   // no header columns found: read the filled cells in order
      const v = cs.map((c) => c.v); const nums = v.slice(1).filter((x) => typeof x === 'number');
      const strs = v.slice(1).filter((x) => typeof x !== 'number');
      const type = strs.find((s) => /order|transfer|journal|production/i.test(s)) || '';
      r = { gross: n0(nums[0]), planned: n0(nums[1]), scheduled: n0(nums[2]), balance: n0(nums[3]), type, doc: String(strs[strs.length - 1] || ''), supplier: '', customer: '' };
      const party = strs.find((s) => s !== type && s !== r.doc) || '';
      if (/purchase/i.test(type)) r.supplier = party; else r.customer = party;
    }
    r.date = date; cur.rows.push(r);
  }
  return { report_date: reportDate, items: items.filter((it) => it.rows.length || it.avail) };
}
function parseFile(buf) {
  const IM = require('./importer');
  const rows = IM.parseXlsx(buf);
  const out = parseRows(rows);
  if (!out.items.length) throw new Error('No items found — upload the "Planning Availability" report exported from Business Central (Excel)');
  return out;
}

// ── Portal context (read only) ───────────────────────────────────────────────
async function portal(db) {
  const L = (t, o) => db.list(t, o).catch(() => []);
  const [lines, conts, receipts, checks, sups, outb, insps, pays, entries, products, expenses, scs] = await Promise.all([
    L('plan_orders'), L('plan_containers'), L('wh_receipts'), L('ready_checks'), L('suppliers', { select: 'id,name' }), L('outbound_orders'),
    L('inspections'), L('po_payments'), L('customs_entries'), L('products'), L('plan_expenses', { order: 'created_at.desc' }), L('ship_confirmations')]);
  const C = Object.fromEntries(conts.map((c) => [c.id, c]));
  const S = Object.fromEntries(sups.map((s) => [s.id, s.name]));
  const byPo = new Map(); for (const l of lines) { const k = PL.normPo(l.po); if (!byPo.has(k)) byPo.set(k, []); byPo.get(k).push(l); }
  const prod = new Map(); for (const p of products) { const k = nsku(p.supplier_sku); if (k && !prod.has(k)) prod.set(k, p); }
  const soMap = new Map(); for (const o of outb) if (o.so_no) soMap.set(String(o.so_no).toUpperCase(), o);
  return { lines, C, receipts, checks, S, outb, insps, pays, entries, prod, expenses, scs, byPo, soMap };
}

/** Where the goods of one portal PO line are, and when they should be in the warehouse. */
function journeyOf(ctx, l) {
  const c = l.container_id ? ctx.C[l.container_id] : null; const f = c?.fwd || {};
  const rc = c ? ctx.receipts.find((r) => r.container_id === c.id) : null;
  const rcLine = rc ? (rc.lines || []).find((x) => x.id === l.id) : null;
  const chk = ctx.checks.filter((k) => (k.items || []).some((it) => it.line_id === l.id || (PL.normPo(it.po) === PL.normPo(l.po) && nsku(it.sku) === nsku(l.sku)))).sort((a, b) => String(b.sent_at || '').localeCompare(String(a.sent_at || '')))[0] || null;
  const ready = day(chk?.facts?.new_date) || day(l.ready_date);
  const etd = day(f.atd) || day(f.etd) || null; const eta = day(f.ata) || day(f.eta) || null;
  const delivered = day(c?.delivered_at) || (rc && ['submitted', 'reviewed'].includes(rc.status) ? day(rc.submitted_at || rc.started_at) : null);
  const planned = day(c?.delivery?.date);
  let wh; let basis;
  if (l.received_at || delivered) { wh = day(l.received_at) || delivered; basis = 'received'; }
  else if (planned) { wh = planned; basis = 'delivery booked'; }
  else if (eta) { wh = PL.addDays(eta, TO_WH); basis = f.ata ? 'arrived at port + 5 days' : 'container ETA + 5 days'; }
  else if (etd) { wh = PL.addDays(etd, TRANSIT + TO_WH); basis = 'ETD + ~23 days'; }
  else if (ready) { wh = PL.addDays(ready, TO_ETD + TRANSIT + TO_WH); basis = `ready ${chk?.facts?.new_date ? '(supplier)' : ''} + ~30 days`.replace(/\s+/g, ' '); }
  const stage = l.received_at || delivered ? 'received' : f.ata || f.arrived ? 'arrived' : etd && (f.atd || etd <= today()) ? 'sailed' : c ? 'booked' : l.shipped ? 'shipped' : chk && ['confirmed', 'applied'].includes(chk.status) ? 'ready' : 'production';
  return { c, rc, rcLine, chk, ready, etd, eta, delivered, planned, wh, basis, stage, got: rcLine ? (rcLine.pallets || []).reduce((a, p) => a + n0(p.ctns), 0) : null };
}
const STAGES = [['production', 'In production'], ['ready', 'Ready'], ['booked', 'On a container'], ['sailed', 'On the water'], ['arrived', 'At the port'], ['received', 'In the warehouse']];
const stageLabel = (k) => (STAGES.find((s) => s[0] === k) || ['', k])[1];

// ── The engine ────────────────────────────────────────────────────────────────
/** One item: events with realistic dates, firm-only and with-forecast balances, first short days. */
function itemPlan(it, ctx, t = today()) {
  const ev = [];
  for (const r of it.rows) {
    const supply = n0(r.scheduled) + n0(r.planned); const demand = n0(r.gross);
    if (!supply && !demand) continue;
    const forecast = isForecast(r.customer || r.supplier, r.doc);
    // not real demand / supply: lines dated 2029+, qty-1 forecast markers, forecasts already in the past
    const placeholder = r.date >= '2029-01-01' || (forecast && supply + demand <= 1) || (forecast && demand && r.date < t);
    const e = { date: r.date, bc: r.date, doc: r.doc, type: r.type, party: r.supplier || r.customer, demand, supply, placeholder, forecast, bcBalance: r.balance };
    if (supply && /purchase/i.test(r.type) && !e.forecast) {
      const pl = (ctx?.byPo.get(PL.normPo(r.doc)) || []).filter((l) => nsku(l.sku) === nsku(it.sku));
      if (pl.length) { const j = journeyOf(ctx, pl[0]); e.journey = j; e.line = pl[0]; e.supplierId = pl[0].supplier_id; if (j.wh && j.basis !== 'received') e.date = j.wh; }
      if (e.date < t && !(e.journey?.basis === 'received')) e.late = true;   // past due, still open
    }
    ev.push(e);
  }
  // same day: receipts after demand (a container that lands on the pick-up day doesn't help that truck)
  ev.sort((a, b) => a.date.localeCompare(b.date) || (a.supply ? 1 : 0) - (b.supply ? 1 : 0));
  let firm = n0(it.avail); let all = n0(it.avail); let firstFirm = null; let firstAll = null; let minAll = all; let minAllDate = null;
  for (const e of ev) {
    if (e.placeholder) continue;
    const inc = e.supply; const out = e.forecast ? 0 : e.demand; const outAll = e.demand;
    firm += inc - out; all += inc - outAll; e.firm = firm; e.all = all;
    if (firm < 0 && !firstFirm && !e.forecast && out) firstFirm = e;
    if (all < 0 && !firstAll) firstAll = e;
    if (e.date <= PL.addDays(t, HORIZON) && all < minAll) { minAll = all; minAllDate = e.date; }
  }
  return { sku: it.sku, name: it.name, avail: n0(it.avail), ev, firstFirm, firstAll, minAll, minAllDate, end: all };
}

/** Customer orders: fill firm demand in date order per item (earliest ship date first). Each order line knows where its
 *  pieces come from — on hand today, a supplier PO that arrives before the ship date (with spare days), or a PO that
 *  arrives after it (late) — and what stays short. On-hand goes to the earliest orders, then each PO in arrival order. */
function ordersOf(plans, ctx, t = today(), within = 60) {
  const orders = new Map();
  for (const p of plans) {
    const queue = p.ev.filter((e) => !e.placeholder && !e.forecast);
    const lots = [{ stock: true, left: Math.max(0, p.avail) }];
    const back = p.avail < 0 ? [{ l: null, need: -p.avail }] : [];   // negative stock: the first supply pays it back
    const mine = [];
    let bal = p.avail; let prevQty = 0; let prevN = 0; let inBefore = 0;
    for (let i = 0; i < queue.length; i++) {
      const e = queue[i]; bal += e.supply - e.demand;
      if (e.supply) {
        let q = e.supply;
        for (const b of back) { if (!q) break; const take = Math.min(b.need, q); if (!take) continue; b.need -= take; q -= take; if (b.l) b.l.fromPos.push({ e, doc: e.doc, qty: take, date: e.date, late: true }); }
        for (let k = back.length - 1; k >= 0; k--) if (!back[k].need) back.splice(k, 1);
        if (q) lots.push({ e, left: q });
      }
      if (!e.demand) { if (e.supply) inBefore += e.supply; continue; }
      let need = e.demand; const parts = [];
      for (const lot of lots) { if (!need) break; if (!lot.left) continue; const take = Math.min(need, lot.left); lot.left -= take; need -= take; parts.push({ lot, take }); }
      if (!/sales/i.test(e.type)) { if (need) back.push({ l: null, need }); if (e.supply) inBefore += e.supply; prevQty += e.demand; prevN++; continue; }
      const before = bal + e.demand; const next = queue.slice(i + 1).find((x) => x.supply);
      const l = { sku: p.sku, name: p.name, qty: e.demand, date: e.date,
        fromStock: parts.filter((x) => x.lot.stock).reduce((a, x) => a + x.take, 0),
        fromPos: parts.filter((x) => !x.lot.stock).map((x) => ({ e: x.lot.e, doc: x.lot.e.doc, qty: x.take, date: x.lot.e.date, late: false })),
        stock: { avail: p.avail, prevQty, prevN, inBefore, before, after: bal, next: next ? { doc: next.doc, qty: next.supply, date: next.date } : null } };
      if (need) back.push({ l, need });
      mine.push({ l, doc: e.doc, party: e.party, date: e.date });
      prevQty += e.demand; prevN++;
    }
    const left = new Map(back.filter((b) => b.l).map((b) => [b.l, b.need]));
    for (const { l, doc, party, date } of mine) {
      l.short = left.get(l) || 0;
      for (const f of l.fromPos) f.spare = f.late ? -days(date, f.date) : days(f.date, date);
      const lateParts = l.fromPos.filter((f) => f.late); const onTime = l.fromPos.filter((f) => !f.late);
      l.onTime = l.fromStock + onTime.reduce((a, f) => a + f.qty, 0);
      l.dep = onTime.length > 0; l.spare = onTime.length ? Math.min(...onTime.map((f) => f.spare)) : null;
      l.when = l.short ? null : lateParts.length ? lateParts.map((f) => f.date).sort().pop() : null;
      l.via = lateParts.map((f) => f.e);
      l.status = l.short ? 'none' : lateParts.length ? 'late' : 'ok';
      l.overdue = onTime.some((f) => f.e.late);   // relies on a PO whose date has passed and that isn't received
      l.risk = l.status === 'ok' && ((l.spare != null && l.spare <= 3) || l.overdue);
      const o = orders.get(doc) || { no: doc, customer: party, date, lines: [] };
      if (date < o.date) o.date = date;
      o.lines.push(l); orders.set(doc, o);
    }
  }
  const out = [];
  for (const o of orders.values()) {
    if (o.date < PL.addDays(t, -7) || (within && o.date > PL.addDays(t, within))) continue;
    const st = o.lines.map((l) => l.status);
    o.status = st.includes('none') ? 'none' : st.includes('late') ? 'late' : 'ok';
    o.complete = o.status === 'late' ? o.lines.map((l) => l.when).filter(Boolean).sort().pop() : null;
    o.qty = o.lines.reduce((a, l) => a + l.qty, 0); o.ready = o.lines.reduce((a, l) => a + l.onTime, 0); o.inStock = o.lines.reduce((a, l) => a + l.fromStock, 0);
    o.dep = o.lines.some((l) => l.dep); const sp = o.lines.map((l) => l.spare).filter((x) => x != null); o.spare = sp.length ? Math.min(...sp) : null;
    o.overdue = o.lines.some((l) => l.overdue); o.risk = o.status === 'ok' && ((o.spare != null && o.spare <= 3) || o.overdue);
    o.pos = [...new Map(o.lines.flatMap((l) => l.fromPos.filter((f) => !f.late)).map((f) => [f.doc, f.e])).values()];
    const ob = ctx?.soMap.get(String(o.no).toUpperCase()); if (ob) o.outbound = ob;
    out.push(o);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.customer.localeCompare(b.customer));
}

/** Units per carton for an item: the latest portal PO line, else the product. */
function upcOf(ctx, p) {
  const lastPo = [...(p.ev || [])].reverse().find((e) => e.supply && e.line);
  return n0(lastPo?.line?.units_per_carton) || n0(ctx?.prod.get(nsku(p.sku))?.units_per_carton) || 0;
}

/** Customer order lines that depend on one supplier PO, with the latest dates each step must hit. */
function pegOf(orders, po) {
  const k = PL.normPo(po); const rows = [];
  for (const o of orders) for (const l of o.lines) for (const f of l.fromPos) if (PL.normPo(f.doc) === k) rows.push({ o, l, f });
  rows.sort((a, b) => a.o.date.localeCompare(b.o.date));
  const need = rows[0]?.o.date || null;
  const plan = need ? { wh: PL.addDays(need, -2), eta: PL.addDays(need, -2 - TO_WH), etd: PL.addDays(need, -2 - TO_WH - TRANSIT), ready: PL.addDays(need, -2 - TO_WH - TRANSIT - TO_ETD) } : null;
  return { rows, need, plan, qty: rows.reduce((a, r) => a + r.f.qty, 0) };
}

/** Restock advice for one item, or null. Timing gaps (a PO landing a few days after an order) are not a reason to buy
 *  more — they are handled by moving the pick-up or expediting. Advice comes when everything already ordered,
 *  pulled forward, still doesn't cover the demand (firm + forecast) of the next HORIZON days plus safety stock. */
function restockOf(p, ctx, { safety = 0, lead = LEAD_DAYS, t = today() } = {}) {
  const end = PL.addDays(t, HORIZON);
  const evs = p.ev.filter((e) => !e.placeholder && e.date <= end);
  const supply = evs.reduce((a, e) => a + e.supply, 0);
  let cum = 0; let needDate = null;
  for (const e of evs) { cum += e.demand; if (!needDate && p.avail + supply - cum < safety) needDate = e.date; }
  const net = p.avail + supply - cum;
  if (net >= safety) return null;
  const pr = ctx?.prod.get(nsku(p.sku));
  const lastPo = [...p.ev].reverse().find((e) => e.supply && e.line);
  const upc = n0(lastPo?.line?.units_per_carton) || n0(pr?.units_per_carton) || 0;
  const need = safety - net; const qty = upc ? Math.ceil(need / upc) * upc : need;
  const by = needDate ? PL.addDays(needDate, -lead) : null;
  return { qty, upc, ctns: upc ? qty / upc : null, by, late: !!(by && by < t), need: needDate, net, supplierId: lastPo?.supplierId || pr?.supplier_id || null, supplier: [...p.ev].reverse().find((e) => e.supply && /purchase/i.test(e.type) && !e.forecast)?.party || null };
}

/** Everything for the pages, from the latest snapshot. */
async function build(db, { snap = null } = {}) {
  const s = snap || (await db.list('plan_snapshots', { order: 'created_at.desc', limit: 1 }).catch(() => []))[0];
  if (!s) return null;
  const ctx = await portal(db); const t = today();
  const plans = (s.items || []).map((it) => itemPlan(it, ctx, t));
  const orders = ordersOf(plans, ctx, t, 0);
  for (const p of plans) p.restock = restockOf(p, ctx, { t });
  return { snap: s, ctx, plans, orders, t };
}

// ── Numbers for the overview and the cockpit ─────────────────────────────────
function stats(B) {
  const { plans, orders, t, ctx } = B; const in60 = PL.addDays(t, 60);
  const o60 = orders.filter((o) => o.date >= t && o.date <= in60);
  const evs = plans.flatMap((p) => p.ev.map((e) => ({ ...e, p })));
  const pos = evs.filter((e) => e.supply && /purchase/i.test(e.type) && !e.forecast && !e.placeholder);
  const stage = (k) => pos.filter((e) => (e.journey?.stage || 'production') === k);
  return {
    items: plans.length, stockPcs: plans.reduce((a, p) => a + Math.max(0, p.avail), 0), zero: plans.filter((p) => p.avail <= 0).length,
    negative: plans.filter((p) => p.avail < 0),
    firmShort: plans.filter((p) => p.firstFirm && p.firstFirm.date <= in60),
    fcShort: plans.filter((p) => !p.firstFirm && p.firstAll && !p.firstAll.placeholder),
    restock: plans.filter((p) => p.restock), restockLate: plans.filter((p) => p.restock?.late),
    orders60: o60, ok: o60.filter((o) => o.status === 'ok'), late: o60.filter((o) => o.status === 'late'), none: o60.filter((o) => o.status === 'none'),
    pos, posLate: pos.filter((e) => e.late), posMatched: pos.filter((e) => e.journey),
    inProd: [...stage('production'), ...stage('ready')], onWater: [...stage('booked'), ...stage('sailed'), ...stage('arrived')],
    placeholders: evs.filter((e) => e.placeholder).length,
    idle: plans.filter((p) => p.avail > 1000 && !p.ev.some((e) => e.demand && !e.placeholder && e.date <= PL.addDays(t, 180))),
    receiving: ctx.receipts.filter((r) => r.status === 'submitted' || r.status === 'unloading'),
    outbound: ctx.outb.filter((o) => o.status !== 'shipped'),
  };
}

// ── Costs (read from the portal's own records) ───────────────────────────────
function poCosts(ctx, po, { lines = null } = {}) {
  const k = PL.normPo(po); const ls = lines || ctx.byPo.get(k) || [];
  const goods = ls.reduce((a, l) => a + n0(l.qty) * n0(l.unit_price), 0);
  const paid = ctx.pays.filter((p) => PL.normPo(p.po) === k && p.status !== 'cancelled');
  const paidAmt = paid.filter((p) => p.status === 'paid').reduce((a, p) => a + n0(p.paid_amount || p.amount), 0);
  // freight: forwarder invoices on the container, shared by CBM of the lines on it
  let freight = 0; const fdocs = [];
  for (const cid of [...new Set(ls.map((l) => l.container_id).filter(Boolean))]) {
    const c = ctx.C[cid]; if (!c) continue;
    const inv = (c.record?.files || []).filter((x) => x.ai?.type === 'invoice').map((x) => ({ name: x.name, usd: n0(x.ai.facts?.ocean_usd) + (x.ai.facts?.charges || []).reduce((a, ch) => a + n0(ch.usd), 0) }));
    const tot = inv.reduce((a, x) => a + x.usd, 0); if (!tot) continue;
    const all = ctx.lines.filter((l) => l.container_id === cid); const cb = (l) => n0(l.cbm);
    const sum = all.reduce((a, l) => a + cb(l), 0); const mine = ls.filter((l) => l.container_id === cid).reduce((a, l) => a + cb(l), 0);
    const share = sum ? mine / sum : all.length ? ls.filter((l) => l.container_id === cid).length / all.length : 0;
    freight += tot * share; fdocs.push({ container: c.name || c.container_no, total: tot, share });
  }
  // duty + fees: customs entry lines split to this PO
  let duty = 0;
  for (const en of ctx.entries.filter((e) => e.status === 'saved')) for (const ln of en.lines || []) for (const pr of ln.products || []) if (PL.normPo(pr.po) === k) duty += n0(pr.duty) + n0(pr.fees);
  const extra = ctx.expenses.filter((x) => x.scope === 'po' && PL.normPo(x.ref) === k);
  const extraAmt = extra.reduce((a, x) => a + n0(x.amount), 0);
  return { goods, paid, paidAmt, freight, fdocs, duty, extra, extraAmt, total: goods + freight + duty + extraAmt };
}

module.exports = { LEAD_DAYS, HORIZON, TO_ETD, TRANSIT, TO_WH, STAGES, stageLabel, isoOf, parseRows, parseFile, portal, journeyOf, itemPlan, ordersOf, upcOf, pegOf, restockOf, build, stats, poCosts, nsku, days, today };
