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
  const m = map || bySku(products); const out = { pallets: 0, known: 0, missing: 0, src: { actual: 0, set: 0, calc: 0 }, def: false };
  const known = []; const miss = [];
  for (const l of lines || []) {
    const ctns = Number(l.cartons) || 0; if (!ctns) continue;
    const u = used(m.get(nsku(l.sku)), l);
    if (u) { known.push({ ctns, cbm: Number(l.cbm) || 0, n: u.n, src: u.src }); out.src[u.src] += 1; } else miss.push({ ctns, cbm: Number(l.cbm) || 0 });
  }
  out.known = known.length; out.missing = miss.length;
  if (!known.length) { if (!miss.length) return out; out.pallets = DEFAULT[String(box || '').toUpperCase().replace(/\s+/g, '')] || 40; out.def = true; return out; }
  const kp = known.map((k) => Math.ceil(k.ctns / k.n)); out.pallets = kp.reduce((a, b) => a + b, 0);
  if (miss.length) {   // estimate the rest from this container's own volume (or cartons) per pallet
    const kc = known.reduce((a, k) => a + k.cbm, 0); const mc = miss.reduce((a, k) => a + k.cbm, 0);
    const per = kc && mc ? kc / out.pallets : null; const perC = known.reduce((a, k) => a + k.ctns, 0) / out.pallets;
    out.pallets += miss.reduce((a, k) => a + Math.ceil(per ? k.cbm / per : k.ctns / perC), 0);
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

module.exports = { PALLET, DEFAULT, calc, calcOf, used, bySku, forLines, recordActual, nsku };
