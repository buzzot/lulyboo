'use strict';
// Planning — Plan → Buy → Ship → Store → Deliver (src/plan.js). Read-only on the rest of the portal: the only
// things written here are the uploaded Business Central report (plan_snapshots) and expenses added on a PO or a
// customer order (plan_expenses).
//   GET  /admin/plan                  overview: the five stages, decisions, upload
//   POST /admin/plan/upload           Planning Availability report (.xlsx) → new snapshot
//   GET  /admin/plan/cockpit          shortages, restock advice, late POs, data cleanup
//   GET  /admin/plan/orders           customer orders: ?view=forecast (default) | order | item
//   GET  /admin/plan/item/:sku        one item: projected balance chart, documents, POs, advice
//   GET  /admin/plan/po/:po           supplier PO journey: stages, containers, costs, customer orders it feeds
//   GET  /admin/plan/so/:no           customer order journey: lines, where each comes from, outbound, costs
//   POST /admin/plan/expense          add an expense to a PO / customer order · POST /admin/plan/expense/:id/delete

const { html, raw } = require('../lib/html');
const { HttpError, parseForm, flash, takeFlash } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const PL = require('../planning');
const PN = require('../plan');
const ST = require('../staff');

const B = '/admin/plan';
const fN = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const usd = (n) => `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
const sh = (d) => (d ? PL.short(String(d).slice(0, 10)) : '—');
const wd = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) : '—');
const inDays = (t, d) => { const n = PN.days(t, d); return n === 0 ? 'today' : n > 0 ? `in ${n} day${n === 1 ? '' : 's'}` : `${-n} day${n === -1 ? '' : 's'} ago`; };
const enc = encodeURIComponent;
const CATS = [['freight', 'Freight / ocean'], ['trucking', 'Trucking / drayage'], ['customs', 'Customs / duty / broker'], ['inspection', 'Inspection'], ['warehouse', 'Warehouse / handling'], ['samples', 'Samples'], ['packaging', 'Packaging / labels'], ['other', 'Other']];
const catName = (k) => (CATS.find((c) => c[0] === k) || ['', k || 'Other'])[1];

function ddSel(name, value, opts) {
  const cur = opts.find(([v]) => String(v) === String(value ?? '')) || opts[0];
  return html`<details class="dd dd-sel" data-dd data-ddsel><summary class="dd-field"><span data-ddsel-label>${cur ? cur[1] : ''}</span><span class="dd-car" aria-hidden="true">▾</span></summary>
    <div class="dd-menu">${opts.map(([v, l]) => html`<button type="button" data-v="${v}" class="${String(v) === String(cur?.[0]) ? 'on' : ''}">${l}</button>`)}</div><input type="hidden" name="${name}" value="${cur ? cur[0] : ''}"></details>`;
}

module.exports = function planRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const role = (req) => req.staff?.role || ST.current()?.role || 'admin';
  const costs = (req) => ST.can(role(req), 'costs');
  // a link only when this user may open it (the Warehouse manager sees Planning but not Orders / Logistics)
  const may = (href) => !!href && !ST.deny(ST.current()?.role || 'admin', 'GET', String(href).split(/[?#]/)[0]);
  const canUpload = () => !ST.deny(ST.current()?.role || 'admin', 'POST', `${B}/upload`);
  const newerOnly = (req) => role(req) === 'whmanager';
  const by = (req) => req.staff?.name || 'Admin';
  const pg = (req, res, title, body, tab = 'plan') => res.html(page({ title, req, nav: adminNav(tab), flash: takeFlash(req, res), wide: true, body }));
  const load = async () => { try { return await PN.build(db); } catch (e) { if (/plan_snapshots/.test(e.message)) return null; throw e; } };
  // item photos (thumbs) for a list of SKUs
  async function photos(ctx, skus) {
    const ids = [...new Set(skus.map((s) => ctx.prod.get(PN.nsku(s))?.id).filter(Boolean))]; if (!ids.length) return {};
    const imgs = await require('../services').imagesFor(db, ids).catch(() => ({}));
    const urls = await db.storage.signedUrls(ids.map((i) => imgs[i]?.[0]?.thumb_path).filter(Boolean)).catch(() => ({}));
    const out = {}; for (const s of skus) { const p = ctx.prod.get(PN.nsku(s)); const u = p && urls[imgs[p.id]?.[0]?.thumb_path]; if (u) out[s] = u; }
    return out;
  }
  const pic = (ph, sku, cls = '') => (ph[sku] ? html`<img class="${`pl-pic ${cls}`}" src="${ph[sku]}" alt="" loading="lazy">` : html`<span class="${`pl-pic none ${cls}`}" aria-hidden="true">📦</span>`);
  const head = (B0, title, sub) => html`<div class="pl-head"><div><div class="pl-kick">Planning</div>${title ? html`<h1>${title}</h1>` : ''}${sub ? html`<p class="muted">${sub}</p>` : ''}</div>
    ${B0 ? html`<span class="pl-src" title="${`Uploaded ${B0.snap.created_at ? new Date(B0.snap.created_at).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }) : ''}${B0.snap.created_by ? ` by ${B0.snap.created_by}` : ''}`}">📄 Planning Availability · ${sh(B0.snap.report_date || B0.snap.created_at)}${B0.snap.filename ? ` · ${B0.snap.filename}` : ''}</span>` : ''}</div>`;
  const upload = (big = false) => html`<form method="post" action="${`${B}/upload`}" enctype="multipart/form-data" class="${`pl-up ${big ? 'big' : ''}`}" data-busy>
    <div class="mdrop small" data-filebox data-max="1"><div class="mdrop-box"><input type="file" name="file" accept=".xlsx" aria-label="Planning Availability report"><span class="dz-main" data-main><b>Business Central → Planning Availability</b> — drop or paste the Excel export (.xlsx)</span></div></div>
    <button class="btn">Upload</button></form>`;
  const empty = (req, res) => pg(req, res, 'Planning', html`${head(null, 'Planning', 'Plan → Buy → Ship → Store → Deliver, from Business Central’s Planning Availability report and what the portal knows about every PO and container.')}
    <div class="card pl-empty"><h2>Start with the report</h2><p>In Business Central run <b>Planning Availability</b> for all items and export it to Excel. Upload it here — nothing else in the portal changes.</p>${canUpload() ? upload(true) : html`<p class="muted">The office uploads it — Planning shows here once it's in.</p>`}</div>`);

  // ── PO pop-up: supplier PO → journey stages, quantity, realistic warehouse date ──
  const STG = PN.STAGES;
  const poCard = (e, t) => {
    const j = e.journey; const st = j?.stage || 'production'; const idx = STG.findIndex((s) => s[0] === st);
    const dates = { production: j?.line?.created_at ? sh(j.line.created_at) : '', ready: j?.ready ? sh(j.ready) : '', booked: j?.c ? (j.c.name || j.c.container_no || '') : '', sailed: j?.etd ? sh(j.etd) : '', arrived: j?.eta ? sh(j.eta) : '', received: j?.wh ? sh(j.wh) : '' };
    const moved = j?.wh && e.bc && j.wh !== e.bc ? PN.days(e.bc, j.wh) : 0;
    return html`<span class="or-pc-card pl-poc" data-wide><b>${realPo(e) ? html`<a href="${realPo(e)}">PO ${e.doc}</a>` : `PO ${e.doc}`} · ${fN(e.supply)} pcs</b><span class="sub">${j?.c?.fwd?.booking_no ? html`Shipping order (S/O) <b>${j.c.fwd.booking_no}</b>` : j?.c ? 'Shipping order (S/O) not in the portal yet' : 'Not on a shipping order yet'}</span>
      <span class="pl-tl">${STG.map(([k, l], i) => html`<span class="${i <= idx ? 'on' : ''}"><i></i>${l}<small>${dates[k] || ''}</small></span>`)}</span>
      <span class="pl-pcv">${j ? html`${PN.stageLabel(st)} · in the warehouse ${j.basis === 'received' ? '' : '≈ '}<b>${sh(j.wh || e.date)}</b>${j.basis ? ` (${j.basis})` : ''}` : html`Not in the portal yet — Business Central date <b>${sh(e.bc)}</b>`}</span>
      ${moved ? html`<span class="${`pl-pcn ${moved > 0 ? 'warn' : ''}`}">${moved > 0 ? `⚠ ${moved} days later than Business Central's date (${sh(e.bc)})` : `${-moved} days earlier than Business Central's date (${sh(e.bc)})`}</span>` : ''}
      ${e.late ? html`<span class="pl-pcn warn">⚠ Business Central date ${sh(e.bc)} has passed and it isn't received</span>` : ''}
      <span class="pl-pcl"><a href="${`${B}/po/${enc(e.doc)}`}">Open the PO journey →</a></span></span>`;
  };
  // the real PO in Orders (supplier + PO), when the portal has it
  const realPo = (e) => (e.supplierId && may('/admin/orders/view') ? `/admin/orders/view?supplier=${enc(e.supplierId)}&po=${enc(e.doc)}` : '');
  // "From stock" with a hover card: on hand today → what earlier orders take → free for this order → left after it
  const fsCell = (l, shown = l.fromStock) => { const k = l.stock; if (!k) return fN(shown);
    return html`<span class="or-pc" tabindex="0" data-popcard>${fN(shown)}<span class="or-pc-card"><b>${l.sku} · stock for this order</b>
      <span class="pl-kv"><span>On hand today</span><span>${fN(k.avail)}</span></span>
      ${k.prevQty ? html`<span class="pl-kv"><span>Earlier orders take (${k.prevN})</span><span>−${fN(k.prevQty)}</span></span>` : ''}
      ${k.inBefore ? html`<span class="pl-kv"><span>Arriving before this order</span><span class="pos">+${fN(k.inBefore)}</span></span>` : ''}
      <span class="pl-kv tot"><span>Free for this order</span><span>${fN(k.before)}</span></span>
      <span class="pl-kv"><span>This order takes</span><span><b>−${fN(l.qty)}</b></span></span>
      <span class="pl-kv"><span>Left after this order</span><span><b class="${k.after < 0 ? 'neg' : ''}">${fN(k.after)}</b></span></span>
      ${k.next ? html`<span class="sub">Next incoming: PO ${k.next.doc} +${fN(k.next.qty)} · ${sh(k.next.date)}</span>` : ''}</span></span>`; };
  const onHand = (l) => (l.stock ? html`<em class="pl-oh2">${fN(l.stock.avail)} on hand</em>` : '');
  const poLink = (e, t) => html`<span class="pl-po" tabindex="0" data-popcard>PO ${e.doc}${poCard(e, t)}</span>`;

  // ── Where an order line's pieces come from: stock today · a PO arriving in time · a PO arriving late · short ──
  const dd = (n) => `${fN(n)} day${Math.abs(n) === 1 ? '' : 's'}`;
  const stg = (e) => (e?.journey ? PN.stageLabel(e.journey.stage).toLowerCase() : 'not in the portal yet');
  const lateQ = (l) => l.fromPos.filter((f) => f.late).reduce((a, f) => a + f.qty, 0);
  const bar3 = (qty, stock, onPo, late) => { const pc = (v) => (qty ? Math.max(0, (v / qty) * 100) : 0); const a = pc(stock); const b = pc(onPo); const c = pc(late);
    return html`<span class="pl-bar"><i class="g" style="${`width:${a}%`}"></i><i class="b" style="${`width:${b}%`}"></i><i class="a" style="${`width:${c}%`}"></i><i class="r" style="${`width:${Math.max(0, 100 - a - b - c)}%`}"></i></span>`; };
  const lineBar = (l) => bar3(l.qty, l.fromStock, l.onTime - l.fromStock, lateQ(l));
  const srcOf = (l, t) => html`<span class="pl-from">${l.fromStock ? html`<span>${fN(l.fromStock)} from stock</span>` : ''}${l.fromPos.map((f) => (f.late
    ? html`<span>${fN(f.qty)} on ${poLink(f.e, t)} · ${stg(f.e)} · in the warehouse ≈ ${sh(f.date)}, <b class="amb">${dd(-f.spare)} late</b></span>`
    : html`<span>${fN(f.qty)} on ${poLink(f.e, t)} · ${stg(f.e)} · ${f.e.late ? html`<b class="neg">past its date, not received</b>` : html`in the warehouse ≈ ${sh(f.date)}, <b class="${f.spare <= 3 ? 'amb' : ''}">${dd(f.spare)} before</b>`}</span>`))}${l.short ? html`<span><b class="neg">−${fN(l.short)} short</b>, no PO open</span>` : ''}</span>`;
  const lineChip = (l) => (l.status === 'none' ? html`<span class="pl-chip red">Short ${fN(l.short)}</span>` : l.status === 'late' ? html`<span class="pl-chip amb">Complete ${sh(l.when)}</span>`
    : l.risk ? html`<span class="pl-chip amb">At risk · ${l.overdue ? 'PO past its date' : `${dd(l.spare)} spare`}</span>` : l.dep ? html`<span class="pl-chip blu">Covered by incoming PO</span>` : html`<span class="pl-chip grn">From stock</span>`);
  const lineAct = (l, p) => (l.status === 'none' ? html`${p?.restock ? html`<a class="pl-act" href="${`${B}/item/${enc(l.sku)}#restock`}">+ Order ${p.restock.ctns ? `${fN(p.restock.ctns)} ctns` : `${fN(p.restock.qty)} pcs`} more</a>` : ''}<span class="pl-act">Split / ask customer</span>`
    : l.status === 'late' ? html`<span class="pl-act">Expedite PO ${l.via[0]?.doc || ''}</span>` : l.risk ? html`<span class="pl-act">${l.overdue ? 'Check' : 'Watch'} PO ${(l.overdue ? l.fromPos.find((f) => !f.late && f.e.late) : l.fromPos.find((f) => !f.late && f.spare === l.spare))?.doc || ''}</span>` : '');
  const ctnTxt = (upc, q) => (upc ? `${Number.isInteger(q / upc) ? fN(q / upc) : (q / upc).toFixed(1)} ctns` : '');

  // ── Overview ─────────────────────────────────────────────────────────────────
  router.get(B, G(async (req, res) => {
    const X = await load(); if (!X) return empty(req, res);
    const S = PN.stats(X); const t = X.t; const cs = costs(req);
    const pct = S.orders60.length ? Math.round((S.ok.length / S.orders60.length) * 100) : 100;
    const nextEta = S.onWater.map((e) => e.journey?.eta).filter((d) => d && d >= t).sort()[0];
    const openPcs = S.pos.reduce((a, e) => a + e.supply, 0);
    const m = (n, l, href, cls = '', sub = '') => (may(href) ? html`<a class="${`pl-m ${cls}`}" href="${href}"><b>${n}</b><span>${l}</span>${sub ? html`<em>${sub}</em>` : ''}</a>` : html`<div class="${`pl-m ${cls}`}"><b>${n}</b><span>${l}</span>${sub ? html`<em>${sub}</em>` : ''}</div>`);
    let money = null;
    if (cs) {
      const pos = [...new Set(S.pos.map((e) => e.doc))]; let goods = 0; let freight = 0; let duty = 0; let extra = 0;
      for (const po of pos) { const c = PN.poCosts(X.ctx, po); goods += c.goods; freight += c.freight; duty += c.duty; extra += c.extraAmt; }
      const paid30 = X.ctx.pays.filter((p) => p.status === 'paid' && p.paid_at && p.paid_at >= PL.addDays(t, -30)).reduce((a, p) => a + (Number(p.paid_amount || p.amount) || 0), 0);
      money = { goods, freight, duty, extra, paid30, n: pos.length };
    }
    // decisions: the most urgent first
    const dec = [
      ...S.none.slice(0, 4).map((o) => ({ cls: 'bad', t: `${o.customer} ${o.no} — can't ship complete ${sh(o.date)}`, s: o.lines.filter((l) => l.status === 'none').map((l) => `${l.sku} −${fN(l.short)}`).join(' · '), h: `${B}/so/${enc(o.no)}` })),
      ...S.late.slice(0, 4).map((o) => ({ cls: 'warn', t: `${o.customer} ${o.no} — complete ${sh(o.complete)}, ${PN.days(o.date, o.complete)} day${PN.days(o.date, o.complete) === 1 ? '' : 's'} after the pick-up`, s: 'move the pick-up or expedite the PO', h: `${B}/so/${enc(o.no)}` })),
      ...S.restockLate.filter((p) => p.restock.qty >= 100).slice(0, 4).map((p) => ({ cls: 'warn', t: `${p.sku} — restock ${fN(p.restock.qty)} pcs, order-by date ${sh(p.restock.by)} has passed`, s: p.name, h: `${B}/item/${enc(p.sku)}` })),
    ];
    pg(req, res, 'Planning', html`${head(X, 'Plan · Buy · Ship · Store · Deliver', 'One loop from customer demand to supplier orders and back to the customer. Click any number to go deeper.')}
      <div class="pl-flow">
        <section class="pl-st plan"><h3><span>1</span>Plan</h3>${m(S.firmShort.length, 'items short on customer orders', `${B}/cockpit#short`, S.firmShort.length ? 'bad' : 'ok', 'next 60 days')}${m(S.restock.length, 'restock advice', `${B}/cockpit#restock`, S.restockLate.length ? 'warn' : '', S.restockLate.length ? `${S.restockLate.length} past the order-by date` : 'next 180 days, firm + forecast')}${m(S.fcShort.length, 'short on forecast only', `${B}/cockpit#restock`)}</section>
        <section class="pl-st buy"><h3><span>2</span>Buy</h3>${m(S.pos.length, 'open supplier PO lines', `${B}/cockpit#pos`, '', `${fN(openPcs)} pcs`)}${m(S.inProd.length, 'in production / ready', `${B}/cockpit#pos`)}${m(S.posLate.length, 'past their date, not received', `${B}/cockpit#late`, S.posLate.length ? 'warn' : 'ok')}</section>
        <section class="pl-st ship"><h3><span>3</span>Ship</h3>${m(S.onWater.length, 'PO lines on a container', '/admin/logistics', '', nextEta ? `next arrival ${sh(nextEta)}` : '')}${m(S.posMatched.length, `of ${S.pos.length} PO lines tracked in the portal`, `${B}/cockpit#pos`, S.posMatched.length < S.pos.length ? '' : 'ok', 'real ETA instead of the BC date')}</section>
        <section class="pl-st store"><h3><span>4</span>Store</h3>${m(fN(S.stockPcs), 'pcs on hand', `${B}/orders?view=item`, '', `${S.items} items · ${S.zero} at zero`)}${m(S.receiving.length, 'containers unloading / to review', '/admin/warehouse', S.receiving.length ? 'warn' : '')}${m(S.negative.length + S.idle.length, 'stock to check', `${B}/cockpit#cleanup`, S.negative.length ? 'bad' : '', `${S.negative.length} negative · ${S.idle.length} no demand 180 days`)}</section>
        <section class="pl-st deliver"><h3><span>5</span>Deliver</h3>${m(`${pct}%`, `of ${S.orders60.length} customer orders ship complete on time`, `${B}/orders`, pct >= 95 ? 'ok' : pct >= 85 ? 'warn' : 'bad', 'next 60 days')}${m(S.late.length, 'complete but late', `${B}/orders`, S.late.length ? 'warn' : 'ok')}${m(S.none.length, 'can’t ship complete', `${B}/orders`, S.none.length ? 'bad' : 'ok')}${m(S.outbound.length, 'outbound orders in the warehouse', '/admin/outbound')}</section>
      </div>
      <div class="pl-cols"><section class="card"><h2>Decisions to make</h2>${dec.length ? html`<ul class="pl-dec">${dec.map((d) => html`<li class="${d.cls}">${may(d.h) ? html`<a href="${d.h}"><b>${d.t}</b><span>${d.s}</span></a>` : html`<a><b>${d.t}</b><span>${d.s}</span></a>`}</li>`)}</ul>` : html`<p class="muted">Nothing urgent — every customer order in the next 60 days ships complete on time.</p>`}</section>
        <section class="card">${money ? html`<h2>Open purchase orders — costs recorded</h2><dl class="pl-money"><div><dt>Goods (PO value)</dt><dd>${usd(money.goods)}</dd></div><div><dt>Freight (forwarder invoices)</dt><dd>${usd(money.freight)}</dd></div><div><dt>Duty &amp; customs fees</dt><dd>${usd(money.duty)}</dd></div><div><dt>Other expenses added</dt><dd>${usd(money.extra)}</dd></div><div class="tot"><dt>Supplier payments, last 30 days</dt><dd>${usd(money.paid30)}</dd></div></dl><p class="sub">${money.n} open POs. Open a PO for its full cost trail.</p>` : (!newerOnly(req) ? html`<h2>Costs</h2><p class="muted">Costs are shown to the Admin and Director.</p>` : '')}
          ${canUpload() ? html`<h2 class="pl-h2">New report</h2>${upload()}<p class="sub">Business Central → Planning Availability → Excel. A new upload replaces the numbers above; earlier uploads are kept.${newerOnly(req) ? ` Only a report dated after ${sh(X.snap.report_date)} can be uploaded.` : ''}</p>` : ''}</section></div>
      <p class="sub pl-note">Warehouse dates of supplier POs come from the portal when it knows them (ready-to-ship check, container ETD / ETA + ${5} days, delivery booked, received); otherwise Business Central’s date. Lead time for restock advice: ${PN.LEAD_DAYS} days.</p>`);
  }));

  router.post(`${B}/upload`, G(async (req, res) => {
    const { files } = await parseForm(req, { limitBytes: 25 * 1024 * 1024 });
    const f = [].concat(files?.file || []).flat().find((x) => x?.buffer?.length);
    if (!f) { flash(res, 'warn', 'Choose the Planning Availability Excel file first'); return res.redirect(B); }
    let r; try { r = PN.parseFile(f.buffer); } catch (e) { flash(res, 'warn', e.message); return res.redirect(B); }
    if (newerOnly(req)) {   // the Warehouse manager may only bring Planning forward, never replace it with an older or same-day report
      const cur = (await db.list('plan_snapshots', { order: 'created_at.desc', limit: 1 }).catch(() => []))[0];
      if (!r.report_date) { flash(res, 'warn', 'Can’t read the report date in this file — ask the office to upload it'); return res.redirect(B); }
      if (cur?.report_date && String(r.report_date) <= String(cur.report_date).slice(0, 10)) { flash(res, 'warn', `This report is dated ${sh(r.report_date)}. Planning already has the report of ${sh(cur.report_date)} — only a newer one can replace it.`); return res.redirect(B); }
    }
    try { await db.insert('plan_snapshots', { filename: String(f.name || '').slice(0, 160), report_date: r.report_date, items: r.items, stats: { items: r.items.length, rows: r.items.reduce((a, i) => a + i.rows.length, 0) }, created_by: by(req), created_at: new Date().toISOString() }); }
    catch (e) { flash(res, 'warn', /plan_snapshots/.test(e.message) ? 'Run supabase/plan.sql in Supabase first' : e.message); return res.redirect(B); }
    flash(res, 'ok', `Report read: ${r.items.length} items${r.report_date ? ` · ${sh(r.report_date)}` : ''}`); res.redirect(B);
  }));

  // ── Shortages & restock ──────────────────────────────────────────────────────
  router.get(`${B}/cockpit`, G(async (req, res) => {
    const X = await load(); if (!X) return empty(req, res);
    const S = PN.stats(X); const t = X.t;
    const short = S.firmShort.sort((a, b) => a.firstFirm.date.localeCompare(b.firstFirm.date));
    const ph = await photos(X.ctx, [...short, ...S.restock].map((p) => p.sku));
    const nextIn = (p) => p.ev.find((e) => e.supply && !e.placeholder && e.date >= p.firstFirm.date);
    const restock = S.restock.sort((a, b) => String(a.restock.by).localeCompare(String(b.restock.by)));
    const itemCell = (p) => html`<td><a class="pl-it" href="${`${B}/item/${enc(p.sku)}`}">${pic(ph, p.sku)}<span><b>${p.sku}</b><small>${p.name}</small></span></a></td>`;
    pg(req, res, 'Shortages & restock', html`${head(X, 'Shortages & restock')}
      <div class="pl-kpis"><div class="pl-k bad"><b>${short.length}</b><span>items short on customer orders</span><em>next 60 days</em></div><div class="pl-k warn"><b>${restock.length}</b><span>restock advice</span><em>${S.restockLate.length} past the order-by date</em></div><div class="pl-k warn"><b>${S.posLate.length}</b><span>PO lines past their date</span><em>open, not received</em></div><div class="pl-k"><b>${S.placeholders}</b><span>placeholder lines</span><em>qty 1 / dated 2029+ / old forecast — ignored</em></div></div>
      <section class="card" id="short"><h2>Short on customer orders</h2>${short.length ? html`<table class="pl-tbl"><tr><th>Item</th><th>First short</th><th class="r">On hand</th><th class="r">Short</th><th>Next supply</th><th>Suggested</th></tr>
        ${short.map((p) => { const e = p.firstFirm; const n = nextIn(p); return html`<tr>${itemCell(p)}<td><b>${wd(e.date)}</b><div class="sub">${inDays(t, e.date)} · ${e.party} <a href="${`${B}/so/${enc(e.doc)}`}">${e.doc}</a></div></td><td class="r">${fN(p.avail)}</td><td class="r neg">${fN(e.firm)}</td>
          <td>${n ? html`${poLink(n, t)}<div class="sub">${fN(n.supply)} pcs · ${sh(n.date)} · ${PN.days(e.date, n.date)} days after</div>` : html`<span class="pl-chip red">No PO open</span>`}</td>
          <td>${n ? html`<span class="pl-act">Move pick-up to ${sh(PL.addDays(n.date, 1))}</span><span class="pl-act">Expedite</span>` : html`<span class="pl-act">Ship without it / cut</span><a class="pl-act p" href="${`${B}/item/${enc(p.sku)}#restock`}">Restock</a>`}</td></tr>`; })}</table>` : html`<p class="muted">No item is short on customer orders in the next 60 days.</p>`}</section>
      <section class="card" id="restock"><h2>Restock advice</h2><p class="sub">Firm orders + forecasts of the next ${PN.HORIZON} days against stock and every PO already open (pulled forward). Rounded up to full cartons when the carton size is known.</p>
        ${restock.length ? html`<table class="pl-tbl"><tr><th>Item</th><th class="r">Order</th><th>Order by</th><th>Needed from</th><th>Last supplier</th></tr>
        ${restock.map((p) => html`<tr>${itemCell(p)}<td class="r"><b>${fN(p.restock.qty)} pcs</b>${p.restock.ctns ? html`<div class="sub">${fN(p.restock.ctns)} ctns × ${p.restock.upc}</div>` : ''}</td><td>${p.restock.late ? html`<span class="pl-chip red">${sh(p.restock.by)} — passed</span>` : html`<b>${sh(p.restock.by)}</b><div class="sub">${inDays(t, p.restock.by)}</div>`}</td><td>${sh(p.restock.need)}</td><td class="sub">${p.restock.supplier || '—'}</td></tr>`)}</table>` : html`<p class="muted">Stock and open POs cover the next ${PN.HORIZON} days.</p>`}</section>
      <section class="card" id="late"><h2>Supplier PO lines past their date</h2>${S.posLate.length ? html`<table class="pl-tbl"><tr><th>PO</th><th>Item</th><th class="r">Qty</th><th>Business Central date</th><th>Portal</th></tr>${S.posLate.sort((a, b) => a.bc.localeCompare(b.bc)).map((e) => html`<tr><td>${poLink(e, t)}<div class="sub">${e.party}</div></td><td><a href="${`${B}/item/${enc(e.p.sku)}`}">${e.p.sku}</a></td><td class="r">${fN(e.supply)}</td><td>${sh(e.bc)} <span class="sub">· ${-PN.days(t, e.bc)} days ago</span></td><td>${e.journey ? PN.stageLabel(e.journey.stage) : html`<span class="sub">not in the portal</span>`}</td></tr>`)}</table>` : html`<p class="muted">None.</p>`}</section>
      <section class="card" id="cleanup"><h2>Data to check in Business Central</h2><ul class="pl-clean">
        ${S.negative.map((p) => html`<li><span class="pl-chip red">Negative stock</span> <a href="${`${B}/item/${enc(p.sku)}`}">${p.sku}</a> ${p.name}: ${fN(p.avail)} pcs on hand — count it</li>`)}
        ${S.idle.map((p) => html`<li><span class="pl-chip">No demand</span> <a href="${`${B}/item/${enc(p.sku)}`}">${p.sku}</a> ${p.name}: ${fN(p.avail)} pcs, no order or forecast in 180 days</li>`)}
        <li><span class="pl-chip">Placeholders</span> ${S.placeholders} lines with qty 1, dated 2029+ or forecasts in the past — ignored by the plan</li></ul></section>`, 'plan-cockpit');
  }));

  // ── Customer orders ─────────────────────────────────────────────────────────
  router.get(`${B}/orders`, G(async (req, res) => {
    const X = await load(); if (!X) return empty(req, res);
    const t = X.t; const view = ['forecast', 'order', 'item'].includes(req.query.view) ? req.query.view : 'forecast';
    const within = req.query.all === '1' ? 3650 : 60; const end = PL.addDays(t, within);
    const os = X.orders.filter((o) => o.date >= PL.addDays(t, -7) && o.date <= end);
    const q = String(req.query.q || '').trim().toLowerCase();
    const list = q ? os.filter((o) => `${o.no} ${o.customer} ${o.outbound?.po_no || ''} ${o.lines.map((l) => l.sku).join(' ')}`.toLowerCase().includes(q)) : os;
    const ok = os.filter((o) => o.status === 'ok').length; const late = os.filter((o) => o.status === 'late').length; const none = os.filter((o) => o.status === 'none').length;
    const pct = os.length ? Math.round((ok / os.length) * 100) : 100;
    const plans = Object.fromEntries(X.plans.map((p) => [p.sku, p]));
    const bar = (o) => { const lq = o.lines.reduce((a, l) => a + lateQ(l), 0); const p = (v) => (o.qty ? Math.round((v / o.qty) * 100) : 0); const a = p(o.inStock); const b = p(o.ready - o.inStock);
      return html`${bar3(o.qty, o.inStock, o.ready - o.inStock, lq)}<span class="sub">${b ? `${a}% in the warehouse · ${b}% arriving in time` : `${a}% in the warehouse today`}</span>`; };
    const fc = (o) => (o.status === 'ok' ? (o.risk ? html`<span class="pl-chip amb">⚠ At risk · ${o.overdue ? 'PO past its date' : `${dd(o.spare)} spare`}</span>` : o.dep ? html`<span class="pl-chip blu">✓ On time · depends on ${o.pos.length} PO${o.pos.length === 1 ? '' : 's'}</span>` : html`<span class="pl-chip grn">✓ Ships complete · from stock</span>`) : o.status === 'late' ? html`<span class="pl-chip amb">⏱ Complete ${sh(o.complete)} · ${PN.days(o.date, o.complete)} day${PN.days(o.date, o.complete) === 1 ? '' : 's'} late</span>` : html`<span class="pl-chip red">✕ Can’t ship complete</span>`);
    const why = (o) => { const bad = o.lines.filter((l) => l.status !== 'ok' || l.dep); const rest = o.lines.length - bad.length;
      if (!bad.length) return html`<div class="sub">${o.lines.length > 1 ? `all ${o.lines.length} items from stock` : 'from stock'}</div>`;
      return html`<div class="pl-why">${bad.map((l) => html`<span class="pl-wl"><a href="${`${B}/item/${enc(l.sku)}`}">${l.sku}</a> ${srcOf(l, t)}</span>`)}${rest ? html`<span class="sub">${rest} other item${rest === 1 ? '' : 's'} from stock</span>` : ''}</div>`; };
    const opts = (o) => (o.status === 'ok' ? (o.risk ? html`<span class="pl-act">Watch ${o.lines.filter((l) => l.risk).map((l) => `PO ${(l.overdue ? l.fromPos.find((f) => !f.late && f.e.late) : l.fromPos.find((f) => !f.late && f.spare === l.spare))?.doc}`).filter((x, i, a) => a.indexOf(x) === i).join(', ')}</span>` : '') : o.status === 'late' ? html`<span class="pl-act">Move pick-up to ${sh(PL.addDays(o.complete, 1))}</span>${o.ready ? html`<span class="pl-act">Ship partial now</span>` : ''}` : html`<span class="pl-act">Ship without ${o.lines.filter((l) => l.status === 'none').map((l) => l.sku).join(', ')}</span>`);
    const who = (o) => html`<a href="${`${B}/so/${enc(o.no)}`}"><b>${o.customer}</b></a><div class="sub">${o.outbound?.po_no ? `PO ${o.outbound.po_no} · ` : ''}${o.no}</div>`;
    let body;
    if (view === 'forecast') {
      let last = null; const rows = [];
      for (const o of list) {
        if (o.date !== last) { last = o.date; rows.push(html`<tr class="pl-g"><td colspan="5"><b>${wd(o.date)}</b> <span class="sub">· ${inDays(t, o.date)}${o.date < t ? ' — still open in Business Central' : ''}</span></td></tr>`); }
        rows.push(html`<tr class="${`pl-o ${o.status}`}"><td>${who(o)}</td><td class="r">${o.lines.length} item${o.lines.length === 1 ? '' : 's'}<div class="sub">${fN(o.qty)} pcs</div></td><td>${bar(o)}</td><td>${fc(o)}${why(o)}</td><td class="r">${opts(o)}</td></tr>`);
      }
      body = html`<div class="card pl-flush"><table class="pl-tbl"><tr><th>Customer · order</th><th class="r">Order</th><th>On the ship date</th><th>Forecast</th><th class="r">Options</th></tr>${rows}</table></div>`;
    } else if (view === 'order') {
      const ph = await photos(X.ctx, [...new Set(list.flatMap((o) => o.lines.map((l) => l.sku)))]);
      const nextIn = (sku) => (plans[sku]?.ev || []).find((e) => e.supply && !e.placeholder && !e.forecast && (e.date >= t || e.late));
      body = list.map((o) => html`<section class="card pl-ord"><div class="pl-oh">${who(o)}${fc(o)}<span class="sub">${o.lines.length} item${o.lines.length === 1 ? '' : 's'} · ${fN(o.qty)} pcs</span><span class="pl-due"><b>Ships ${sh(o.date)}</b>${inDays(t, o.date)}</span></div>
        <table class="pl-tbl pl-fix"><colgroup><col><col style="width:96px"><col style="width:96px"><col style="width:150px"><col style="width:34%"><col style="width:190px"></colgroup><tr><th>Item</th><th class="r">Ordered</th><th class="r">In stock</th><th class="r">Incoming</th><th>Coverage</th><th></th></tr>
        ${o.lines.map((l) => { const p = plans[l.sku]; const upc = p ? PN.upcOf(X.ctx, p) : 0; const nx = nextIn(l.sku);
          return html`<tr><td><a class="pl-it" href="${`${B}/item/${enc(l.sku)}`}">${pic(ph, l.sku)}<span><b>${l.sku}</b><small>${l.name}</small></span></a></td><td class="r"><b>${fN(l.qty)}</b>${upc ? html`<div class="sub">${ctnTxt(upc, l.qty)}</div>` : ''}</td><td class="r">${fsCell(l, l.stock ? l.stock.avail : l.fromStock)}</td>
          <td class="r">${nx ? html`${fN(nx.supply)}<div class="sub">${poLink(nx, t)} · ${nx.late ? html`<b class="neg">past due</b>` : sh(nx.date)}</div>` : '—'}</td>
          <td>${lineBar(l)}${l.status === 'ok' && !l.dep ? html`<span class="sub">From stock</span>` : srcOf(l, t)}</td><td class="r pl-acol">${l.status === 'ok' && !l.dep ? '' : lineChip(l)}${lineAct(l, p)}</td></tr>`; })}</table></section>`);
    } else {
      // by item: demand in the window vs stock and incoming
      const rows = X.plans.map((p) => { const ev = p.ev.filter((e) => !e.placeholder && e.date <= end); const dem = ev.filter((e) => !e.forecast).reduce((a, e) => a + e.demand, 0); const fcd = ev.filter((e) => e.forecast).reduce((a, e) => a + e.demand, 0); const inc = ev.reduce((a, e) => a + e.supply, 0); return { p, dem, fcd, inc, net: p.avail + inc - dem }; })
        .filter((r) => r.dem || r.inc || r.p.avail).filter((r) => !q || `${r.p.sku} ${r.p.name}`.toLowerCase().includes(q)).sort((a, b) => a.net - b.net);
      const ph = await photos(X.ctx, rows.slice(0, 120).map((r) => r.p.sku));
      const lineOf = new Map(); for (const o of X.orders) for (const l of o.lines) lineOf.set(`${o.no}|${l.sku}`, l);
      const more = (n) => (n > 8 ? html`<span class="sub">+${n - 8} more — open the item for all</span>` : '');
      const demCard = (r) => { const es = r.p.ev.filter((e) => !e.placeholder && !e.forecast && e.demand && e.date <= end); if (!es.length) return fN(r.dem);
        return html`<span class="or-pc" tabindex="0" data-popcard>${fN(r.dem)}<span class="or-pc-card" data-wide><b>${r.p.sku} · ${es.length} customer order${es.length === 1 ? '' : 's'} · ${fN(r.dem)} pcs</b>
          ${es.slice(0, 8).map((e) => { const sale = /sales/i.test(e.type); const cpo = sale ? X.ctx.soMap.get(String(e.doc).toUpperCase())?.po_no : null; const l = lineOf.get(`${e.doc}|${r.p.sku}`);
            const chip = !l ? '' : l.status === 'ok' ? html`<span class="pl-chip grn">OK</span>` : l.status === 'late' ? html`<span class="pl-chip amb">${sh(l.when)}</span>` : html`<span class="pl-chip red">Short ${fN(l.short)}</span>`;
            return html`<a class="pl-cr" href="${sale ? `${B}/so/${enc(e.doc)}` : `${B}/item/${enc(r.p.sku)}`}"><span><b>${cpo ? `PO ${cpo}` : e.doc}</b><small>${cpo ? `${e.party} · ${e.doc}` : `${e.party} · not in Outbound yet`}</small></span><span class="sub">${sh(e.date)}</span><span class="r">−${fN(e.demand)}</span><span class="r">${chip}</span></a>`; })}
          ${more(es.length)}<span class="sub">Click a row to open the order</span></span></span>`; };
      const incCard = (r) => { const es = r.p.ev.filter((e) => !e.placeholder && e.supply && e.date <= end); if (!es.length) return fN(r.inc);
        return html`<span class="or-pc" tabindex="0" data-popcard>${fN(r.inc)}<span class="or-pc-card" data-wide><b>${r.p.sku} · ${es.length} supplier PO${es.length === 1 ? '' : 's'} · ${fN(r.inc)} pcs</b>
          ${es.slice(0, 8).map((e) => { const buy = /purchase/i.test(e.type) && !e.forecast;
            return html`<a class="pl-cr" href="${buy ? `${B}/po/${enc(e.doc)}` : `${B}/item/${enc(r.p.sku)}`}"><span><b>${buy ? `PO ${e.doc}` : e.type || e.doc}</b><small>${e.party || '—'}</small></span><span class="sub">${sh(e.date)}${e.bc && e.bc !== e.date ? html`<small>BC ${sh(e.bc)}</small>` : ''}</span><span class="r pos">+${fN(e.supply)}</span><span class="r">${e.journey ? html`<span class="pl-chip blu">${PN.stageLabel(e.journey.stage)}</span>` : html`<span class="sub">not in portal</span>`}</span></a>`; })}
          ${more(es.length)}<span class="sub">Date = realistic warehouse date · click to open the PO journey</span></span></span>`; };
      body = html`<div class="card pl-flush"><table class="pl-tbl"><tr><th>Item</th><th class="r">On hand</th><th class="r">Customer orders</th><th class="r">Incoming POs</th><th class="r">After orders</th><th class="r">Forecast</th><th>First short</th></tr>
        ${rows.slice(0, 300).map((r) => html`<tr><td><a class="pl-it" href="${`${B}/item/${enc(r.p.sku)}`}">${pic(ph, r.p.sku)}<span><b>${r.p.sku}</b><small>${r.p.name}</small></span></a></td><td class="r">${fN(r.p.avail)}</td><td class="r">${demCard(r)}</td><td class="r">${incCard(r)}</td><td class="${`r ${r.net < 0 ? 'neg' : ''}`}"><b>${fN(r.net)}</b></td><td class="r sub">${fN(r.fcd)}</td><td>${r.p.firstFirm ? html`<span class="pl-chip red">${sh(r.p.firstFirm.date)}</span>` : r.p.restock ? html`<span class="pl-chip amb">restock by ${sh(r.p.restock.by)}</span>` : html`<span class="sub">—</span>`}</td></tr>`)}</table></div>`;
    }
    pg(req, res, 'Customer orders', html`${head(X, 'Customer orders', 'Will every customer order ship complete on its date? Firm orders only — forecasts don’t count here.')}
      <div class="pl-kpis"><div class="pl-k"><b>${os.length}</b><span>customer orders</span><em>${within > 60 ? 'all open' : 'shipping in the next 60 days'}</em></div><div class="pl-k ok"><b>${ok} · ${pct}%</b><span>ship complete on time</span><em>${os.filter((o) => o.status === 'ok' && !o.dep).length} from stock · ${os.filter((o) => o.status === 'ok' && o.dep).length} on incoming POs${os.some((o) => o.risk) ? ` · ${os.filter((o) => o.risk).length} at risk` : ''}</em></div><div class="pl-k warn"><b>${late}</b><span>complete, but late</span><em>waiting for a supplier PO</em></div><div class="pl-k bad"><b>${none}</b><span>can’t ship complete</span><em>short with no PO open</em></div></div>
      <form class="pl-bar2" method="get"><nav class="pl-seg">${[['forecast', 'Fulfillment forecast'], ['order', 'By order'], ['item', 'By item']].map(([k, l]) => html`<a href="${`${B}/orders?view=${k}${within > 60 ? '&all=1' : ''}${q ? `&q=${enc(q)}` : ''}`}" class="${view === k ? 'on' : ''}">${l}</a>`)}</nav>
        <nav class="pl-seg">${[['', 'Next 60 days'], ['1', 'All open']].map(([k, l]) => html`<a href="${`${B}/orders?view=${view}${k ? '&all=1' : ''}${q ? `&q=${enc(q)}` : ''}`}" class="${(within > 60 ? '1' : '') === k ? 'on' : ''}">${l}</a>`)}</nav>
        <input type="hidden" name="view" value="${view}">${within > 60 ? html`<input type="hidden" name="all" value="1">` : ''}<input type="search" name="q" value="${req.query.q || ''}" placeholder="Search customer, SO, PO, SKU…" aria-label="Search"></form>
      <p class="pl-leg">Coverage: <i class="g"></i>in the warehouse today <i class="b"></i>on a supplier PO arriving before the ship date <i class="a"></i>on a PO arriving after it <i class="r"></i>short · stock goes to the earliest ship date first · hover a PO for its journey</p>
      ${list.length ? body : html`<p class="muted">No customer orders${q ? ' match' : ''}.</p>`}`, 'plan-orders');
  }));

  // ── One item ────────────────────────────────────────────────────────────────
  router.get(`${B}/item/:sku`, G(async (req, res) => {
    const X = await load(); if (!X) return empty(req, res);
    const p = X.plans.find((x) => x.sku === req.params.sku) || X.plans.find((x) => PN.nsku(x.sku) === PN.nsku(req.params.sku));
    if (!p) throw new HttpError(404, 'Item not in the last report');
    const t = X.t; const ph = await photos(X.ctx, [p.sku]); const ev = p.ev.filter((e) => !e.placeholder);
    // chart: projected balance (with forecasts) and firm only, today → the last document (max 12 months)
    const end = [t, ...ev.map((e) => e.date)].sort().pop(); const x1 = end > PL.addDays(t, 365) ? PL.addDays(t, 365) : PL.addDays(end, 10);
    const pts = (k) => { const o = [[t, p.avail]]; let v = p.avail; for (const e of ev) { if (e.date > x1) break; o.push([e.date < t ? t : e.date, v]); v = e[k]; o.push([e.date < t ? t : e.date, v]); } o.push([x1, v]); return o; };
    const A = pts('all'); const F = pts('firm'); const vals = [...A, ...F].map((x) => x[1]);
    const lo = Math.min(0, ...vals); const hi = Math.max(10, ...vals); const pad = (hi - lo) * 0.1;
    const W = 1100; const H = 270; const L = 64; const R = 14; const T = 18; const Bm = 34; const span = Math.max(1, PN.days(t, x1));
    const X_ = (d) => L + (Math.max(0, PN.days(t, d)) / span) * (W - L - R); const Y_ = (v) => T + ((hi + pad - v) / (hi - lo + 2 * pad)) * (H - T - Bm);
    const path = (ps) => `M${ps.map(([d, v]) => `${X_(d).toFixed(1)},${Y_(v).toFixed(1)}`).join(' L')}`;
    const step = Math.pow(10, Math.floor(Math.log10(Math.max(1, (hi - lo) / 4)))); const tick = [1, 2, 5, 10].map((m) => m * step).find((s) => (hi - lo) / s <= 6) || step * 10;
    const ys = []; for (let v = Math.ceil((lo - pad) / tick) * tick; v <= hi + pad; v += tick) ys.push(v);
    const months = []; { const d = new Date(`${t}T12:00:00Z`); d.setUTCDate(1); for (let i = 0; i < 14; i++) { d.setUTCMonth(d.getUTCMonth() + 1); const iso = d.toISOString().slice(0, 10); if (iso > x1) break; months.push(iso); } }
    const svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Projected balance of ${p.sku}" class="pl-chart">
      ${ys.map((v) => `<line x1="${L}" x2="${W - R}" y1="${Y_(v).toFixed(1)}" y2="${Y_(v).toFixed(1)}" stroke="${v === 0 ? '#c0453c' : '#eeece8'}" stroke-width="${v === 0 ? 1.4 : 1}"/><text x="${L - 8}" y="${(Y_(v) + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#8a8f96">${fN(v)}</text>`).join('')}
      ${months.map((d) => `<line x1="${X_(d).toFixed(1)}" x2="${X_(d).toFixed(1)}" y1="${T}" y2="${H - Bm}" stroke="#f4f2ef"/><text x="${X_(d).toFixed(1)}" y="${H - Bm + 16}" font-size="11" fill="#8a8f96" text-anchor="middle">${new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })}</text>`).join('')}
      <text x="${L}" y="${H - Bm + 16}" font-size="11" fill="#555">Today</text>
      <path d="${path(F)}" fill="none" stroke="#9db4d6" stroke-width="2" stroke-dasharray="5 4"/><path d="${path(A)}" fill="none" stroke="#2b5fa8" stroke-width="2.4"/>
      ${ev.filter((e) => e.date <= x1).map((e) => { const cx = X_(e.date).toFixed(1); const cy = Y_(e.all).toFixed(1); const sale = !e.supply && !e.forecast && /sales/i.test(e.type); const buy = e.supply && /purchase/i.test(e.type) && !e.forecast;
        const cpo = sale ? X.ctx.soMap.get(String(e.doc).toUpperCase())?.po_no : null; const href = sale ? `${B}/so/${enc(e.doc)}` : buy ? `${B}/po/${enc(e.doc)}` : '';
        const card = html`<div class="or-pc-card">${sale ? html`<b>${cpo ? `Customer PO ${cpo}` : 'Customer PO not in Outbound yet'}</b><span>${e.party}</span><span class="sub">Sales order ${e.doc}</span>` : buy ? html`<b>Supplier PO ${realPo(e) ? html`<a href="${realPo(e)}">${e.doc}</a>` : e.doc}</b><span>${e.party}</span>` : html`<b>${e.forecast ? 'Forecast' : e.type || 'Document'}</b><span>${e.party}</span>${e.doc ? html`<span class="sub">${e.doc}</span>` : ''}`}
          <span>${sh(e.date)}${e.date !== e.bc ? html` <span class="sub">(BC ${sh(e.bc)})</span>` : ''} · <b class="${e.supply ? 'pos' : 'neg'}">${e.supply ? `+${fN(e.supply)}` : `−${fN(e.demand)}`} pcs</b></span><span class="sub">Balance after: ${fN(e.all)}${e.all !== e.firm ? ` · orders only ${fN(e.firm)}` : ''}</span>${href ? html`<span class="sub">${buy && realPo(e) ? 'PO number opens the PO · click the dot for its journey' : 'Click to open'}</span>` : ''}</div>`;
        const dot = `<circle cx="${cx}" cy="${cy}" r="10" fill="transparent"/><circle class="d" cx="${cx}" cy="${cy}" r="4.2" fill="${e.supply ? '#2e8b57' : e.forecast ? '#c9a46a' : '#d0583f'}" stroke="#fff" stroke-width="1.4"/><foreignObject width="1" height="1" x="${cx}" y="${cy}">${card}</foreignObject>`;
        return href ? `<a class="pl-dot" href="${href}" data-popcard tabindex="0">${dot}</a>` : `<g class="pl-dot" data-popcard tabindex="0">${dot}</g>`; }).join('')}</svg>`;
    const firmOrd = ev.filter((e) => e.demand && !e.forecast).reduce((a, e) => a + e.demand, 0); const inc = ev.filter((e) => e.supply).reduce((a, e) => a + e.supply, 0);
    pg(req, res, p.sku, html`${head(X, '')}<p class="crumbs"><a href="${B}">Planning</a> · <a href="${`${B}/cockpit`}">Shortages &amp; restock</a></p>
      <div class="pl-ih">${pic(ph, p.sku, 'big')}<div><h1>${p.sku}</h1><p class="muted">${p.name}</p></div></div>
      <div class="pl-kpis"><div class="pl-k"><b>${fN(p.avail)}</b><span>on hand</span></div><div class="pl-k"><b>${fN(firmOrd)}</b><span>customer orders</span></div><div class="pl-k"><b>${fN(inc)}</b><span>incoming on POs</span></div>
        <div class="${`pl-k ${p.firstFirm ? 'bad' : p.restock ? 'warn' : 'ok'}`}" id="restock">${p.firstFirm ? html`<b>${sh(p.firstFirm.date)}</b><span>short on a customer order</span><em>${fN(p.firstFirm.firm)} pcs · ${p.firstFirm.party}</em>` : p.restock ? html`<b>${fN(p.restock.qty)} pcs</b><span>restock — order by ${sh(p.restock.by)}</span><em>${p.restock.late ? 'the order-by date has passed' : `needed from ${sh(p.restock.need)}`}${p.restock.supplier ? ` · ${p.restock.supplier}` : ''}</em>` : html`<b>✓</b><span>covered</span><em>next ${PN.HORIZON} days</em>`}</div></div>
      <section class="card"><h2>Projected balance</h2>${raw(svg)}<p class="pl-leg"><i class="line"></i>with forecasts <i class="dash"></i>customer orders only · <i class="dot r"></i>customer order <i class="dot y"></i>forecast <i class="dot g"></i>supplier PO</p></section>
      <section class="card"><h2>Every document</h2><table class="pl-tbl"><tr><th>Date</th><th>Document</th><th>Customer / supplier</th><th class="r">Out</th><th class="r">In</th><th class="r">Balance</th><th class="r">Orders only</th></tr>
        <tr class="pl-g"><td colspan="7">On hand <b>${fN(p.avail)}</b></td></tr>
        ${p.ev.map((e) => html`<tr class="${e.placeholder ? 'pl-ph' : ''}"><td>${sh(e.date)}${e.date !== e.bc ? html`<div class="sub">BC ${sh(e.bc)}</div>` : ''}</td><td>${e.supply && /purchase/i.test(e.type) && !e.forecast ? poLink(e, t) : /sales/i.test(e.type) && !e.forecast ? html`<a href="${`${B}/so/${enc(e.doc)}`}">${e.doc}</a>` : e.doc}<div class="sub">${e.forecast ? 'forecast' : e.type}${e.placeholder ? ' · ignored' : ''}</div></td><td>${e.party}</td><td class="r">${e.demand ? fN(e.demand) : ''}</td><td class="r pos">${e.supply ? `+${fN(e.supply)}` : ''}</td><td class="${`r ${e.all < 0 ? 'neg' : ''}`}">${e.placeholder ? '' : fN(e.all)}</td><td class="${`r sub ${e.firm < 0 ? 'neg' : ''}`}">${e.placeholder ? '' : fN(e.firm)}</td></tr>`)}</table></section>`);
  }));

  // ── Supplier PO journey ─────────────────────────────────────────────────────
  router.get(`${B}/po/:po`, G(async (req, res) => {
    const X = await load(); const ctx = X ? X.ctx : await PN.portal(db); const t = PN.today();
    const po = String(req.params.po); const k = PL.normPo(po);
    const lines = ctx.byPo.get(k) || [];
    const evs = X ? X.plans.flatMap((p) => p.ev.filter((e) => e.supply && PL.normPo(e.doc) === k).map((e) => ({ ...e, p }))) : [];
    if (!lines.length && !evs.length) throw new HttpError(404, 'PO not found in the portal or the last report');
    const sup = lines[0] ? ctx.S[lines[0].supplier_id] : evs[0]?.party;
    const js = lines.map((l) => ({ l, j: PN.journeyOf(ctx, l) }));
    const IN = require('../inspections'); const ins = lines[0] ? ctx.insps.filter((i) => i.status !== 'cancelled' && IN.covers(i, lines[0].supplier_id, po)) : [];
    const sc = ctx.scs.filter((s) => (s.pos || []).some((x) => PL.normPo(x) === k)).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
    const first = js[0]?.j;
    const steps = [
      ['PO placed', lines[0]?.created_at ? sh(lines[0].created_at) : (evs[0] ? 'in Business Central' : ''), !!lines.length],
      ['Ready', first?.ready ? `${sh(first.ready)}${first.chk ? ` · ${first.chk.status}` : ''}` : '', !!first?.ready && first.ready <= t],
      ['Inspection', ins[0] ? `${ins[0].status}${ins[0].inspection_date ? ` · ${sh(ins[0].inspection_date)}` : ''}` : '', ins.some((i) => i.status === 'passed')],
      ['Shipped', sc ? `${sc.status}${sc.container_no ? ` · ${sc.container_no}` : ''}` : first?.etd ? sh(first.etd) : '', !!(first?.etd && first.etd <= t) || lines.some((l) => l.shipped)],
      ['At the port', first?.eta ? sh(first.eta) : '', !!(first?.c?.fwd?.ata)],
      ['In the warehouse', first?.wh ? `${first.basis === 'received' ? '' : '≈ '}${sh(first.wh)}` : '', first?.basis === 'received'],
    ];
    const cs = costs(req) ? PN.poCosts(ctx, po) : null;
    const peg = X ? PN.pegOf(X.orders, po) : { rows: [] };
    const pegHtml = peg.rows.length ? (() => {
      const real = first?.wh || evs.map((e) => e.date).sort()[0]; const behind = real && peg.plan ? PN.days(peg.plan.wh, real) : 0; const st = first?.stage || 'production';
      const overdue = real && real < t && first?.basis !== 'received';
      const poQty = lines.reduce((a, l) => a + Number(l.qty || 0), 0) || evs.reduce((a, e) => a + e.supply, 0);
      const acts = [];
      if (!lines.length) acts.push(['', 'Not in the portal', `This PO is only in Business Central${overdue ? `, and its date (${sh(real)}) has passed` : ''}. Add it in Orders to track production, inspection and shipping.`]);
      if (lines.length && ['production', 'ready'].includes(st) && !ins.some((i) => ['passed', 'scheduled', 'booked', 'confirmed'].includes(i.status))) acts.push(['amb', 'Inspection', `Book the inspection by ${sh(peg.plan.ready)}${peg.plan.ready < t ? ' — that date has passed' : ''}.`]);
      if (lines.length && ['production', 'ready', 'shipped'].includes(st) && !first?.c) acts.push(['amb', 'Shipping', `Book the shipping order (S/O) so it leaves China by ${sh(peg.plan.etd)}${behind > 0 ? ` — it's ${dd(behind)} behind now; every day it waits pushes ${peg.rows[0].o.customer} back` : ''}.`]);
      if (lines[0] && !first?.c) {
        const cbm = (ls) => ls.reduce((a, l) => a + Number(l.cbm || 0), 0); const mineCbm = cbm(lines);
        const others = new Map(); for (const l of ctx.lines) if (l.supplier_id === lines[0].supplier_id && PL.normPo(l.po) !== k && !l.container_id && !l.shipped && !l.received_at) { const a = others.get(PL.normPo(l.po)) || []; a.push(l); others.set(PL.normPo(l.po), a); }
        for (const ls of others.values()) { const r = PN.journeyOf(ctx, ls[0]).ready; const near = r && first?.ready ? Math.abs(PN.days(first.ready, r)) <= 10 : false; const c2 = cbm(ls);
          if (near && mineCbm && c2) { const tot = mineCbm + c2; acts.push(['blu', 'Consolidate', `PO ${ls[0].po} (same supplier) is ready ${sh(r)} with ${fN(c2)} CBM. Together ${fN(tot)} CBM ≈ ${tot <= 25 ? 'one 20GP' : tot <= 58 ? 'one 40HQ' : `${Math.ceil(tot / 58)} × 40HQ`}.`]); } }
        const urgent = peg.rows.filter((r) => r.f.late || r.f.spare <= 3); const uq = urgent.reduce((a, r) => a + r.f.qty, 0);
        if (urgent.length && uq < poQty * 0.5) { const uc = urgent.reduce((a, r) => { const ln = lines.find((x) => PN.nsku(x.sku) === PN.nsku(r.l.sku)); return a + (ln && Number(ln.qty) ? (Number(ln.cbm || 0) * r.f.qty) / Number(ln.qty) : 0); }, 0);
          acts.push(['blu', 'Split', `Only ${[...new Set(urgent.map((r) => r.o.customer))].join(', ')} need${urgent.length === 1 ? 's' : ''} it early: ${urgent.map((r) => `${fN(r.f.qty)} pcs ${r.l.sku}`).join(', ')}${uc ? `, ≈ ${uc.toFixed(1)} CBM` : ''}. Option: LCL or air for that part, the rest on the container.`]); }
      }
      for (const r of peg.rows.filter((x) => x.f.late)) acts.push(['grn', 'Deliver', `${r.o.customer} ${r.o.no}: move pick-up to ${sh(PL.addDays(r.f.date, 1))}, or ship without ${r.l.sku}.`]);
      const stp = [['Inspection by', peg.plan.ready, 'ready + inspected'], ['Leave China (ETD) by', peg.plan.etd, `${PN.TO_ETD} days after ready`], ['Arrive port (ETA) by', peg.plan.eta, `${PN.TRANSIT} days transit`], ['In the warehouse by', peg.plan.wh, `needed for ${sh(peg.need)}`]];
      return html`<section class="card"><h2>Customer orders waiting for this PO</h2><p class="sub">Customer orders depend on ${fN(peg.qty)} pcs of this PO. The first ships ${sh(peg.need)}.</p>
        <table class="pl-tbl"><tr><th>Customer order</th><th>Ships</th><th>Item · pcs from this PO</th><th>Status</th></tr>
        ${peg.rows.map((r) => html`<tr><td><a href="${`${B}/so/${enc(r.o.no)}`}"><b>${r.o.outbound?.po_no ? `PO ${r.o.outbound.po_no}` : r.o.no}</b></a><div class="sub">${r.o.customer} · ${r.o.outbound?.po_no ? r.o.no : 'not in Outbound yet'}</div></td><td>${sh(r.o.date)}</td><td>${r.l.sku} · ${fN(r.f.qty)}</td><td>${r.f.late ? html`<span class="pl-chip red">${dd(-r.f.spare)} late</span>` : r.f.spare <= 3 ? html`<span class="pl-chip amb">${dd(r.f.spare)} spare</span>` : html`<span class="pl-chip grn">${dd(r.f.spare)} spare</span>`}</td></tr>`)}</table>
        <h3 class="pl-h3">Plan back from the first order</h3><div class="pl-back">${stp.map(([l, d, n]) => html`<div><span class="sub">${l}</span><b class="${d < t ? 'neg' : ''}">${sh(d)}</b><span class="sub">${n}</span></div>`)}
          <div class="${behind > 0 || overdue ? 'bad' : 'good'}"><span class="sub">${lines.length ? 'Realistic now' : 'Business Central date'}</span><b>${real ? sh(real) : '—'}</b><span class="sub">${!real ? 'no date yet' : overdue ? 'passed, not received' : behind > 0 ? `${dd(behind)} behind` : behind < 0 ? `${dd(-behind)} ahead` : 'on plan'}</span></div></div>
        ${acts.length ? html`<div class="pl-acts">${acts.map(([c, k2, txt]) => html`<div><span class="${`pl-chip ${c}`}">${k2}</span><span>${txt}</span></div>`)}</div>` : ''}
        <p class="sub">Suggestions only. Lead times: ${PN.TO_ETD} days ready → ETD, ${PN.TRANSIT} days at sea, ${PN.TO_WH} days port → warehouse, 2 days buffer before the ship date.</p></section>`; })() : '';
    pg(req, res, `PO ${po}`, html`${head(X, '')}<p class="crumbs"><a href="${B}">Planning</a> · PO journey</p>
      <div class="pl-ph1"><h1>PO ${po}</h1><span class="muted">${sup || ''}</span>${lines[0] && may('/admin/orders/view') ? html` <a class="btn ghost small" href="${`/admin/orders/view?supplier=${lines[0].supplier_id}&po=${enc(lines[0].po)}`}">Open the PO page</a>` : ''}</div>
      <section class="card"><h2>Journey</h2><ol class="pl-steps">${steps.map(([l, d, done]) => html`<li class="${done ? 'done' : d ? 'now' : ''}"><i></i><b>${l}</b><span>${d || '—'}</span></li>`)}</ol>
        ${first?.c ? html`<p class="sub">Container ${may(`/admin/orders/shipments/${first.c.id}`) ? html`<a href="${`/admin/orders/shipments/${first.c.id}`}">${first.c.name || first.c.container_no}</a>` : first.c.name || first.c.container_no}${first.c.container_no && first.c.name ? ` · ${first.c.container_no}` : ''} · ${first.basis || ''}</p>` : ''}</section>
      <section class="card"><h2>Items</h2><table class="pl-tbl"><tr><th>Item</th><th class="r">Qty</th><th>Stage</th><th>In the warehouse</th><th>Business Central date</th>${cs ? html`<th class="r">Value</th>` : ''}</tr>
        ${(js.length ? js : evs.map((e) => ({ e }))).map(({ l, j, e }) => { const ev = e || evs.find((x) => PN.nsku(x.p.sku) === PN.nsku(l.sku)); return html`<tr><td>${l ? html`<a href="${`${B}/item/${enc(ev?.p.sku || l.sku)}`}"><b>${l.sku}</b></a><div class="sub">${l.product || ''}</div>` : html`<a href="${`${B}/item/${enc(e.p.sku)}`}"><b>${e.p.sku}</b></a>`}</td><td class="r">${fN(l ? l.qty : e.supply)}</td><td>${j ? PN.stageLabel(j.stage) : html`<span class="sub">not in the portal</span>`}</td><td>${j?.wh ? `${j.basis === 'received' ? '' : '≈ '}${sh(j.wh)}` : '—'}${j?.got != null ? html`<div class="sub">${fN(j.got)} ctns counted</div>` : ''}</td><td>${ev ? sh(ev.bc) : '—'}</td>${cs ? html`<td class="r">${l && l.unit_price ? usd(l.qty * l.unit_price) : '—'}</td>` : ''}</tr>`; })}</table></section>
      ${cs ? html`<section class="card"><h2>Costs</h2><dl class="pl-money"><div><dt>Goods (PO value)</dt><dd>${usd(cs.goods)}</dd></div><div><dt>Freight — share of forwarder invoices</dt><dd>${cs.fdocs.length ? usd(cs.freight) : html`<span class="sub">no invoice yet</span>`}</dd></div><div><dt>Duty &amp; customs fees</dt><dd>${cs.duty ? usd(cs.duty) : html`<span class="sub">no entry yet</span>`}</dd></div>${cs.extra.map((x) => html`<div><dt>${catName(x.category)}${x.vendor ? ` · ${x.vendor}` : ''}${x.note ? html` <span class="sub">${x.note}</span>` : ''}</dt><dd>${usd(x.amount)} ${ST.can(role(req), 'delete') ? html`<form method="post" action="${`${B}/expense/${x.id}/delete`}" class="inline" data-confirm="Delete this expense?"><button class="link small">×</button></form>` : ''}</dd></div>`)}<div class="tot"><dt>Total recorded</dt><dd>${usd(cs.total)}</dd></div></dl>
        ${cs.paid.length ? html`<h3 class="pl-h3">Supplier payments</h3><table class="pl-tbl"><tr><th>#</th><th>Terms</th><th class="r">Amount</th><th>Status</th></tr>${cs.paid.map((p) => html`<tr><td>${p.no}${p.of_n ? `/${p.of_n}` : ''}</td><td>${p.label || `${p.pct}% ${p.trigger}`}</td><td class="r">${p.amount ? usd(p.amount) : `${p.pct}%`}</td><td>${p.status === 'paid' ? html`<span class="pl-chip grn">Paid ${sh(p.paid_at)}</span>` : html`<span class="pl-chip">${p.status}</span>`}</td></tr>`)}</table>` : ''}
        ${expenseForm('po', po)}</section>` : ''}
      ${pegHtml}`);
  }));

  // ── Customer order journey ──────────────────────────────────────────────────
  router.get(`${B}/so/:no`, G(async (req, res) => {
    const X = await load(); if (!X) return empty(req, res);
    const no = String(req.params.no); const o = X.orders.find((x) => x.no === no);
    if (!o) throw new HttpError(404, 'Customer order not in the last report');
    const t = X.t; const ob = o.outbound; const ph = await photos(X.ctx, o.lines.map((l) => l.sku));
    const obSt = ob ? ob.status : null;
    const steps = [['Ordered', 'Business Central', true], ['Stock', o.status === 'ok' ? 'all on hand' : o.status === 'late' ? `complete ${sh(o.complete)}` : 'short', o.status === 'ok'],
      ['Pallets', ob ? (obSt === 'planned' ? 'not started' : `${(ob.pallets || []).length} built`) : 'not in Outbound yet', !!ob && ['ready', 'loading', 'shipped'].includes(obSt)],
      ['Ready', ob?.ready_at ? sh(ob.ready_at) : '', !!ob && ['ready', 'loading', 'shipped'].includes(obSt)], ['Shipped', ob?.shipped_at ? sh(ob.shipped_at) : `ship date ${sh(o.date)}`, obSt === 'shipped']];
    const extra = X.ctx.expenses.filter((x) => x.scope === 'so' && x.ref === no);
    pg(req, res, no, html`${head(X, '')}<p class="crumbs"><a href="${B}">Planning</a> · <a href="${`${B}/orders`}">Customer orders</a></p>
      <div class="pl-ph1"><h1>${o.customer}</h1><span class="muted">${ob?.po_no ? `PO ${ob.po_no} · ` : ''}${no} · ships ${wd(o.date)} (${inDays(t, o.date)})</span>${ob ? html` <a class="btn ghost small" href="${`/admin/outbound/${ob.id}`}">Open in Outbound</a>` : ''}</div>
      <section class="card"><h2>Journey</h2><ol class="pl-steps">${steps.map(([l, d, done]) => html`<li class="${done ? 'done' : d ? 'now' : ''}"><i></i><b>${l}</b><span>${d || '—'}</span></li>`)}</ol></section>
      <section class="card"><h2>Items · where each comes from</h2><table class="pl-tbl"><tr><th>Item</th><th class="r">Ordered</th><th class="r">From stock</th><th>From supplier POs</th><th>Status</th></tr>
        ${o.lines.map((l) => html`<tr><td><a class="pl-it" href="${`${B}/item/${enc(l.sku)}`}">${pic(ph, l.sku)}<span><b>${l.sku}</b>${onHand(l)}<small>${l.name}</small></span></a></td><td class="r"><b>${fN(l.qty)}</b></td><td class="r">${fsCell(l)}</td><td>${l.fromPos.length || l.short ? html`${lineBar(l)}${srcOf({ ...l, fromStock: 0 }, t)}` : html`<span class="sub">—</span>`}</td><td>${lineChip(l)} ${lineAct(l, X.plans.find((x) => x.sku === l.sku))}</td></tr>`)}</table></section>
      ${costs(req) ? html`<section class="card"><h2>Costs on this order</h2>${extra.length ? html`<dl class="pl-money">${extra.map((x) => html`<div><dt>${catName(x.category)}${x.vendor ? ` · ${x.vendor}` : ''}${x.note ? html` <span class="sub">${x.note}</span>` : ''}</dt><dd>${usd(x.amount)} ${ST.can(role(req), 'delete') ? html`<form method="post" action="${`${B}/expense/${x.id}/delete`}" class="inline" data-confirm="Delete this expense?"><button class="link small">×</button></form>` : ''}</dd></div>`)}<div class="tot"><dt>Total</dt><dd>${usd(extra.reduce((a, x) => a + Number(x.amount || 0), 0))}</dd></div></dl>` : html`<p class="muted">No expenses recorded on this order yet (trucking, chargebacks, labels…).</p>`}${expenseForm('so', no)}</section>` : ''}`);
  }));

  function expenseForm(scope, ref) {
    return html`<form method="post" action="${`${B}/expense`}" class="pl-exp" data-busy><input type="hidden" name="scope" value="${scope}"><input type="hidden" name="ref" value="${ref}">
      <b>Add an expense</b>${ddSel('category', 'other', CATS)}<label>Amount (USD)<input name="amount" type="number" step="0.01" min="0" required></label><label>Date<input name="date" type="date"></label><label>Paid to<input name="vendor" maxlength="120" placeholder="company"></label><label>Note<input name="note" maxlength="300" placeholder="invoice #, what it was for"></label><button class="btn small">Add</button></form>`;
  }
  router.post(`${B}/expense`, G(async (req, res) => {
    if (!costs(req)) throw new HttpError(403, 'Only the Admin or Director records costs');
    const { fields: f } = await parseForm(req);
    const scope = ['po', 'so'].includes(f.scope) ? f.scope : null; const ref = String(f.ref || '').trim().slice(0, 60); const amount = Number(f.amount);
    const back = scope === 'po' ? `${B}/po/${enc(ref)}` : `${B}/so/${enc(ref)}`;
    if (!scope || !ref || !(amount > 0)) { flash(res, 'warn', 'Enter the amount'); return res.redirect(back); }
    try { await db.insert('plan_expenses', { scope, ref, category: CATS.some((c) => c[0] === f.category) ? f.category : 'other', amount: Math.round(amount * 100) / 100, currency: 'USD', date: f.date || PN.today(), vendor: String(f.vendor || '').trim().slice(0, 120) || null, note: String(f.note || '').trim().slice(0, 300) || null, created_by: by(req), created_at: new Date().toISOString() }); flash(res, 'ok', `Expense added: ${usd(amount)}`); }
    catch (e) { flash(res, 'warn', /plan_expenses/.test(e.message) ? 'Run supabase/plan.sql in Supabase first' : e.message); }
    res.redirect(back);
  }));
  router.post(`${B}/expense/:id/delete`, G(async (req, res) => {
    if (!ST.can(role(req), 'delete')) throw new HttpError(403, 'Only an Admin deletes');
    const x = await db.get('plan_expenses', req.params.id).catch(() => null); if (!x) throw new HttpError(404, 'Expense not found');
    await db.remove('plan_expenses', { id: x.id }); flash(res, 'ok', 'Expense deleted');
    res.redirect(x.scope === 'po' ? `${B}/po/${enc(x.ref)}` : `${B}/so/${enc(x.ref)}`);
  }));
};
