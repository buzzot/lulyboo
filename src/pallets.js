'use strict';
// Cartons per pallet, and how many pallets a container brings.
//   Each product can have three numbers: calculated (from the master carton size), set by us (typed), actual (from receiving:
//   the largest single-item pallet the warehouse built). Planning uses actual → set → calculated.
//   A PO line without a catalog product is calculated from the carton size on the PO line.
//   A container: Σ ceil(cartons ÷ cartons per pallet). Items without data are estimated from the container's volume per pallet;
//   when no item has data, the container default (40HQ 40, 40GP 30, 20GP 20).

const PALLET = { l: 121.9, w: 101.6, deck: 14.5, maxH: 218 };   // standard 48 × 40 in pallet, max 218 cm loaded (pallet included)
const DEFAULT = { '40HQ': 40, '40GP': 30, '40': 30, '20GP': 20, '20': 20, '45HQ': 45 };
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const nsku = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Calculated cartons per pallet from a carton size (cm) — upright cartons, best of the two ways round on the pallet. */
function calc(l, w, h) {
  l = num(l); w = num(w); h = num(h); if (!l || !w || !h) return null;
  const a = Math.floor(PALLET.l / l) * Math.floor(PALLET.w / w); const b = Math.floor(PALLET.l / w) * Math.floor(PALLET.w / l);
  const perLayer = Math.max(a, b); const layers = Math.floor((PALLET.maxH - PALLET.deck) / h);
  if (!perLayer || !layers) return null;
  return { ctns: perLayer * layers, perLayer, layers, carton: [l, w, h] };
}
const calcOf = (p) => calc(p?.carton_l_cm, p?.carton_w_cm, p?.carton_h_cm);

/** The number used for planning: { n, src: 'actual' | 'set' | 'calc' } or null. */
function used(p, poLine = null) {
  if (num(p?.pallet_ctns_actual)) return { n: Math.round(p.pallet_ctns_actual), src: 'actual' };
  if (num(p?.pallet_ctns_set)) return { n: Math.round(p.pallet_ctns_set), src: 'set' };
  if (num(p?.pallet_ctns_calc)) return { n: Math.round(p.pallet_ctns_calc), src: 'calc' };
  const c = calcOf(p) || calcOf(poLine); return c ? { n: c.ctns, src: 'calc' } : null;
}

/** Products by normalised SKU (supplier_sku). */
const bySku = (products) => { const m = new Map(); for (const p of products || []) { const k = nsku(p.supplier_sku); if (k && !m.has(k)) m.set(k, p); } return m; };

/**
 * Pallets for one container. lines: [{ sku, cartons, cbm, carton_l_cm.. }], box: '40HQ' …
 * → { pallets, known, missing, src: { actual, set, calc }, def: true when the container default was used }
 */
function forLines(lines, products, box, map = null) {
  const m = map || bySku(products); const out = { pallets: 0, known: 0, missing: 0, src: { actual: 0, set: 0, calc: 0 }, def: false, lines: [] };
  const known = []; const miss = [];
  for (const l of lines || []) {
    const ctns = Number(l.cartons) || 0; if (!ctns) continue;
    const pr = m.get(nsku(l.sku)); const u = used(pr, l);
    // one row per item for reports: SKU, name, cartons, cartons per pallet, pallets, based on
    const row = { po: l.po || '', sku: l.sku || '', name: l.product || l.name || pr?.product_name || '', ctns, cbm: Number(l.cbm) || 0, n: u?.n || null, src: u?.src || 'est', pallets: null };
    out.lines.push(row);
    if (u) { row.pallets = Math.ceil(ctns / u.n); known.push(row); out.src[u.src] += 1; } else miss.push(row);
  }
  out.known = known.length; out.missing = miss.length;
  if (!known.length) { if (!miss.length) return out; out.pallets = DEFAULT[String(box || '').toUpperCase().replace(/\s+/g, '')] || 40; out.def = true; for (const r of miss) r.src = 'def'; return out; }
  out.pallets = known.reduce((a, k) => a + k.pallets, 0);
  if (miss.length) {   // estimate the rest from this container's own volume (or cartons) per pallet
    const kc = known.reduce((a, k) => a + k.cbm, 0); const mc = miss.reduce((a, k) => a + k.cbm, 0);
    const per = kc && mc ? kc / out.pallets : null; const perC = known.reduce((a, k) => a + k.ctns, 0) / out.pallets;
    for (const k of miss) k.pallets = Math.ceil(per ? k.cbm / per : k.ctns / perC);
    out.pallets += miss.reduce((a, k) => a + k.pallets, 0);
  }
  return out;
}

/** After a receiving count: the largest single-item pallet per SKU → products.pallet_ctns_actual (max of the last 5 receipts). */
async function recordActual(db, rc, { container = '' } = {}) {
  const products = await db.list('products').catch(() => []); const m = bySku(products); let n = 0;
  for (const l of rc.lines || []) {
    const max = Math.max(0, ...(l.pallets || []).filter((p) => !p.loose).map((p) => Number(p.ctns) || 0)); if (!max) continue;
    const p = m.get(nsku(l.sku)); if (!p) continue;
    const seen = (p.pallet_actual_info?.seen || []).filter((x) => x.rc !== rc.id);
    seen.unshift({ rc: rc.id, cont: container || rc.title || '', at: String(rc.submitted_at || new Date().toISOString()).slice(0, 10), max });
    const keep = seen.slice(0, 5); const best = keep.reduce((a, x) => (x.max > a.max ? x : a), keep[0]);
    try { await db.update('products', { id: p.id }, { pallet_ctns_actual: best.max, pallet_actual_info: { seen: keep, best }, updated_at: new Date().toISOString() }); n += 1; }
    catch (e) { if (!/pallet_/.test(e.message)) throw e; return n; }   // columns not added yet
  }
  return n;
}

/**
 * Pallet forecast PDF (US Letter): summary by week, then each week → container → item (cartons, cartons per pallet, pallets).
 * f = { from, to, weeks: [{ w, xs: [{ day, est, eta, time, cn, box, ctns, pal }] , pal, ctns }], by, plusDays }
 * No supplier names, no prices (the warehouse manager uses it too).
 */
function forecastPdf(f) {
  const PDF = require('./pdf'); const PL = require('./planning'); const d = PDF.doc();
  const X0 = 40; const X1 = 572; const G = '#777777'; const RED = '#c9403b'; const EST = '#b0601a'; const DARK = '#1f2430';
  const n = (v) => (v == null ? '-' : Number(v).toLocaleString('en-US'));
  const dow = (v) => new Date(`${v}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const sh = (v) => PL.short(v); const wd = (v) => `${dow(v)} ${sh(v)}`;
  let pg = 1; let y = 0;
  const foot = () => { d.line(X0, 762, X1, 762, { color: '#e2e2e2' }); d.text(X0, 768, 'Lulyboo · Pallet forecast', { size: 7, color: G });
    d.text(X0 + 110, 768, 'Pallets per item = cartons / cartons per pallet (actual from receiving -> set -> calculated: 48x40 pallet, 218 cm max), rounded up.', { size: 7, color: G });
    d.text(X0 + 110, 777, `~ = no delivery booked yet: arrival guessed as port ETA + ${f.plusDays} days. Items without carton data: ~ by volume of the container.`, { size: 7, color: G });
    d.text(X1 - 40, 768, `Page ${pg}`, { size: 7, color: G, align: 'right', width: 40 }); };
  const head = (big) => { d.text(X0, 40, 'LULYBOO · WAREHOUSE', { size: 8, bold: true, color: RED });
    d.text(X0, 52, 'Pallet forecast - next 30 days', { size: big ? 19 : 13, bold: true });
    if (big) d.text(X0, 76, PDF.fit(`${wd(f.from)} - ${wd(f.to)} · by week (Mon-Sun) · made ${f.made}${f.by ? ` by ${f.by}` : ''}`, 532, 9), { size: 9, color: G });
    const hy = big ? 90 : 72; d.rect(X0, hy, X1 - X0, 2, { fill: RED }); return hy + 14; };
  const need = (h) => { if (y + h > 748) { foot(); d.page(); pg += 1; y = head(false); return true; } return false; };
  y = head(true);
  const all = f.weeks.flatMap((w) => w.xs); const total = all.reduce((a, i) => a + i.pal.pallets, 0);
  const bk = all.filter((i) => !i.est); const es = all.filter((i) => i.est); const top = f.weeks.reduce((a, w) => (w.pal > (a?.pal || 0) ? w : a), null);
  const bw = (X1 - X0 - 18) / 4; const OUTC = '#24508a'; const GRN = '#1d6b38';
  const wo = (w) => w.out || []; const totOut = f.weeks.reduce((a, w) => a + (w.outPal || 0), 0); const net = total - totOut; const sg = (v) => (v > 0 ? `+${v}` : String(v));
  const nTr = f.weeks.reduce((a, w) => a + wo(w).length, 0);
  [['PALLETS IN', n(total), `${all.length} cont. · ${bk.length} booked · ${es.length} est.`], ['PALLETS OUT', n(totOut), `${nTr} truck${nTr === 1 ? '' : 's'} with a pick-up date${f.noDate ? ` · ${f.noDate} no date` : ''}`],
    ['NET CHANGE', sg(net), net > 0 ? 'more in than out' : net < 0 ? 'more out than in' : 'in = out'], ['BUSIEST WEEK', top ? n(top.pal) : '0', top ? `in · week of ${sh(top.w)}` : 'none']]
    .forEach(([l, v, s2], i) => { const x = X0 + i * (bw + 6); d.rect(x, y, bw, 50, { fill: '#ffffff', stroke: '#dddddd' }); d.text(x + 9, y + 8, l, { size: 7, bold: true, color: G }); d.text(x + 9, y + 19, v, { size: 17, bold: true }); d.text(x + 9, y + 39, PDF.fit(s2, bw - 14, 7.5), { size: 7.5, color: G }); });
  y += 66;
  // summary by week
  d.text(X0, y, 'SUMMARY BY WEEK', { size: 9, bold: true, color: '#555555' }); y += 16;
  const C = { wk: X0 + 4, cn: X0 + 130, ct: 352, pl: 392, out: 430, net: 470, run: 532, bar: 540 };
  d.text(C.wk, y, 'WEEK', { size: 7, bold: true, color: G }); d.text(C.cn, y, 'CONTAINERS IN', { size: 7, bold: true, color: G }); d.text(C.ct - 60, y, 'CARTONS', { size: 7, bold: true, color: G, align: 'right', width: 60 }); d.text(C.pl - 40, y, 'IN', { size: 7, bold: true, color: G, align: 'right', width: 40 });
  d.text(C.out - 36, y, 'OUT', { size: 7, bold: true, color: G, align: 'right', width: 36 }); d.text(C.net - 36, y, 'NET', { size: 7, bold: true, color: G, align: 'right', width: 36 }); d.text(C.run - 44, y, 'SINCE TODAY', { size: 6.5, bold: true, color: G, align: 'right', width: 44 });
  y += 11; d.line(X0, y, X1, y, { color: '#333333', width: 1 }); y += 5;
  const max = Math.max(1, ...f.weeks.map((w) => w.pal));
  for (const w of f.weeks) {
    const we = PL.addDays(w.w, 6) > f.to ? f.to : PL.addDays(w.w, 6);
    d.text(C.wk, y + 2, `${wd(w.w < f.from ? w.w : w.w)} - ${wd(we)}`, { size: 8.5, bold: true });
    const names = w.xs.map((i) => `${i.est ? '~' : ''}${i.cn}`).join(', ');
    d.text(C.cn, y + 2, names ? PDF.fit(names, C.ct - 66 - C.cn, 8.5) : '-', { size: 8.5, color: w.xs.some((i) => i.est) && w.xs.every((i) => i.est) ? EST : '#222222' });
    d.text(C.ct - 60, y + 2, w.ctns ? n(w.ctns) : '-', { size: 8.5, align: 'right', width: 60 }); d.text(C.pl - 40, y + 2, n(w.pal), { size: 8.5, bold: true, align: 'right', width: 40, color: '#a5302b' });
    d.text(C.out - 36, y + 2, n(w.outPal || 0), { size: 8.5, bold: true, align: 'right', width: 36, color: OUTC });
    d.text(C.net - 36, y + 2, sg(w.net ?? w.pal), { size: 8.5, bold: true, align: 'right', width: 36, color: (w.net ?? w.pal) > 0 ? GRN : (w.net ?? w.pal) < 0 ? '#b3261e' : '#222222' });
    d.text(C.run - 44, y + 2, sg(w.run ?? 0), { size: 8.5, bold: true, align: 'right', width: 44, color: (w.run ?? 0) > 0 ? GRN : (w.run ?? 0) < 0 ? '#b3261e' : '#222222' });
    y += 15; d.line(X0, y, X1, y, { color: '#eeeeee' }); y += 3;
  }
  d.rect(X0, y, X1 - X0, 15, { fill: '#f6f6f6' }); d.text(C.wk, y + 4, 'Total', { size: 8.5, bold: true }); d.text(C.cn, y + 4, `${all.length} containers in · ${nTr} trucks out`, { size: 8.5, bold: true });
  d.text(C.ct - 60, y + 4, n(all.reduce((a, i) => a + i.ctns, 0)), { size: 8.5, bold: true, align: 'right', width: 60 }); d.text(C.pl - 40, y + 4, n(total), { size: 8.5, bold: true, align: 'right', width: 40, color: '#a5302b' });
  d.text(C.out - 36, y + 4, n(totOut), { size: 8.5, bold: true, align: 'right', width: 36, color: OUTC }); d.text(C.net - 36, y + 4, sg(net), { size: 8.5, bold: true, align: 'right', width: 36, color: net > 0 ? GRN : net < 0 ? '#b3261e' : '#222222' }); y += 22;
  d.text(X0, y, `In: ~ = no delivery booked -> port arrival (ETA) + ${f.plusDays} days.  Out: open outbound orders by pick-up day (routed or built pallets; ~ = calculated from the items).`, { size: 7.5, color: G });
  d.text(X0, y + 10, 'Since today = running total of in - out from today.', { size: 7.5, color: G }); y += 26;
  // weeks → containers → items
  const I = { sku: X0 + 8, nm: X0 + 86, ct: 380, n: 450, p: 506, b: 516 };
  const srcL = { actual: 'actual', set: 'set', calc: 'calc', est: '~ by volume', def: 'no data' };
  const srcC = { actual: ['#e3f2e8', '#1d6b38'], set: ['#eeeeee', '#444444'], calc: ['#eef1f6', '#3a4a66'], est: ['#fdf0e8', '#8a4214'], def: ['#fdf0e8', '#8a4214'] };
  for (const w of f.weeks.filter((x) => x.xs.length || wo(x).length)) {
    need(60); d.rect(X0, y, X1 - X0, 20, { fill: DARK }); d.text(X0 + 9, y + 6, `Week of Mon ${sh(w.w)}`, { size: 10, bold: true, color: '#ffffff' });
    d.text(X1 - 330, y + 6, `in ${n(w.pal)} · out ${n(w.outPal || 0)} · net ${sg(w.net ?? w.pal)} pallets`, { size: 10, bold: true, color: '#ffffff', align: 'right', width: 321 }); y += 26;
    for (const i of w.xs) {
      const rows = i.pal.lines; need(44 + Math.min(rows.length, 4) * 14);
      const hdr = () => { d.rect(X0, y, X1 - X0, 18, { fill: '#f4f1ec' }); d.text(X0 + 8, y + 5, `${i.est ? '~ ' : ''}${i.cn}`, { size: 10, bold: true, color: i.est ? EST : '#222222' });
        d.text(X0 + 120, y + 5.5, i.box || '', { size: 8.5, color: '#444444' });
        d.text(X0 + 158, y + 5.5, PDF.fit(i.est ? `~ ${wd(i.day)} · not booked · port ETA ${i.eta ? wd(i.eta) : '-'} + ${f.plusDays} days` : `${wd(i.day)}${i.time ? ` · ${i.time}` : ''} · booked`, 300, 8.5), { size: 8.5, color: i.est ? EST : '#222222', bold: !i.est });
        d.text(X1 - 100, y + 4.5, `${i.est ? '~ ' : ''}${n(i.pal.pallets)} pallets`, { size: 10, bold: true, align: 'right', width: 92, color: i.est ? EST : '#222222' }); y += 22;
        d.text(I.sku, y, 'ITEM', { size: 6.5, bold: true, color: G }); d.text(I.ct - 50, y, 'CARTONS', { size: 6.5, bold: true, color: G, align: 'right', width: 50 }); d.text(I.n - 60, y, 'CTNS / PALLET', { size: 6.5, bold: true, color: G, align: 'right', width: 60 });
        d.text(I.p - 40, y, 'PALLETS', { size: 6.5, bold: true, color: G, align: 'right', width: 40 }); d.text(I.b, y, 'BASED ON', { size: 6.5, bold: true, color: G }); y += 9; d.line(X0, y, X1, y, { color: '#333333', width: 0.8 }); y += 4; };
      hdr();
      for (const r of rows) {
        if (need(14)) hdr();
        d.text(I.sku, y + 1, PDF.fit(r.sku || '-', 74, 8.5, true), { size: 8.5, bold: true }); d.text(I.nm, y + 1, PDF.fit(r.name || '', I.ct - 60 - I.nm, 8.5), { size: 8.5, color: '#333333' });
        d.text(I.ct - 50, y + 1, n(r.ctns), { size: 8.5, align: 'right', width: 50 }); d.text(I.n - 60, y + 1, r.n ? n(r.n) : '-', { size: 8.5, align: 'right', width: 60 });
        d.text(I.p - 40, y + 1, r.pallets == null ? '-' : n(r.pallets), { size: 8.5, bold: true, align: 'right', width: 40 });
        const [bg, fg] = srcC[r.src] || srcC.est; const lab = srcL[r.src] || r.src; const lw = PDF.width(lab, 7, true) + 8; d.rect(I.b, y + 0.5, lw, 10, { fill: bg }); d.text(I.b + 4, y + 2.5, lab, { size: 7, bold: true, color: fg });
        y += 13; d.line(X0, y - 2, X1, y - 2, { color: '#eeeeee' });
      }
      need(16); d.rect(X0, y - 1, X1 - X0, 15, { fill: '#fafafa' });
      d.text(I.sku, y + 3, i.pal.def ? `Container total · usual for a ${i.box || 'container'} (no carton data)` : 'Container total', { size: 8.5, bold: true });
      d.text(I.ct - 50, y + 3, n(i.ctns), { size: 8.5, bold: true, align: 'right', width: 50 }); d.text(I.p - 40, y + 3, n(i.pal.pallets), { size: 8.5, bold: true, align: 'right', width: 40 }); y += 24;
    }
    // going out this week
    if (wo(w).length) {
      const oh = () => { d.rect(X0, y, X1 - X0, 18, { fill: '#e6eef8' }); d.text(X0 + 8, y + 5, 'OUT · outbound trucks', { size: 9, bold: true, color: OUTC }); d.text(X1 - 100, y + 4.5, `${n(w.outPal)} pallets`, { size: 10, bold: true, align: 'right', width: 92, color: OUTC }); y += 22;
        d.text(I.sku, y, 'TRUCK / PO', { size: 6.5, bold: true, color: G }); d.text(I.nm + 70, y, 'CUSTOMER · PICK-UP', { size: 6.5, bold: true, color: G }); d.text(I.ct - 50, y, 'CARTONS', { size: 6.5, bold: true, color: G, align: 'right', width: 50 });
        d.text(I.p - 40, y, 'PALLETS', { size: 6.5, bold: true, color: G, align: 'right', width: 40 }); d.text(I.b, y, 'BASED ON', { size: 6.5, bold: true, color: G }); y += 9; d.line(X0, y, X1, y, { color: '#333333', width: 0.8 }); y += 4; };
      need(50); oh();
      for (const t of wo(w)) {
        if (need(14)) oh();
        const lab = t.key && t.orders.length > 1 ? `Load ${t.orders[0].load_no} · ${t.orders.length} POs` : `PO ${t.orders[0].po_no || t.orders[0].so_no || '-'}${t.orders[0].load_no ? ` · load ${t.orders[0].load_no}` : ''}`;
        d.text(I.sku, y + 1, PDF.fit(lab, 140, 8.5, true), { size: 8.5, bold: true });
        d.text(I.nm + 70, y + 1, PDF.fit(`${t.cust || ''} · ${wd(t.day)}${t.time ? ` ${t.time}` : ''}${t.late ? ' (date passed)' : ''}`, I.ct - 60 - I.nm - 70, 8.5), { size: 8.5, color: t.late ? EST : '#333333' });
        d.text(I.ct - 50, y + 1, t.ctns ? n(t.ctns) : '-', { size: 8.5, align: 'right', width: 50 }); d.text(I.p - 40, y + 1, `${t.est && t.estPal === t.pal && t.pal ? '~' : ''}${t.pal || '-'}`, { size: 8.5, bold: true, align: 'right', width: 40, color: OUTC });
        const lb2 = t.est ? '~ calculated' : 'routed / built'; const [bg, fg] = t.est ? srcC.est : ['#e6eef8', OUTC]; const lw = PDF.width(lb2, 7, true) + 8; d.rect(I.b, y + 0.5, lw, 10, { fill: bg }); d.text(I.b + 4, y + 2.5, lb2, { size: 7, bold: true, color: fg });
        y += 13; d.line(X0, y - 2, X1, y - 2, { color: '#eeeeee' });
      }
      y += 10;
    }
    need(24); d.rect(X0, y - 4, X1 - X0, 18, { fill: '#3a3f4c' }); d.text(X0 + 9, y + 1, `Week of Mon ${sh(w.w)} - balance`, { size: 9.5, bold: true, color: '#ffffff' });
    d.text(X1 - 330, y + 1, `in ${n(w.pal)} - out ${n(w.outPal || 0)} = ${sg(w.net ?? w.pal)} · since today ${sg(w.run ?? 0)}`, { size: 9.5, bold: true, color: '#ffffff', align: 'right', width: 321 }); y += 26;
  }
  if (!all.length && !nTr) { d.text(X0, y, 'Nothing in or out in the next 30 days.', { size: 10, color: G }); }
  foot(); return d.end();
}

module.exports = { forecastPdf, PALLET, DEFAULT, calc, calcOf, used, bySku, forLines, recordActual, nsku };
