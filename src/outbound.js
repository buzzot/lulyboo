'use strict';
// Outbound shipments: retail orders (Burlington, Ross, TJ Maxx…) picked up from our warehouse by the customer's carrier.
//   Office    adds orders (pasted / dropped from the order system, AI reads them; or typed) → SO, PO, customer, items, pick-up,
//             routing # and load #, and the routing plan (cartons · pallets · lb) the customer approved.
//   Warehouse 1. Build pallets  find the goods, put them on pallets, wrap, sticker, photo of each pallet (required)
//             2. Load truck     tick each pallet as it goes on, photo of the truck, photo of the signed BOL, trailer / seal
//             3. Shipped        the office gets a notice (Telegram + bell + email) with built vs routing plan
// Built vs the routing plan matters: a retailer can charge back when the truck leaves with other counts than routed.
const now = () => new Date().toISOString();
const n0 = (v) => Math.max(0, Math.round(Number(String(v ?? '').replace(/[, ]/g, '')) || 0));
const T_ = 'outbound_orders';
const isMissing = (e) => /outbound_orders|does not exist|relation|schema cache/i.test(e?.message || '');
const safe = (s) => String(s || 'photo').replace(/[^\w.\-]+/g, '_').slice(-80);
const STATUS = { planned: 'Planned', building: 'Building pallets', ready: 'Ready', loading: 'Loading', shipped: 'Shipped' };

async function all(db) { try { return await db.list(T_, { order: 'pickup_date.asc' }); } catch (e) { if (isMissing(e)) return []; throw e; } }
async function get(db, id) { const o = await db.get(T_, id).catch(() => null); if (!o) { const e = new Error('Order not found'); e.status = 404; throw e; } return o; }

/** "50b, 3p, 900lbs  DFSU7357159" → { ctns: 50, plt: 3, lb: 900, trailer: 'DFSU7357159' } (what's there). */
function parseNote(s) {
  const t = String(s || ''); const out = {};
  const m = (re) => { const x = t.match(re); return x ? n0(x[1]) : null; };
  const c = m(/(\d[\d,]*)\s*(?:b|bx|box(?:es)?|ctns?|cartons?|cs)\b/i); if (c) out.ctns = c;
  const p = m(/(\d+)\s*(?:p|plts?|pallets?|pl)\b/i); if (p) out.plt = p;
  const w = m(/(\d[\d,]*)\s*(?:lbs?|#)\b/i); if (w) out.lb = w;
  const tr = t.match(/\b([A-Z]{4}\s?\d{6,7})\b/); if (tr) out.trailer = tr[1].replace(/\s/g, '');
  return out;
}

/** Cartons per line: qty ÷ pieces per carton (rounded up). */
const ctnsOf = (l) => (n0(l.upc) ? Math.ceil(n0(l.qty) / n0(l.upc)) : n0(l.ctns));
const nsku = (v) => String(v || '').replace(/[\s\-_.]+/g, '').toUpperCase();
const num = (v) => (Number(v) > 0 ? Number(v) : null);
/** Everything needed to match SKUs: the catalog, our PO lines, and SKUs linked by hand on earlier orders. */
async function packCtx(db) {
  const [products, pos, prev] = await Promise.all([db.list('products').catch(() => []), db.list('plan_orders', { order: 'created_at.desc' }).catch(() => []), all(db).catch(() => [])]);
  const linked = {}; for (const o of prev) for (const l of o.lines || []) if (l.product_id && l.sku && l.pack_from === 'link') linked[nsku(l.sku)] = l.product_id;
  return { products, pos, linked };
}
/**
 * Packing for a SKU: 1. the catalog product with that SKU (or the one picked / linked before), 2. our latest PO line with that SKU.
 * → { product_id, name, upc, l, w, h (cm), kg (gross per carton), from: 'catalog' | 'link' | 'po' } or null.
 */
function packFor(ctx, sku, pickedId = null) {
  const k = nsku(sku);
  const pid = pickedId || (k && ctx.linked[k]) || null;
  const p = (pid && ctx.products.find((x) => x.id === pid)) || (k && ctx.products.find((x) => nsku(x.supplier_sku) === k)) || null;
  const po = k ? ctx.pos.find((x) => nsku(x.sku) === k && (num(x.units_per_carton) || (num(x.qty) && num(x.cartons)))) : null;
  if (!p && !po) return null;
  const pick = (a, b) => num(a) ?? num(b);
  const upc = Math.round(pick(p?.units_per_carton, po ? po.units_per_carton || Number(po.qty) / Number(po.cartons) : null) || 0) || null;
  return { product_id: p?.id || null, name: p?.product_name || po?.product || '', upc,
    l: pick(p?.carton_l_cm, po?.carton_l_cm), w: pick(p?.carton_w_cm, po?.carton_w_cm), h: pick(p?.carton_h_cm, po?.carton_h_cm), kg: pick(p?.carton_gw_kg, po?.carton_gw_kg),
    from: p ? (pickedId || (pid && p.id === pid) ? 'link' : 'catalog') : 'po' };
}
// ── suggestions for a SKU that matched nothing: SKUs that look alike, names that match the description ──
const lev = (a, b) => { const m = a.length, n = b.length; if (!m || !n) return Math.max(m, n); let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const cur = [i]; for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; } return prev[n]; };
const COLORS = new Set(['pink', 'blue', 'green', 'clay', 'grey', 'gray', 'white', 'black', 'red', 'yellow', 'purple', 'beige', 'sage', 'mint', 'navy', 'orange', 'brown', 'cream', 'blush', 'lavender', 'teal', 'coral']);
const STOP = new Set(['the', 'and', 'for', 'with', 'set', 'baby', 'kids', 'pack', 'pk', 'of', 'a', 'in', 'lulyboo']);
const words = (v) => new Set(String(v || '').toLowerCase().replace(/(\d+)\s*-?\s*(?:pc|pcs|pieces?|pk|pack|ct)\b/g, '$1').replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 1 && !STOP.has(w)));
/** Up to n catalog products that may be this line: [{ product, score, why }] — best first. */
function suggest(products, line, n = 3) {
  const k = nsku(line.sku); const lw = words(line.name); const lp = k.replace(/\d+/g, ''); const ln = (k.match(/\d+/g) || []).join('');
  const out = [];
  for (const p of products || []) {
    if (!p.product_name) continue;
    const ps = nsku(p.supplier_sku); let sk = 0; const why = [];
    if (k && ps) {
      sk = 1 - lev(k, ps) / Math.max(k.length, ps.length);
      const pp = ps.replace(/\d+/g, ''); const pn = (ps.match(/\d+/g) || []).join('');
      if (lp && pp && (pp.startsWith(lp) || lp.startsWith(pp)) && ln === pn) sk = Math.max(sk, 0.8);
      if (sk >= 0.75) why.push('SKU looks alike'); else sk = Math.min(sk, 0.4);
    }
    const pw = words(`${p.product_name} ${p.supplier_sku || ''}`); let nm = 0;
    if (lw.size && pw.size) { const hit = [...lw].filter((w) => pw.has(w)).length; nm = hit / Math.min(lw.size, pw.size); if (hit >= 2 && nm >= 0.5) why.push('name matches'); }
    let score = Math.max(sk, nm) * 0.75 + Math.min(sk, nm) * 0.25;
    // another colour than the description says (pink vs blue): much less likely
    const lc = [...lw].filter((w) => COLORS.has(w)); const pc = [...pw].filter((w) => COLORS.has(w));
    if (lc.length && pc.length && !lc.some((c) => pc.includes(c))) score *= 0.6;
    if (score >= 0.45 && why.length) out.push({ product: p, score, why: why.join(' · ') });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, n);
}
async function packOf(db, sku) { return packFor(await packCtx(db), sku); }

const PALLET = { l: 121.9, w: 101.6, h: 167, lb: 45, fill: 0.8 }; // 48×40 in, cartons up to ~72 in high incl. the pallet, ~45 lb per pallet; ~80% of that space is usable
/** Cartons that fit on one 48×40 pallet (either way round). */
function perPallet(l) {
  if (!(l.l && l.w && l.h)) return null;
  const lay = Math.max(Math.floor(PALLET.l / l.l) * Math.floor(PALLET.w / l.w), Math.floor(PALLET.l / l.w) * Math.floor(PALLET.w / l.l));
  const n = lay * Math.floor(PALLET.h / l.h); return n > 0 ? n : null;
}
/** From the catalog packing: cartons, m³, gross lb (with pallets), pallets — and what's missing. */
function calc(o) {
  const lines = o.lines || []; let ctns = 0; let cbm = 0; let kg = 0; let plt = 0; const noSize = []; const noKg = []; const noPack = [];
  for (const l of lines) {
    const c = ctnsOf(l); ctns += c;
    if (!n0(l.upc) && !n0(l.ctns)) noPack.push(l.sku || l.name);
    if (l.l && l.w && l.h) cbm += (c * l.l * l.w * l.h) / 1e6; else noSize.push(l.sku || l.name);
    if (l.kg) kg += c * l.kg; else noKg.push(l.sku || l.name);
  }
  // pallets by volume: a 48×40 pallet holds ~1.66 m³ of cartons (closer to how the warehouse really stacks than a strict carton grid)
  plt = cbm && !noSize.length ? cbm / ((PALLET.l * PALLET.w * PALLET.h) / 1e6 * PALLET.fill) : 0;
  const pallets = plt ? Math.max(1, Math.ceil(plt - 0.05)) : null;
  const lb = kg ? Math.round(kg * 2.20462 + (pallets || 0) * PALLET.lb) : null;
  return { ctns, cbm: cbm ? Math.round(cbm * 100) / 100 : null, cuft: cbm ? Math.round(cbm * 35.3147) : null, kg: kg ? Math.round(kg) : null, lb, pallets, noSize, noKg, noPack, complete: lines.length > 0 && !noSize.length && !noKg.length && !noPack.length };
}
/** The routing plan vs what the catalog says (more than ~10% off on weight, or other pallets / cartons). */
function planCheck(o) {
  const c = calc(o); const out = [];
  if (n0(o.plan_ctns) && c.ctns && !c.noPack.length && n0(o.plan_ctns) !== c.ctns) out.push(`Routing says ${n0(o.plan_ctns)} cartons, calculated ${c.ctns}`);
  if (n0(o.plan_lb) && c.lb && !c.noKg.length && Math.abs(c.lb - n0(o.plan_lb)) > Math.max(30, n0(o.plan_lb) * 0.1)) out.push(`Routing says ${n0(o.plan_lb).toLocaleString('en-US')} lb, calculated ~${c.lb.toLocaleString('en-US')} lb`);
  if (n0(o.plan_plt) && c.pallets && !c.noSize.length && n0(o.plan_plt) < c.pallets) out.push(`Routing says ${n0(o.plan_plt)} pallets, ~${c.pallets} needed (48×40)`);
  return out;
}

/** Totals: built vs the routing plan, per line picked. */
function summary(o) {
  const pals = o.pallets || [];
  const per = {}; for (const p of pals) for (const it of p.items || []) per[it.line] = (per[it.line] || 0) + n0(it.ctns);
  const lines = (o.lines || []).map((l) => ({ ...l, need: ctnsOf(l), got: per[l.id] || 0 }));
  const need = lines.reduce((a, l) => a + l.need, 0); const got = lines.reduce((a, l) => a + l.got, 0);
  const lb = pals.reduce((a, p) => a + n0(p.lb), 0);
  const plan = { ctns: n0(o.plan_ctns) || need, plt: n0(o.plan_plt), lb: n0(o.plan_lb) };
  const diffs = [];
  if (got && plan.ctns && got !== plan.ctns) diffs.push(`${got} cartons, routed ${plan.ctns}`);
  if (pals.length && plan.plt && pals.length !== plan.plt) diffs.push(`${pals.length} pallets, routed ${plan.plt}`);
  if (lb && plan.lb && Math.abs(lb - plan.lb) > Math.max(25, plan.lb * 0.05)) diffs.push(`${lb} lb, routed ${plan.lb}`);
  return { lines, need, got, lb, pallets: pals.length, loaded: pals.filter((p) => p.loaded).length, plan, diffs, left: Math.max(0, need - got) };
}

async function store(db, id, files, tag) {
  const out = [];
  for (const f of files || []) {
    if (!f?.buffer?.length) continue;
    const path = `outbound/${id}/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}-${tag}-${safe(f.name)}`;
    await db.docs.upload(path, f.buffer, f.type || 'image/jpeg');
    out.push({ name: String(f.name || 'photo.jpg').slice(0, 160), path, type: f.type || 'image/jpeg', at: now() });
  }
  return out;
}
const log = (o, by, text) => [...(o.log || []), { at: now(), by, text }];
/** The order as saved right now. Pallet changes are written as the whole list, so they start from a fresh read —
 *  two phones on the same PO (or a page that wasn't refreshed) can't overwrite each other's pallets and photos. */
const fresh = async (db, o) => (o?.id ? (await Promise.resolve(db.get(T_, o.id)).catch(() => null)) || o : o);

/** Clean the fields of an order (from the office form or the AI). Lines: [{ id, sku, name, qty, upc }]. */
function clean(f, lines) {
  const d = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '').slice(0, 10)) ? String(v).slice(0, 10) : null);
  const s = (v, n = 120) => String(v ?? '').trim().slice(0, n) || null;
  const note = parseNote(f.notes);
  return {
    customer: s(f.customer, 80), so_no: s(f.so_no, 40), po_no: s(f.po_no, 40), order_date: d(f.order_date), ship_date: d(f.ship_date),
    pickup_date: d(f.pickup_date), pickup_time: s(f.pickup_time, 20), routing: s(f.routing, 60), load_no: s(f.load_no, 60), carrier: s(f.carrier, 80),
    trailer: s(f.trailer, 30) || note.trailer || null, notes: s(f.notes, 2000),
    plan_ctns: n0(f.plan_ctns) || note.ctns || null, plan_plt: n0(f.plan_plt) || note.plt || null, plan_lb: n0(f.plan_lb) || note.lb || null,
    lines: (lines || []).filter((l) => s(l.sku) || s(l.name) || n0(l.qty)).map((l, i) => ({ id: String(l.id || `l${Date.now().toString(36)}${i}`), sku: s(l.sku, 40) || '', name: s(l.name, 160) || '', qty: n0(l.qty), upc: n0(l.upc) || null, ctns: n0(l.ctns) || null, product_id: /^[\w-]{8,}$/.test(String(l.product_id || '')) ? String(l.product_id) : null,
      ...(l.pack_from ? { pack_from: l.pack_from, l: num(l.l), w: num(l.w), h: num(l.h), kg: num(l.kg) } : {}) })),
  };
}
/** Each line gets its product and packing (a copy, so a later catalog change doesn't change a shipped order). Pieces per carton typed by the office win. */
async function fillPack(db, lines) {
  const ctx = await packCtx(db);
  return lines.map((l) => { const p = packFor(ctx, l.sku, l.product_id || null);
    if (!p) return { ...l, product_id: null, pack_from: null };
    return { ...l, product_id: p.product_id, pack_from: p.from, name: l.name || p.name, upc: n0(l.upc) || p.upc, l: p.l, w: p.w, h: p.h, kg: p.kg }; });
}

async function create(db, f, lines, by = '') {
  const c = clean(f, await fillPack(db, clean(f, lines).lines));
  if (!c.customer && !c.po_no && !c.so_no) throw new Error('Add at least the customer and the PO');
  // the same SO + PO again: update it instead of a duplicate
  const have = (await all(db)).find((o) => (c.so_no && o.so_no === c.so_no) || (!c.so_no && c.po_no && o.po_no === c.po_no && o.customer === c.customer));
  if (have) { if (have.status !== 'planned') return { order: have, dup: true }; await db.update(T_, { id: have.id }, { ...c, ...(f.labels_made && !have.labels_at ? { labels_at: now(), labels_by: 'order system' } : {}), log: log(have, by, 'Updated from the order system'), updated_at: now() }); return { order: { ...have, ...c }, updated: true }; }
  const o = await db.insert(T_, { ...c, ...(f.labels_made ? { labels_at: now(), labels_by: 'order system' } : {}), status: 'planned', pallets: [], load: {}, log: [{ at: now(), by, text: 'Added' }], created_by: by, created_at: now(), updated_at: now() });
  return { order: o };
}
async function save(db, o, f, lines, by = '') {
  const c = clean(f, await fillPack(db, clean(f, lines).lines));
  if (o.status === 'shipped') { delete c.lines; }
  // a line that already has cartons on pallets keeps its id (and can't be dropped while it's on a pallet)
  if (c.lines) { const used = new Set((o.pallets || []).flatMap((p) => (p.items || []).map((x) => x.line))); const gone = [...used].filter((id) => !c.lines.some((l) => l.id === id));
    if (gone.length) throw new Error('An item that is already on a pallet can’t be removed — remove its pallet first'); }
  await db.update(T_, { id: o.id }, { ...c, log: log(o, by, 'Edited'), updated_at: now() });
}

async function addPallet(db, o, { items = {}, lb, h, photo = [], by = '', config = null }) {
  if (o.status === 'shipped') throw new Error('Already shipped');
  const list = (o.lines || []).map((l) => ({ line: l.id, ctns: n0(items[l.id]) })).filter((x) => x.ctns);
  if (!list.length) throw new Error('Enter the cartons');
  const ph = await store(db, o.id, photo, 'pallet');
  o = await fresh(db, o); if (o.status === 'shipped') throw new Error('Already shipped');
  // photos saved while the popup was open (each photo is saved the moment it's taken) + any sent with the form; the newest is the pallet's
  const drafts = o.load?.pallet_draft || []; const all = [...drafts, ...ph];
  if (!all.length) throw new Error('Take a photo of the wrapped pallet');
  const pic = all[all.length - 1]; const extra = all.filter((f) => f !== pic).map((f) => f.path);
  const pallets = [...(o.pallets || []), { n: (o.pallets || []).length + 1, items: list, ctns: list.reduce((a, x) => a + x.ctns, 0), lb: n0(lb) || null, h: n0(h) || null, photo: { name: pic.name, path: pic.path, type: pic.type, at: pic.at }, at: now(), by, loaded: false }];
  const first = o.status === 'planned';
  // a pallet added after "Ready" → building again until marked ready once more
  const patch = { pallets, status: first || o.status === 'ready' ? 'building' : o.status, ...(first ? { started_at: now(), started_by: by } : {}), ...(drafts.length ? { load: { ...(o.load || {}), pallet_draft: [] } } : {}), updated_at: now() };
  if (extra.length) await Promise.resolve(db.docs.remove(extra)).catch(() => null);
  await db.update(T_, { id: o.id }, patch);
  const next = { ...o, ...patch };
  if (first) await announce(db, config, next, 'start').catch((e) => console.error('Outbound start notice failed:', e.message));
  return autoReady(db, next, { by, config });
}
// ── photos saved the moment they are taken (a phone may reload the page while the camera is open — nothing is lost) ──
//    pallet → load.pallet_draft (becomes the next pallet's photo) · truck / papers → load.truck / load.papers (kept for "Truck left")
const SNAP = { pallet: 'pallet_draft', truck: 'truck', papers: 'papers' };
async function snapAdd(db, o, kind, file, by = '') {
  const k = SNAP[kind]; if (!k) throw new Error('Unknown photo');
  if (o.status === 'shipped') throw new Error('Already shipped');
  const [f] = await store(db, o.id, [file], kind === 'papers' ? 'bol' : kind); if (!f) throw new Error('No photo');
  o = await fresh(db, o); if (o.status === 'shipped') { await Promise.resolve(db.docs.remove([f.path])).catch(() => null); throw new Error('Already shipped'); }
  const saved = { ...f, by };
  await db.update(T_, { id: o.id }, { load: { ...(o.load || {}), [k]: [...(o.load?.[k] || []), saved] }, updated_at: now() });
  return saved;
}
async function snapRemove(db, o, path) {
  o = await fresh(db, o); if (o.status === 'shipped') throw new Error('Already shipped');
  const load = { ...(o.load || {}) }; let hit = false;
  for (const k of Object.values(SNAP)) { const a = load[k] || []; const b = a.filter((f) => f.path !== path); if (b.length !== a.length) { hit = true; load[k] = b; } }
  if (!hit) return false;
  await db.update(T_, { id: o.id }, { load, updated_at: now() });
  await Promise.resolve(db.docs.remove([path])).catch(() => null);
  return true;
}
/** Every item has all its cartons on pallets (an item reported short: all the cartons there are) → the PO is Ready by itself. */
function complete(o) {
  if (!['planned', 'building'].includes(o.status)) return false;
  const s = summary(o); if (!s.pallets || !s.need) return false;
  const sh = o.short?.status === 'open' ? o.short.lines || {} : {};
  return s.lines.every((l) => l.got >= (sh[l.id] ? sh[l.id].have : l.need));
}
/** Items whose cartons on pallets don't match (target = the order, or the cartons there are when reported short): [{ sku, d }] — d > 0 over, d < 0 missing. */
function lineGaps(o) {
  const sh = o.short && ['open', 'ship_short'].includes(o.short.status) ? o.short.lines || {} : {};
  return summary(o).lines.filter((l) => l.need).map((l) => ({ sku: l.sku || l.name || '', d: l.got - (sh[l.id] ? sh[l.id].have : l.need) })).filter((x) => x.d);
}
async function autoReady(db, o, { by = '', config = null } = {}) {
  if (!complete(o)) return o;
  return markReady(db, o, { spot: o.spot || '', by: by || 'Auto — all cartons on pallets', config });
}
/** Lists: POs whose cartons are all on pallets but still say Building are made Ready. */
async function sweepReady(db, list, config = null) {
  const out = [];
  for (const o of list) out.push(complete(o) ? await autoReady(db, o, { config }).catch((e) => { console.error('Auto ready failed:', o.po_no, e.message); return { ...o, _readyErr: e.message }; }) : o);
  return out;
}
async function removePallet(db, o, n, by = '') {
  o = await fresh(db, o);
  if (o.status === 'shipped') throw new Error('Already shipped');
  const p0 = (o.pallets || []).find((p) => p.n === Number(n)); if (!p0) throw new Error('Pallet not found');
  const pallets = (o.pallets || []).filter((p) => p !== p0).map((p, i) => ({ ...p, n: i + 1 }));
  await db.update(T_, { id: o.id }, { pallets, ...(o.status === 'ready' ? { status: 'building' } : {}), log: log(o, by, `Removed pallet ${p0.n} (${p0.ctns} ctns)`), updated_at: now() });
  await Promise.resolve(db.docs.remove([p0.photo?.path].filter(Boolean))).catch(() => null);
}
/** Tick / untick a pallet as it goes on the truck. The first tick → status "loading". */
async function tick(db, o, n, on, by = '') {
  o = await fresh(db, o);
  if (o.status === 'shipped') throw new Error('Already shipped');
  const pallets = (o.pallets || []).map((p) => (p.n === Number(n) ? { ...p, loaded: !!on, loaded_at: on ? now() : null, loaded_by: on ? by : null } : p));
  const load = { ...(o.load || {}) }; if (on && !load.started_at) load.started_at = now();
  await db.update(T_, { id: o.id }, { pallets, load, status: 'loading', updated_at: now() });
  return { ...o, pallets, load, status: 'loading' };
}

// ── not enough stock: the warehouse reports it, the warehouse manager / lead decides ─────────────
const SHORT_WHY = { stock: 'No stock', damaged: 'Damaged', other: 'Other' };
const shortOpen = (o) => o?.short?.status === 'open';
const shortText = (o) => Object.values(o.short?.lines || {}).map((x) => `${x.sku} ${x.have} of ${x.need} ctns (−${x.need - x.have})`).join(', ');
/** The warehouse: these items can't be filled — the cartons there are, why, an optional photo. Shipping waits for a decision. */
async function reportShort(db, o, { have = {}, reason = 'stock', note = '', photo = [], by = '', config = null }) {
  if (o.status === 'shipped') throw new Error('Already shipped');
  const s = summary(o); const lines = {};
  for (const l of s.lines) {
    const v = have[l.id]; if (v === undefined || String(v).trim() === '') continue;
    const h = Math.max(0, Math.round(Number(v))); if (!Number.isFinite(h) || h >= l.need) continue;
    lines[l.id] = { sku: l.sku || l.name || '', need: l.need, have: h };
  }
  if (!Object.keys(lines).length) throw new Error('Enter how many cartons there are of the item that is short (fewer than the order)');
  const ph = await store(db, o.id, photo, 'short');
  const prev = o.short?.status === 'open' ? o.short : null;
  const nt = String(note || '').trim().slice(0, 300);
  const short = { status: 'open', reason: SHORT_WHY[reason] ? reason : 'other', note: prev?.note && nt ? `${prev.note} · ${nt}` : nt || prev?.note || '', lines: { ...(prev?.lines || {}), ...lines }, photos: [...(prev?.photos || []), ...ph], at: prev?.at || now(), by: prev?.by || by };
  const next = { ...o, short };
  await db.update(T_, { id: o.id }, { short, log: log(o, by, `Not enough stock (${SHORT_WHY[short.reason]}): ${shortText(next)}${short.note ? ` — ${short.note}` : ''}`), updated_at: now() });
  await shortNotice(db, config, next, 'report').catch((e) => console.error('Short notice failed:', e.message));
  return next;
}
/**
 * The warehouse manager / lead (or the office) decides: ship short (the order is lowered to the cartons there are),
 * wait for stock (new pick-up date), or the cartons were found after all (the report is cleared).
 */
async function decideShort(db, o, { action = '', date = '', note = '', by = '', config = null }) {
  if (!shortOpen(o)) throw new Error('Nothing to decide — no open shortage on this order');
  const at = now(); const sh = { ...o.short, decided_at: at, decided_by: by, decision_note: String(note || '').trim().slice(0, 300) };
  const patch = { updated_at: at };
  if (action === 'ship') {
    let less = 0;
    patch.lines = (o.lines || []).map((l) => { const x = sh.lines[l.id]; if (!x) return l; less += x.need - x.have; x.qty0 = l.qty;
      return n0(l.upc) ? { ...l, qty: Math.min(n0(l.qty), x.have * n0(l.upc)) } : { ...l, ctns: x.have, qty: l.qty }; });
    if (n0(o.plan_ctns)) patch.plan_ctns = Math.max(0, n0(o.plan_ctns) - less);
    sh.status = 'ship_short'; patch.log = log(o, by, `Ship short decided: ${shortText(o)} — order lowered by ${less} cartons`);
  } else if (action === 'wait') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('Pick the new pick-up date');
    sh.status = 'wait'; sh.new_date = date; patch.pickup_date = date; patch.log = log(o, by, `Waiting for stock — new pick-up date ${date} (was ${o.pickup_date || '—'})`);
  } else if (action === 'found') {
    sh.status = 'found'; patch.log = log(o, by, 'Shortage withdrawn — the cartons were found');
  } else throw new Error('Choose ship short, wait or found');
  patch.short = sh;
  await db.update(T_, { id: o.id }, patch);
  const next = { ...o, ...patch };
  await shortNotice(db, config, next, 'decided').catch((e) => console.error('Short notice failed:', e.message));
  return next;
}
/** Bell for the office; email to every Warehouse manager and Warehouse lead (cc Jess). */
async function shortNotice(db, config, o, phase) {
  const P = require('./placement'); const sh = o.short || {}; const link = `/admin/outbound/${o.id}`;
  const what = phase === 'report' ? `not enough stock — ${shortText(o)}` : sh.status === 'ship_short' ? 'shipping short' : sh.status === 'wait' ? `waiting for stock, new pick-up ${sh.new_date}` : 'cartons found, ships in full';
  const title = `${nameOf(o)} — ${what}`;
  const body = phase === 'report' ? `${SHORT_WHY[sh.reason]}${sh.note ? ` · ${sh.note}` : ''}${sh.by ? ` · reported by ${sh.by}` : ''}${o.pickup_date ? ` · pick-up ${o.pickup_date}` : ''}\nThe truck can't be loaded until the warehouse manager decides: ship short, wait for stock, or found.` : `Decided by ${sh.decided_by || '—'}${sh.decision_note ? ` · ${sh.decision_note}` : ''}`;
  await P.notify(db, { kind: 'outbound', ref: o.id, link, icon: phase === 'report' ? '⚠️' : '✓', title, body, action: phase === 'report' }).catch(() => null);
  if (!config) return;
  const staff = await db.list('staff_users').catch(() => []);
  const to = [...new Set(staff.filter((u) => ['whmanager', 'whlead'].includes(u.role) && u.status !== 'disabled' && /@/.test(u.email || '')).map((u) => u.email.toLowerCase()))];
  if (!to.length) return;
  const { sendEmail, layout, esc } = require('./email');
  const url = `${process.env.PUBLIC_URL || ''}${link}`;
  const text = `${title}.\n\n${body}${phase === 'report' ? `\n\nItems:\n${Object.values(sh.lines || {}).map((x) => `• ${x.sku}: ${x.have} of ${x.need} cartons (${x.need - x.have} short)`).join('\n')}` : ''}\n\nOpen the order:\n${url}`;
  await sendEmail(config, { to: to.join(', '), cc: 'jess@lulyboo.com', subject: `${phase === 'report' ? '⚠ ' : ''}${title}`, text,
    html: layout({ english: true, preheader: title, body: `<tr><td style="padding:24px 0 30px;">${esc(text).split(/\n{2,}/).map((x) => `<p style="margin:0 0 12px;font-size:15px;line-height:24px;">${x.replace(/\n/g, '<br>')}</p>`).join('')}</td></tr>` }) });
}

/** Truck left: every pallet ticked, a truck photo and the signed BOL. */
async function ship(db, o, { truck = [], papers = [], trailer = '', seal = '', note = '', loaded = [], by = '', config = null }) {
  if (o.status === 'shipped') throw new Error('Already shipped');
  if (shortOpen(o)) throw new Error(`Not enough stock reported (${shortText(o)}) — the warehouse manager decides first: ship short or wait`);
  if (!(o.pallets || []).length) throw new Error('Build the pallets first');
  // ticks sent with the form count too (the phone may have lost a tick on a weak signal)
  const ticked = new Set([...(o.pallets || []).filter((p) => p.loaded).map((p) => p.n), ...[].concat(loaded).map(Number)]);
  const at = now();
  // photos and ticks sent are kept even when something is still missing (nothing to retake on a second try)
  const tp = await store(db, o.id, truck, 'truck'); const pp = await store(db, o.id, papers, 'bol');
  o = await fresh(db, o); if (o.status === 'shipped') throw new Error('Already shipped');
  const pallets = (o.pallets || []).map((p) => (p.loaded || !ticked.has(p.n) ? p : { ...p, loaded: true, loaded_at: at, loaded_by: by }));
  const load = { ...(o.load || {}), started_at: o.load?.started_at || at, truck: [...(o.load?.truck || []), ...tp], papers: [...(o.load?.papers || []), ...pp], trailer: String(trailer || o.load?.trailer || o.trailer || '').trim().slice(0, 30), seal: String(seal || o.load?.seal || '').trim().slice(0, 30), note: String(note || o.load?.note || '').trim().slice(0, 1000) };
  const miss = pallets.filter((p) => !p.loaded);
  const err = miss.length ? `Tick pallet ${miss.map((p) => `#${p.n}`).join(', ')} — is it on the truck?` : !load.truck.length ? 'Take a photo of the truck (trailer number)' : !load.papers.length ? "Take a photo of the driver's papers (signed BOL)" : '';
  if (err) { await db.update(T_, { id: o.id }, { pallets, load, status: 'loading', updated_at: at }); throw new Error(err); }
  const s = summary({ ...o, pallets });
  const patch = { pallets, load, status: 'shipped', shipped_at: at, shipped_by: by, result: { ctns: s.got, plt: s.pallets, lb: s.lb, diffs: s.diffs }, log: log(o, by, `Shipped — ${s.pallets} pallets, ${s.got} cartons${s.lb ? `, ${s.lb} lb` : ''}${s.diffs.length ? ` (${s.diffs.join('; ')})` : ''}`), updated_at: at };
  await db.update(T_, { id: o.id }, patch);
  const done = { ...o, ...patch };
  await announce(db, config, done, 'shipped').catch((e) => console.error('Outbound shipped notice failed:', e.message));
  return done;
}
/** All pallets wrapped and labelled, standing at a spot in the warehouse (optional) — ready for the driver. Also used to change the spot. */
async function markReady(db, o, { spot = '', photos = [], by = '', config = null }) {
  if (o.status === 'shipped' || o.status === 'loading') throw new Error(o.status === 'shipped' ? 'Already shipped' : 'Already loading');
  const sm = summary(o); if (!sm.pallets) throw new Error('Build the pallets first');
  // cartons reported "not enough stock" don't hold Ready back (the PO shows Ready with a warning; loading waits for the decision)
  const shortCt = o.short?.status === 'open' ? Object.values(o.short.lines || {}).reduce((a, x) => a + (x.need - x.have), 0) : 0;
  if (sm.left > shortCt) throw new Error(`${sm.left - shortCt} cartons are not on a pallet yet`);
  let sp = String(spot || '').trim().replace(/\s+/g, ' ').slice(0, 40) || null;
  if (sp && poSpot(o, sp)) sp = null;   // the PO number typed as the spot — not a place
  const again = o.status === 'ready';
  const ph = await store(db, o.id, photos, 'staged');
  const patch = { status: 'ready', spot: sp, ...(ph.length ? { load: { ...(o.load || {}), staged: [...(o.load?.staged || []), ...ph] } } : {}), ...(again ? {} : { ready_at: now(), ready_by: by }), log: log(o, by, again ? (sp !== o.spot ? `Moved to ${sp || 'no spot'}` : `Added ${ph.length} photo${ph.length === 1 ? '' : 's'} of the pallets`) : `Ready — ${sm.pallets} pallets${sp ? ` at ${sp}` : ''}`), updated_at: now() };
  await db.update(T_, { id: o.id }, patch);
  const next = { ...o, ...patch };
  if (!again) await announce(db, config, next, 'ready').catch((e) => console.error('Outbound ready notice failed:', e.message));
  return next;
}
/** Spots used before (most recent first) — the chips on the phone. */
/** A "spot" that is really a PO / SO number (typed in the spot box by mistake) — not a place. */
const dig = (v) => String(v || '').replace(/\D/g, '');
function poSpot(o, spot) {
  const s = String(spot || ''); const d = dig(s); if (!s.trim()) return false;
  if (/^\s*(po|so|s-ord)\b/i.test(s)) return true;
  return d.length >= 5 && [o?.po_no, o?.so_no].some((x) => dig(x) && (dig(x).includes(d) || d.includes(dig(x))));
}
const spotOf = (o) => (o?.spot && !poSpot(o, o.spot) ? o.spot : null);
async function spots(db, n = 8) {
  const list = (await all(db).catch(() => [])).filter((o) => spotOf(o)).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  return [...new Set(list.map((o) => o.spot))].slice(0, n);
}
/** Office: labels printed (or not). */
async function setLabels(db, o, on, by = '') {
  await db.update(T_, { id: o.id }, { labels_at: on ? now() : null, labels_by: on ? by : null, log: log(o, by, on ? 'Labels printed' : 'Labels not printed'), updated_at: now() });
}
/** Picked up today (or overdue) and not ready yet. */
const late = (o, today) => !!o.pickup_date && o.pickup_date <= today && ['planned', 'building'].includes(o.status);

/** Admin: undo "shipped" (a mistake) — back to loading. */
async function reopen(db, o, by = '') {
  if (o.status !== 'shipped') return;
  await db.update(T_, { id: o.id }, { status: 'loading', shipped_at: null, shipped_by: null, log: log(o, by, 'Reopened — not shipped yet'), updated_at: now() });
}

/** Photo paths kept on an order (pallets, truck, BOL, staged). */
const photoPaths = (o) => [...(o.pallets || []).map((p) => p.photo?.path), ...['truck', 'papers', 'staged', 'pallet_draft'].flatMap((k) => (o.load?.[k] || []).map((f) => f.path)), ...(o.short?.photos || []).map((f) => f.path)].filter(Boolean);
// ── one truck = several POs (same carrier load #) ─────────────────────────────
/** The truck an order goes on: its carrier load # (spaces/case ignored), or '' (a truck of its own). */
const truckKey = (o) => String(o?.load_no || '').toUpperCase().replace(/\s+/g, '');
/** The orders on the same truck as o (o included), by PO. */
const truckOf = (list, o) => { const k = truckKey(o); return k ? list.filter((x) => truckKey(x) === k).sort((a, b) => String(a.po_no || a.so_no || '').localeCompare(String(b.po_no || b.so_no || ''))) : [o]; };
/** Group a list into trucks: [{ key, orders }] — orders without a load # (or alone on theirs) are a truck of one. */
function trucks(list) {
  const m = new Map(); for (const o of list) { const k = truckKey(o) || `#${o.id}`; if (!m.has(k)) m.set(k, []); m.get(k).push(o); }
  return [...m.entries()].map(([key, orders]) => ({ key: key.startsWith('#') ? '' : key, orders: orders.sort((a, b) => String(a.po_no || '').localeCompare(String(b.po_no || ''))) }));
}
/** Truck totals: cartons (routed), pallets (routed or built), lb. */
function truckSum(orders) {
  const ss = orders.map(summary); return { ctns: ss.reduce((a, s) => a + (s.plan.ctns || s.need), 0), plt: ss.reduce((a, s) => a + Math.max(s.plan.plt || 0, s.pallets), 0), lb: ss.reduce((a, s) => a + (s.lb || s.plan.lb || 0), 0), built: ss.reduce((a, s) => a + s.pallets, 0), got: ss.reduce((a, s) => a + s.got, 0) };
}
/** Office: these orders leave on one truck — same carrier load #, BOL #, pick-up; the office BOL (optional) goes with each. */
async function putOnTruck(db, orders, { load_no = '', bol_no = '', pickup_date = '', pickup_time = '', bol = [], bolRef = null, by = '' }) {
  const ln = String(load_no || '').trim().slice(0, 40); if (!ln) throw new Error('Type the carrier load # of the truck');
  if (!orders.length) throw new Error('Tick the orders that go on the truck');
  const shipped = orders.filter((o) => o.status === 'shipped'); if (shipped.length) throw new Error(`Already shipped: ${shipped.map((o) => `PO ${o.po_no || o.so_no}`).join(', ')}`);
  const bf = bolRef || (await store(db, orders[0].id, bol, 'office-bol'))[0] || null; const at = now();
  const pos = orders.map((o) => o.po_no || o.so_no).filter(Boolean).join(', ');
  const out = [];
  for (const o of orders) {
    const patch = { load_no: ln, updated_at: at, log: log(o, by, `On one truck — Load ${ln}${orders.length > 1 ? ` with PO ${pos}` : ''}`) };
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(pickup_date))) patch.pickup_date = pickup_date;
    if (String(pickup_time || '').trim()) patch.pickup_time = String(pickup_time).trim().slice(0, 20);
    if (String(bol_no || '').trim()) patch.bol_no = String(bol_no).trim().slice(0, 40);
    if (bf) patch.bol_file = bf;
    await db.update(T_, { id: o.id }, patch); out.push({ ...o, ...patch });
  }
  return out;
}
/** Office: take one order off its truck (it goes on its own again). */
async function offTruck(db, o, by = '') {
  if (o.status === 'shipped') throw new Error('Already shipped');
  const patch = { load_no: null, bol_no: null, bol_file: null, updated_at: now(), log: log(o, by, `Taken off the truck (Load ${o.load_no || '—'})`) };
  await db.update(T_, { id: o.id }, patch); return { ...o, ...patch };
}
/** Truck left with all its POs: every pallet of every PO ticked, one truck photo and one signed BOL for all of them.
 *  loaded: ["<orderId>:<pallet n>"]. Ticks and photos sent are kept even when something is still missing. */
async function shipTruck(db, orders, { truck = [], papers = [], trailer = '', seal = '', note = '', loaded = [], by = '', config = null }) {
  const open = (await Promise.all(orders.map((o) => fresh(db, o)))).filter((o) => o.status !== 'shipped'); if (!open.length) throw new Error('Already shipped');
  const sh = open.filter(shortOpen); if (sh.length) throw new Error(`Not enough stock reported on PO ${sh.map((o) => o.po_no || o.so_no).join(', ')} — the warehouse manager decides first: ship short or wait`);
  const none = open.filter((o) => !(o.pallets || []).length); if (none.length) throw new Error(`Build the pallets first: PO ${none.map((o) => o.po_no || o.so_no).join(', ')}`);
  const at = now(); const tk = new Set([].concat(loaded).map(String));
  const tp = await store(db, open[0].id, truck, 'truck'); const pp = await store(db, open[0].id, papers, 'bol');
  // what the truck already has (saved on any of its POs on an earlier try)
  const has = (k) => { const seen = new Set(); return open.flatMap((o) => o.load?.[k] || []).filter((f) => !seen.has(f.path) && seen.add(f.path)); };
  const T0 = [...has('truck'), ...tp]; const P0 = [...has('papers'), ...pp];
  const tr = String(trailer || open.map((o) => o.load?.trailer || o.trailer).find(Boolean) || '').trim().slice(0, 30);
  const sl = String(seal || open.map((o) => o.load?.seal).find(Boolean) || '').trim().slice(0, 30);
  const nt = String(note || open.map((o) => o.load?.note).find(Boolean) || '').trim().slice(0, 1000);
  const next = open.map((o) => {
    const pallets = (o.pallets || []).map((p) => (p.loaded || !tk.has(`${o.id}:${p.n}`) ? p : { ...p, loaded: true, loaded_at: at, loaded_by: by }));
    const load = { ...(o.load || {}), started_at: o.load?.started_at || at, truck: T0, papers: P0, trailer: tr, seal: sl, note: nt };
    return { o, pallets, load };
  });
  const miss = next.flatMap(({ o, pallets }) => pallets.filter((p) => !p.loaded).map((p) => `PO ${o.po_no || o.so_no} #${p.n}`));
  const err = miss.length ? `Tick pallet ${miss.join(', ')} — is it on the truck?` : !T0.length ? 'Take a photo of the truck (trailer number)' : !P0.length ? "Take a photo of the driver's papers (signed BOL)" : '';
  if (err) { for (const { o, pallets, load } of next) await db.update(T_, { id: o.id }, { pallets, load, status: 'loading', updated_at: at }); throw new Error(err); }
  const pos = open.map((o) => o.po_no || o.so_no).join(', '); const done = [];
  for (const { o, pallets, load } of next) {
    const s = summary({ ...o, pallets });
    const patch = { pallets, load, status: 'shipped', shipped_at: at, shipped_by: by, result: { ctns: s.got, plt: s.pallets, lb: s.lb, diffs: s.diffs }, log: log(o, by, `Shipped — ${s.pallets} pallets, ${s.got} cartons${s.lb ? `, ${s.lb} lb` : ''}${open.length > 1 ? ` (one truck with PO ${pos})` : ''}${s.diffs.length ? ` (${s.diffs.join('; ')})` : ''}`), updated_at: at };
    await db.update(T_, { id: o.id }, patch); done.push({ ...o, ...patch });
  }
  // one notice per PO in the portal; one email for the truck
  for (let i = 0; i < done.length; i++) await announce(db, i === 0 ? config : null, done[i], 'shipped', done.length > 1 ? done : null).catch((e) => console.error('Outbound shipped notice failed:', e.message));
  return done;
}
/** Photo paths of o that another order still uses (one truck shares its truck photo and BOL) — keep those files. */
async function sharedPaths(db, o) {
  if (!truckKey(o)) return new Set();
  const others = (await all(db)).filter((x) => x.id !== o.id && truckKey(x) === truckKey(o));
  return new Set(others.flatMap(photoPaths).concat(others.map((x) => x.bol_file?.path).filter(Boolean)));
}

/** Admin: start the shipment over — pallets, photos, BOL and loading cleared; order lines and labels kept. */
async function resetShipment(db, o, by = '') {
  const keep = await sharedPaths(db, o); const paths = photoPaths(o).filter((x) => !keep.has(x));
  await db.update(T_, { id: o.id }, { status: 'planned', pallets: [], load: {}, spot: null, ready_at: null, ready_by: null, started_at: null, started_by: null, shipped_at: null, shipped_by: null, result: null, log: log(o, by, 'Reset — pallets, photos and loading cleared'), updated_at: now() });
  await Promise.resolve(db.docs.remove(paths)).catch(() => null);
  return paths.length;
}

const tm = (v) => (v ? new Date(v).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }) : '');
const took = (a, b) => { const m = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60000)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
const nameOf = (o) => [o.customer, o.po_no ? `PO ${o.po_no}` : '', o.so_no].filter(Boolean).join(' · ') || 'Order';
/** Pallets started (bell + Telegram) / truck left (bell + Telegram + email to the owners and Jess). */
async function announce(db, config, o, phase, truck = null) {
  const P = require('./placement'); const link = `/admin/outbound/${o.id}`; const s = summary(o);
  if (phase === 'ready') {
    await P.notify(db, { kind: 'outbound', ref: o.id, link, action: false, icon: '✅', title: `${nameOf(o)} — ready${o.spot ? ` at ${o.spot}` : ''}`,
      body: `${s.pallets} pallet${s.pallets === 1 ? '' : 's'} · ${s.got} cartons${o.ready_by ? ` · ${o.ready_by}` : ''}${o.pickup_date ? ` · pick-up ${o.pickup_date}${o.pickup_time ? ` ${o.pickup_time}` : ''}` : ''}${s.diffs.length ? `\n⚠ ${s.diffs.join('; ')}` : ''}` });
    return;
  }
  if (phase === 'start') {
    await P.notify(db, { kind: 'outbound', ref: o.id, link, action: false, icon: '📦', title: `${nameOf(o)} — building pallets`,
      body: `${tm(o.started_at)}${o.started_by ? ` by ${o.started_by}` : ''} · ${s.need} cartons to ship${o.pickup_date ? ` · pick-up ${o.pickup_date}${o.pickup_time ? ` ${o.pickup_time}` : ''}` : ''}` });
    return;
  }
  const title = `${nameOf(o)} — shipped${s.diffs.length ? ', different from the routing' : ''}`;
  const facts = `${s.pallets} pallet${s.pallets === 1 ? '' : 's'} · ${s.got} cartons${s.lb ? ` · ${s.lb} lb` : ''}${o.load?.trailer ? ` · trailer ${o.load.trailer}` : ''}${o.shipped_by ? ` · ${o.shipped_by}` : ''}`
    + `\nRouting plan: ${s.plan.ctns || '—'} ctns · ${s.plan.plt || '—'} plt · ${s.plan.lb || '—'} lb${s.diffs.length ? ` — ${s.diffs.join('; ')}` : ' ✓'}`
    + (o.started_at ? `\nPallets ${tm(o.started_at)} → truck left ${tm(o.shipped_at)} (${took(o.started_at, o.shipped_at)})` : '');
  await P.notify(db, { kind: 'outbound', ref: o.id, link, icon: s.diffs.length ? '⚠️' : '🚛', title, body: facts, action: !!s.diffs.length });
  if (!config) return;
  try {
    const { sendEmail, layout, esc } = require('./email');
    const to = [...new Set([...require('./projects').ownerEmails(), 'jess@lulyboo.com'])];
    const m = shippedEmail(o, truck);
    await sendEmail(config, { to, subject: m.subject, text: m.text, html: m.html });
  } catch (e) { console.error('Outbound shipped email failed:', e.message); }
}

/** The "truck shipped" email to the owners + Jess: date, load and customer up top, one row per PO against the routing. */
function shippedEmail(o, truck = null) {
  const { layout, esc } = require('./email');
  const base = (process.env.PUBLIC_URL || 'https://lulyboo.space').replace(/\/$/, '');
  const os = truck && truck.length ? truck : [o]; const many = os.length > 1;
  const rows = os.map((x) => ({ x, s: summary(x) })); const off = rows.some((r) => r.s.diffs.length);
  const at = o.shipped_at || new Date().toISOString();
  const dayTxt = new Date(at).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: 'numeric' });
  const tot = rows.reduce((a, r) => ({ plt: a.plt + r.s.pallets, ctns: a.ctns + r.s.got, lb: a.lb + (r.s.lb || 0) }), { plt: 0, ctns: 0, lb: 0 });
  const fN = (n) => Number(n || 0).toLocaleString('en-US');
  const cust = o.customer || 'Customer';
  const subject = `${off ? '⚠ ' : ''}${cust} · Load ${o.load_no || '—'} shipped ${dayTxt}${many ? ` · ${os.length} POs` : ` · PO ${o.po_no || o.so_no || ''}`}${off ? ' — different from the routing' : ''}`;
  const link = (x) => `${base}/admin/outbound/${x.id}`;
  const open = many && truckKey(o) ? `${base}/admin/outbound/truck/${encodeURIComponent(truckKey(o))}` : link(o);
  // text version
  const text = [`${cust} — truck shipped ${dayTxt} ${tm(at)}`, `Load ${o.load_no || '—'}${o.bol_no ? ` · BOL ${o.bol_no}` : ''}${o.load?.trailer ? ` · trailer ${o.load.trailer}` : ''}${o.shipped_by ? ` · loaded by ${o.shipped_by}` : ''}`,
    off ? 'Different from the routing — check the rows marked ⚠.' : 'Everything matches the routing ✓', '',
    ...rows.map(({ x, s }) => `PO ${x.po_no || x.so_no}: ${s.pallets} plt · ${fN(s.got)} ctns${s.lb ? ` · ${fN(s.lb)} lb` : ''} | routing ${s.plan.plt || '—'} plt · ${fN(s.plan.ctns)} ctns${s.diffs.length ? ` ⚠ ${s.diffs.join('; ')}` : ' ✓'}\n${link(x)}`),
    '', `Total: ${tot.plt} plt · ${fN(tot.ctns)} ctns${tot.lb ? ` · ${fN(tot.lb)} lb` : ''}`, '', `Photos and the signed BOL: ${open}`].join('\n');
  // html
  const F = "font-size:11px;line-height:16px;letter-spacing:.06em;text-transform:uppercase;color:#858990;";
  const fact = (k, v) => `<td style="padding:12px 14px;vertical-align:top;width:33%;"><div style="${F}">${k}</div><div style="margin-top:3px;font-size:16px;line-height:22px;font-weight:700;color:#292c30;">${v}</div></td>`;
  const sub = [o.bol_no ? `BOL ${esc(o.bol_no)}` : '', o.load?.trailer ? `Trailer ${esc(o.load.trailer)}` : '', o.load?.seal ? `Seal ${esc(o.load.seal)}` : '', o.shipped_by ? `Loaded by ${esc(o.shipped_by)}` : ''].filter(Boolean).join(' &nbsp;·&nbsp; ');
  const badge = off ? `<span style="display:inline-block;padding:5px 11px;border-radius:999px;background:#fff1df;color:#8a4a00;font-size:13px;font-weight:700;">⚠ Different from the routing</span>`
    : `<span style="display:inline-block;padding:5px 11px;border-radius:999px;background:#e8f5ec;color:#1f6b43;font-size:13px;font-weight:700;">✓ Matches the routing</span>`;
  const th = (t, al = 'left') => `<th align="${al}" style="padding:9px 10px;${F}border-bottom:1px solid #e8e9eb;font-weight:400;">${t}</th>`;
  const row = ({ x, s }) => { const bad = s.diffs.length;
    return `<tr><td style="padding:11px 10px;border-bottom:1px solid #f0f1f2;vertical-align:top;"><a href="${esc(link(x))}" style="color:#c0564a;font-weight:700;font-size:15px;text-decoration:none;">PO ${esc(x.po_no || x.so_no || '')}</a>${x.so_no && x.po_no ? `<div style="font-size:12px;color:#858990;">${esc(x.so_no)}</div>` : ''}</td>
<td align="right" style="padding:11px 10px;border-bottom:1px solid #f0f1f2;vertical-align:top;font-size:14px;white-space:nowrap;"><b>${s.pallets}</b> plt · <b>${fN(s.got)}</b> ctns${s.lb ? `<div style="font-size:12px;color:#858990;">${fN(s.lb)} lb</div>` : ''}</td>
<td align="right" style="padding:11px 10px;border-bottom:1px solid #f0f1f2;vertical-align:top;font-size:14px;color:#62676e;white-space:nowrap;">${s.plan.plt || '—'} plt · ${fN(s.plan.ctns)} ctns</td>
<td align="center" style="padding:11px 6px;border-bottom:1px solid #f0f1f2;vertical-align:top;font-size:15px;color:${bad ? '#b45d00' : '#1f6b43'};">${bad ? '⚠' : '✓'}</td></tr>${bad ? `<tr><td colspan="4" style="padding:0 10px 11px;border-bottom:1px solid #f0f1f2;"><div style="padding:7px 10px;background:#fff7ea;border-radius:6px;font-size:13px;color:#8a4a00;">${esc(s.diffs.join(' · '))}</div></td></tr>` : ''}`; };
  const html = layout({ english: true, label: 'OUTBOUND · TRUCK SHIPPED', foot: 'Lulyboo · Outbound shipments — sent when the warehouse closes a truck with the signed BOL.', preheader: `${cust} · Load ${o.load_no || '—'} · ${dayTxt} · ${tot.plt} plt · ${fN(tot.ctns)} ctns`,
    body: `<tr><td style="padding:28px 0 0;"><div style="font-size:13px;color:#858990;">${esc(dayTxt)} · ${esc(tm(at))}</div>
<h1 style="margin:4px 0 10px;font-size:26px;line-height:33px;font-weight:700;">${esc(cust)} — truck shipped</h1>${badge}</td></tr>
<tr><td style="padding:20px 0 0;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f7f7f5;border:1px solid #ebebe7;border-radius:8px;"><tr>
${fact('Shipped', esc(dayTxt))}${fact('Load #', esc(o.load_no || '—'))}${fact('Customer', esc(cust))}</tr>
${sub ? `<tr><td colspan="3" style="padding:0 14px 12px;font-size:13px;color:#62676e;">${sub}</td></tr>` : ''}</table></td></tr>
<tr><td style="padding:22px 0 0;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
<tr>${th(many ? `${os.length} POs` : 'PO')}${th('Shipped', 'right')}${th('Routing', 'right')}${th('', 'center')}</tr>
${rows.map(row).join('')}
${many ? `<tr><td style="padding:11px 10px;font-size:14px;font-weight:700;">Total</td><td align="right" style="padding:11px 10px;font-size:14px;white-space:nowrap;"><b>${tot.plt}</b> plt · <b>${fN(tot.ctns)}</b> ctns${tot.lb ? `<div style="font-size:12px;color:#858990;">${fN(tot.lb)} lb</div>` : ''}</td><td align="right" style="padding:11px 10px;font-size:14px;color:#62676e;white-space:nowrap;">${rows.reduce((a, r) => a + (r.s.plan.plt || 0), 0)} plt · ${fN(rows.reduce((a, r) => a + (r.s.plan.ctns || 0), 0))} ctns</td><td></td></tr>` : ''}
</table></td></tr>
<tr><td style="padding:24px 0 30px;"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" bgcolor="#de7367" style="border-radius:6px;">
<a href="${esc(open)}" target="_blank" style="display:inline-block;padding:13px 22px;border-radius:6px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;">Open ${many ? 'the truck' : 'the order'} — photos &amp; signed BOL</a></td></tr></table></td></tr>` });
  return { subject, text, html };
}

/** 4×6 pallet labels: one per pallet (built, or the routed count before they're built). */
/** 4×6 pallet labels. Built pallets get their real cartons; not built yet = a draft (cartons written by hand).
 *  only: just that pallet number · next: the pallet being built now, from the counts typed in the popup ({ lineId: ctns }). */
function labelsPdf(o, { only = null, next = null } = {}) {
  const PDF = require('./pdf'); const d = PDF.doc({ w: 288, h: 432 }); const s = summary(o);
  const nx = (o.pallets || []).length + 1; const items = next ? Object.entries(next).map(([line, c]) => ({ line, ctns: n0(c) })).filter((x) => x.ctns > 0) : null;
  const pals = [...(o.pallets || []), ...(items?.length ? [{ n: nx, items, ctns: items.reduce((a, x) => a + x.ctns, 0) }] : [])];
  const N = Math.max(pals.length, n0(o.plan_plt), 1);
  const nums = only ? [n0(only)].filter((n) => n >= 1 && n <= N) : items?.length ? [nx] : Array.from({ length: N }, (_, k) => k + 1);
  nums.forEach((i, k) => {
    if (k) d.page();
    const p = pals.find((x) => x.n === i);
    d.rect(14, 14, 260, 404, { fill: '#ffffff', stroke: '#000000' });
    d.text(24, 26, 'SHIP TO', { size: 8, color: '#555555' });
    d.text(24, 38, PDF.fit(String(o.customer || '').toUpperCase(), 240, 24, true), { size: 24, bold: true });
    d.line(14, 76, 274, 76, { color: '#000000', width: 1 });
    d.text(24, 86, 'PO', { size: 8, color: '#555555' }); d.text(24, 98, PDF.fit(o.po_no || '—', 240, 22, true), { size: 22, bold: true });
    d.text(24, 132, 'SO', { size: 8, color: '#555555' }); d.text(24, 144, PDF.fit(o.so_no || '—', 240, 13), { size: 13 });
    d.line(14, 168, 274, 168, { color: '#000000', width: 1 });
    d.text(14, 182, 'PALLET', { size: 10, bold: true, align: 'center', width: 260 });
    d.text(14, 198, `${i} OF ${N}`, { size: 54, bold: true, align: 'center', width: 260 });
    d.line(14, 266, 274, 266, { color: '#000000', width: 1 });
    const items = p ? p.items.map((x) => { const l = (o.lines || []).find((y) => y.id === x.line) || {}; return `${l.sku || l.name || ''}  ·  ${x.ctns} ctns`; }) : (o.lines || []).map((l) => l.sku || l.name || '');
    d.text(24, 276, p ? `${(p.items || []).length > 1 ? 'MIXED · ' : ''}CARTONS ON THIS PALLET: ${p.ctns}` : 'CARTONS: ______', { size: 11, bold: true });
    items.slice(0, 5).forEach((t, k) => d.text(24, 294 + k * 14, PDF.fit(t, 240, 10), { size: 10 }));
    d.line(14, 368, 274, 368, { color: '#000000', width: 1 });
    d.text(24, 376, PDF.fit(`Load ${o.load_no || '—'}${o.routing ? `   ·   ${o.routing}` : ''}`, 240, 9), { size: 9 });
    d.text(24, 392, PDF.fit(`Pick-up ${o.pickup_date || '—'}${o.carrier ? `   ·   ${o.carrier}` : ''}   ·   From: Lulyboo`, 240, 8), { size: 8, color: '#555555' });
    if (!p) d.text(14, 404, 'DRAFT — replace with the final label once the pallet is built', { size: 6.5, color: '#777777', align: 'center', width: 260 });
  });
  return d.end();
}

/** Shipment report (Letter, one page): what left, against the routing plan, item by item and pallet by pallet. */
async function reportPdf(db, o) {
  const PDF = require('./pdf'); const PL = require('./planning'); const d = PDF.doc(); const s = summary(o); const ld = o.load || {};
  const day = (v) => (v ? PL.short(new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })) : '');
  const when = (v) => (v ? `${day(v)} ${tm(v)}` : '-');
  const G = '#777777'; const OKC = '#1d7a46'; const BAD = '#b4561b'; const X0 = 40; const X1 = 572;
  const lineOf = (id) => (o.lines || []).find((l) => l.id === id) || {};
  const foot = () => d.text(X0, 760, PDF.fit(`Lulyboo · Shipment report · ${o.customer || ''} PO ${o.po_no || ''} · ${o.so_no || ''} · made ${when(now())}`, 532, 7), { size: 7, color: G });
  let y = 0; const need = (h) => { if (y + h > 740) { foot(); d.page(); y = 44; return true; } return false; };
  // head
  d.text(X0, 40, 'SHIPMENT REPORT', { size: 18, bold: true });
  d.rect(X1 - 150, 36, 150, 22, { fill: s.diffs.length ? '#fbeee4' : '#e6f3ea' });
  d.text(X1 - 150, 42, o.status === 'shipped' ? `SHIPPED · ${when(o.shipped_at)}` : (STATUS[o.status] || o.status || '').toUpperCase(), { size: 9, bold: true, color: s.diffs.length ? BAD : OKC, align: 'center', width: 150 });
  d.text(X0, 68, PDF.fit(`${o.customer || 'Order'}${o.po_no ? `  ·  PO ${o.po_no}` : ''}`, 532, 14, true), { size: 14, bold: true });
  d.text(X0, 88, PDF.fit([o.so_no && `SO ${o.so_no}`, o.load_no && `Load ${o.load_no}`, o.routing].filter(Boolean).join('   ·   '), 532, 10), { size: 10, color: '#444444' });
  // against the routing plan
  y = 112; const bw = (X1 - X0 - 18) / 4;
  const box = (i, label, val, plan, ok) => { const x = X0 + i * (bw + 6); d.rect(x, y, bw, 52, { fill: '#f6f3f0' });
    d.text(x + 10, y + 8, label, { size: 8, bold: true, color: G }); d.text(x + 10, y + 20, val, { size: 17, bold: true });
    if (plan) d.text(x + 10, y + 40, plan, { size: 8, bold: ok === false, color: ok === false ? BAD : ok ? OKC : G }); };
  const okc = s.plan.ctns ? s.got === s.plan.ctns : null; const okp = s.plan.plt ? s.pallets === s.plan.plt : null; const okw = s.plan.lb && s.lb ? Math.abs(s.lb - s.plan.lb) <= Math.max(25, s.plan.lb * 0.05) : null;
  box(0, 'CARTONS', String(s.got), s.plan.ctns ? `routed ${s.plan.ctns}  ${okc ? 'OK' : 'DIFFERENT'}` : '', okc);
  box(1, 'PALLETS', String(s.pallets), s.plan.plt ? `routed ${s.plan.plt}  ${okp ? 'OK' : 'DIFFERENT'}` : '', okp);
  box(2, 'WEIGHT', s.lb ? `${s.lb.toLocaleString('en-US')} lb` : '-', s.plan.lb ? `routed ${s.plan.lb.toLocaleString('en-US')} lb  ${okw === false ? 'DIFFERENT' : okw ? 'OK' : ''}` : '', okw);
  box(3, 'LOADING TIME', o.started_at && o.shipped_at ? took(o.started_at, o.shipped_at) : '-', o.started_at ? `${tm(o.started_at)} - ${tm(o.shipped_at)}` : '', null);
  y += 64;
  if (s.diffs.length) { d.text(X0, y, PDF.fit(`Different from the routing plan: ${s.diffs.join('; ')}`, 532, 9, true), { size: 9, bold: true, color: BAD }); y += 16; }
  // details
  const kv = [['Pick-up', [o.pickup_date && PL.short(o.pickup_date), o.pickup_time].filter(Boolean).join(' ') || '-'], ['Shipped', when(o.shipped_at)], ['Trailer', ld.trailer || '-'], ['Seal', ld.seal || '-'],
    ['Carrier', o.carrier || '-'], ['Shipped by', o.shipped_by || '-'], ['Pallet labels', o.labels_at ? `printed ${day(o.labels_at)}` : 'not marked printed'], ['Ready', o.ready_at ? `${when(o.ready_at)}${o.spot ? ` · ${o.spot}` : ''}` : '-']];
  const kvs = kv.filter(([, v]) => v !== '-'); kv.length = 0; kv.push(...kvs);
  y += 4; kv.forEach(([k, v], i) => { const x = i % 2 ? 310 : X0; const yy = y + Math.floor(i / 2) * 16; d.text(x, yy, k, { size: 9, color: G }); d.text(x + 74, yy, PDF.fit(v, 180, 9, true), { size: 9, bold: true }); });
  y += Math.ceil(kv.length / 2) * 16 + 14;
  // items
  const th = (cols) => { d.rect(X0 - 4, y - 4, X1 - X0 + 8, 17, { fill: '#efe9e4' }); cols.forEach(([t, x]) => d.text(x, y, t, { size: 8, bold: true })); y += 18; };
  const R = (t, x, yy, o2 = {}) => d.text(x - d.width(String(t), o2.size || 9, o2.bold), yy, String(t), { size: 9, ...o2 });
  d.text(X0, y, 'ITEMS', { size: 10, bold: true }); y += 16;
  th([['SKU', X0], ['ITEM', 140]]); R('PCS', 400, y - 18, { size: 8, bold: true }); R('ROUTED', 455, y - 18, { size: 8, bold: true }); R('SHIPPED', 515, y - 18, { size: 8, bold: true }); R('DIFF', X1, y - 18, { size: 8, bold: true });
  for (const l of s.lines) { need(20);
    d.text(X0, y, PDF.fit(l.sku || '', 96, 9, true), { size: 9, bold: true }); d.text(140, y, PDF.fit(l.name || '', 210, 9), { size: 9 });
    R(n0(l.qty).toLocaleString('en-US'), 400, y); R(l.need, 455, y); R(l.got, 515, y, { bold: true }); const df = l.got - l.need; R(df ? `${df > 0 ? '+' : ''}${df}` : 'OK', X1, y, { bold: !!df, color: df ? BAD : OKC });
    d.line(X0 - 4, y + 14, X1 + 4, y + 14); y += 20; }
  R(s.need, 455, y, { bold: true }); R(s.got, 515, y, { bold: true }); d.text(X0, y, 'TOTAL', { size: 9, bold: true }); y += 26;
  // pallets
  need(60); d.text(X0, y, 'PALLETS', { size: 10, bold: true }); y += 16;
  th([['#', X0], ['ON THE PALLET', 70]]); R('CTNS', 360, y - 18, { size: 8, bold: true }); R('LB', 400, y - 18, { size: 8, bold: true }); d.text(418, y - 18, 'BUILT', { size: 8, bold: true }); d.text(510, y - 18, 'LOADED', { size: 8, bold: true });
  for (const p of o.pallets || []) { need(20);
    d.text(X0, y, `#${p.n}`, { size: 9, bold: true }); d.text(70, y, PDF.fit((p.items || []).map((it) => `${lineOf(it.line).sku || lineOf(it.line).name || ''} × ${it.ctns}`).join(',  '), 270, 9), { size: 9 });
    R(p.ctns, 360, y, { bold: true }); R(p.lb ? n0(p.lb) : '-', 400, y); d.text(418, y, PDF.fit(`${when(p.at)}${p.by ? ` · ${String(p.by).split(' ')[0]}` : ''}`, 88, 8), { size: 8, color: '#444444' });
    d.text(510, y, p.loaded ? (p.loaded_at ? tm(p.loaded_at) : 'yes') : 'NO', { size: 8, bold: !p.loaded, color: p.loaded ? OKC : BAD });
    d.line(X0 - 4, y + 14, X1 + 4, y + 14); y += 20; }
  if (ld.note) { y += 6; need(30); d.text(X0, y, PDF.fit(`Note from the warehouse: ${ld.note}`, 532, 9), { size: 9, color: '#8a4b14' }); y += 16; }
  // history
  const hist = (o.log || []).slice(-12); if (hist.length) { y += 10; need(40); d.text(X0, y, 'HISTORY', { size: 10, bold: true }); y += 16;
    for (const h of hist) { need(14); d.text(X0, y, when(h.at), { size: 8, color: G }); d.text(130, y, PDF.fit(`${h.text}${h.by ? ` · ${h.by}` : ''}`, 440, 8), { size: 8 }); y += 13; } }
  foot();
  return d.end();
}

/** AI: read orders from a screenshot / PDF / pasted text of the order system. */
async function extract({ text = '', file = null }) {
  const AI = require('./ai'); const str = { type: 'string' }; const int = { type: 'integer' };
  const tool = { name: 'record_orders', description: 'Record every customer order (sales order) in the input.',
    input_schema: { type: 'object', properties: { orders: { type: 'array', items: { type: 'object', properties: {
      customer: { type: 'string', description: 'The retail customer, e.g. Burlington, Ross, TJ Maxx' }, so_no: { type: 'string', description: 'Sales order no., e.g. S-ORD134310' }, po_no: { type: 'string', description: "The customer's PO no." },
      order_date: { type: 'string', description: 'YYYY-MM-DD' }, ship_date: { type: 'string', description: 'Requested ship date YYYY-MM-DD' },
      pickup_date: { type: 'string', description: 'Pickup date YYYY-MM-DD' }, pickup_time: str,
      routing: { type: 'string', description: 'Routing no., e.g. "RTS ID: 42640977"' }, load_no: { type: 'string', description: 'Carrier load no., e.g. CS0001158524' }, carrier: str,
      notes: { type: 'string', description: 'The notes exactly as written (e.g. "50b, 3p, 900lbs DFSU7357159")' },
      plan_ctns: { type: 'integer', description: 'Cartons/boxes in the routing (e.g. 50 from "50b")' }, plan_plt: { type: 'integer', description: 'Pallets (e.g. 3 from "3p")' }, plan_lb: { type: 'integer', description: 'Weight in lb' },
      trailer: { type: 'string', description: 'Trailer / container no. if written (4 letters + 6-7 digits)' },
      labels_made: { type: 'boolean', description: 'true when the order shows its labels are done (e.g. "Pallet Labels Made" / "Box Labels Made")' },
      lines: { type: 'array', items: { type: 'object', properties: { sku: str, name: { type: 'string', description: 'Item description' }, qty: { type: 'integer', description: 'Quantity in pieces' } }, required: ['qty'] } },
    }, required: ['lines'] } } }, required: ['orders'] } };
  const content = [];
  if (file) { const data = file.buffer.toString('base64'); content.push(file.type === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } } : { type: 'image', source: { type: 'base64', media_type: file.type || 'image/png', data } }); }
  content.push({ type: 'text', text: `Read the customer orders to ship from our warehouse.${text ? `\n\n${String(text).slice(0, 30000)}` : ''}` });
  const { result } = await AI.callTool({ tool, content, maxTokens: 8000, system: 'You read sales orders from an order-management system (screenshots, PDFs, pasted rows) for a US importer that ships to retailers. Copy numbers and IDs exactly. Prices are not needed. Dates as YYYY-MM-DD (the year is 2026 unless written). Never invent values.' });
  return result.orders || [];
}

/** AI: read a bill of lading (photo or PDF) — its number, carrier, the carrier load # and every customer order line,
 *  with the handwritten corrections the warehouse made on it. */
async function readBol(file) {
  const AI = require('./ai'); const str = { type: 'string' }; const int = { type: 'integer' };
  const tool = { name: 'record_bol', description: 'Record what the bill of lading says.',
    input_schema: { type: 'object', properties: {
      bol_no: { type: 'string', description: 'Bill of Lading Number exactly as printed, e.g. 385509301BUR' },
      date: { type: 'string', description: 'BOL date YYYY-MM-DD' }, carrier: { type: 'string', description: 'Carrier name' }, freight_terms: { type: 'string', description: 'Prepaid / Collect / 3rd Party (the one marked)' },
      load_no: { type: 'string', description: 'Carrier load no. — often only in SPECIAL INSTRUCTIONS, e.g. CS0001158524' },
      ship_to: { type: 'string', description: 'Ship-to name, e.g. 512_CA' }, ship_to_city: { type: 'string', description: 'Ship-to city, state' },
      customer: { type: 'string', description: 'The retail customer if the BOL shows it (name, or a suffix of the BOL no. like BUR = Burlington, ROS = Ross, TJX = TJ Maxx)' },
      lines: { type: 'array', description: 'Every row of CUSTOMER ORDER INFORMATION, in order', items: { type: 'object', properties: {
        po: { type: 'string', description: 'Customer order number (PO), digits exactly' },
        pkgs: { type: 'integer', description: '# PKGS (cartons) — the handwritten number if the printed one is corrected by hand' }, weight_lb: int,
        pallets: { type: 'integer', description: 'Pallets for this order AFTER handwritten corrections (e.g. "2 PALLETS" crossed out and "1 PALLETS" written → 1)' },
        pallets_printed: { type: 'integer', description: 'The printed pallet count before any correction' },
        by_hand: { type: 'boolean', description: 'true when a number on this row was corrected by hand' },
        unsure: { type: 'boolean', description: 'true when the handwriting on this row is unclear and a person should check it' },
        note: { type: 'string', description: 'Only extra handwriting the numbers above do not already cover, a few words exactly as written (e.g. "75 units"). Leave it out for a plain crossed-out-and-replaced number.' } }, required: ['po'] } },
      total_pkgs: int, total_weight_lb: int,
      trailer_no: { type: 'string', description: 'Trailer number, exactly as written (often handwritten)' },
      seal_no: { type: 'string', description: 'Seal number(s), exactly as written' },
      signed: { type: 'boolean', description: 'true when the carrier / driver signature box is signed; false when it is clearly empty; leave out when you cannot tell' },
    }, required: ['lines'] } };
  const data = file.buffer.toString('base64');
  const content = [file.type === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } } : { type: 'image', source: { type: 'base64', media_type: /png/i.test(file.type || '') ? 'image/png' : 'image/jpeg', data } },
    { type: 'text', text: 'Read this bill of lading for a shipment leaving our warehouse. Copy numbers exactly. Read the handwriting: crossed-out numbers are replaced by the handwritten ones next to them.' }];
  const { result } = await AI.callTool({ tool, content, maxTokens: 4000, system: 'You read bills of lading (straight BOLs for US retail shipments). Copy IDs and numbers exactly; never invent a value — leave it out when you cannot read it, and mark the row unsure.' });
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : null);
  return { bol_no: String(result.bol_no || '').trim(), date: /^\d{4}-\d{2}-\d{2}$/.test(result.date || '') ? result.date : '', carrier: String(result.carrier || '').trim(), freight_terms: String(result.freight_terms || '').trim(),
    load_no: String(result.load_no || '').trim(), ship_to: String(result.ship_to || '').trim(), ship_to_city: String(result.ship_to_city || '').trim(), customer: String(result.customer || '').trim(),
    lines: (result.lines || []).filter((l) => String(l.po || '').trim()).map((l) => ({ po: String(l.po).replace(/\s+/g, ''), ctns: n(l.pkgs), plt: n(l.pallets), plt0: n(l.pallets_printed), lb: n(l.weight_lb), by_hand: !!l.by_hand, unsure: !!l.unsure, note: String(l.note || '').trim() })),
    total_ctns: n(result.total_pkgs), total_lb: n(result.total_weight_lb),
    trailer: String(result.trailer_no || '').trim().slice(0, 30), seal: String(result.seal_no || '').trim().slice(0, 40), signed: typeof result.signed === 'boolean' ? result.signed : null };
}
/** BOL suffix → customer (385509301BUR → Burlington). */
const BOL_CUST = { BUR: 'Burlington', ROS: 'Ross', TJX: 'TJ Maxx', TJM: 'TJ Maxx', MAR: 'Marshalls', HG: 'HomeGoods', HOM: 'HomeGoods', TAR: 'Target', WAL: 'Walmart' };
const custFromBol = (b) => { const m = String(b?.bol_no || '').toUpperCase().match(/[A-Z]{2,4}$/); return (m && BOL_CUST[m[0]]) || b?.customer || ''; };
const npo = (v) => String(v || '').replace(/\D+/g, '');
/** Each BOL line next to its order in the portal (by PO). */
function matchBol(list, scan) {
  return (scan.lines || []).map((l) => { const o = list.filter((x) => npo(x.po_no) && npo(x.po_no) === npo(l.po)).sort((a, b) => (a.status === 'shipped') - (b.status === 'shipped'))[0] || null; return { ...l, order: o }; });
}
/** Confirm a scanned BOL. The order itself is not changed: the BOL's cartons / pallets / lb are kept next to it (bol_plan)
 *  to compare with the order and with what was built. POs not in the portal are added (optional), all go on one truck
 *  (load #, BOL #, the BOL file); pick-up and carrier only fill what the order doesn't have. off: ids to take off that truck. */
async function applyBol(db, { lines = [], load_no = '', bol_no = '', pickup_date = '', pickup_time = '', carrier = '', customer = '', addNew = true, file = null, off = [], by = '' }) {
  const ln = String(load_no || '').trim(); if (!ln) throw new Error('Type the carrier load # of the truck');
  const list = await all(db); const on = []; const made = []; const skipped = []; const at = now();
  const bp = (l) => ({ bol_no: String(bol_no || '').trim() || null, ctns: l.ctns ?? null, plt: l.plt ?? null, lb: l.lb ?? null, at });
  for (const l of lines) {
    const o = list.find((x) => npo(x.po_no) && npo(x.po_no) === npo(l.po) && x.status !== 'shipped');
    if (!o) {
      if (list.some((x) => npo(x.po_no) === npo(l.po) && x.status === 'shipped')) { skipped.push(`PO ${l.po} (already shipped)`); continue; }
      if (!addNew) { skipped.push(`PO ${l.po} (not in the portal)`); continue; }
      const r = await create(db, { customer: customer || null, po_no: l.po, pickup_date, pickup_time, carrier, load_no: ln, plan_ctns: l.ctns, plan_plt: l.plt, plan_lb: l.lb },
        [{ sku: '', name: 'Items to add (from the BOL)', qty: 0, ctns: l.ctns || 0 }], by);
      await db.update(T_, { id: r.order.id }, { bol_plan: bp(l) }); made.push(r.order); on.push(r.order); continue;
    }
    // the order stays as it is — only empty pick-up / carrier are filled
    const patch = { bol_plan: bp(l) };
    if (!o.pickup_date && /^\d{4}-\d{2}-\d{2}$/.test(String(pickup_date))) patch.pickup_date = pickup_date;
    if (!o.pickup_time && String(pickup_time || '').trim()) patch.pickup_time = String(pickup_time).trim().slice(0, 20);
    if (!o.carrier && String(carrier || '').trim()) patch.carrier = String(carrier).trim().slice(0, 80);
    await db.update(T_, { id: o.id }, patch); Object.assign(o, patch); on.push(o);
  }
  if (!on.length) throw new Error('None of the POs on this BOL can go on the truck');
  const done = await putOnTruck(db, on, { load_no: ln, bol_no, bolRef: file, by });
  for (const id of [].concat(off).filter(Boolean)) { const o = list.find((x) => x.id === id); if (o && o.status !== 'shipped' && !on.some((x) => x.id === id)) await offTruck(db, (await get(db, id)), by); }
  return { orders: done, made, skipped, key: truckKey({ load_no: ln }) };
}
/** Order (routing plan) vs BOL: ["2 → 1 plt", …] where they differ. */
function bolDiff(o) {
  const b = o?.bol_plan; if (!b) return [];
  return [['plan_ctns', 'ctns', 'ctns'], ['plan_plt', 'plt', 'plt'], ['plan_lb', 'lb', 'lb']].filter(([k, x]) => b[x] != null && o[k] != null && Number(o[k]) !== Number(b[x])).map(([k, x, u]) => ({ field: x, order: Number(o[k]), bol: Number(b[x]), unit: u }));
}
/** Undo an earlier BOL scan that wrote the BOL's numbers over the order's routing plan ("Routing plan from the BOL …: 2 → 1 plt").
 *  The order gets its own numbers back; the BOL's numbers are kept next to it for the comparison. */
async function restorePlan(db, o, by = '') {
  const done = (o.log || []).some((x) => /^Routing plan restored/.test(x.text));
  const e = done ? null : [...(o.log || [])].reverse().find((x) => /^Routing plan from the BOL/.test(x.text)); if (!e) return null;
  const patch = {}; const bolp = { ...(o.bol_plan || {}) }; const key = { ctns: 'plan_ctns', plt: 'plan_plt', lb: 'plan_lb' };
  for (const m of e.text.matchAll(/(—|\d+) → (\d+) (ctns|plt|lb)/g)) { patch[key[m[3]]] = m[1] === '—' ? null : Number(m[1]); if (bolp[m[3]] == null) bolp[m[3]] = Number(m[2]); }
  if (!Object.keys(patch).length) return null;
  const bn = (e.text.match(/BOL (\S+):/) || [])[1]; if (bn && !bolp.bol_no) bolp.bol_no = bn;
  await db.update(T_, { id: o.id }, { ...patch, bol_plan: { at: now(), ...bolp }, log: log(o, by, 'Routing plan restored — the BOL numbers are kept only to compare'), updated_at: now() });
  return patch;
}
const needsRestore = (o) => (o.log || []).some((x) => /^Routing plan from the BOL/.test(x.text)) && !(o.log || []).some((x) => /^Routing plan restored/.test(x.text));

/**
 * Close orders the warehouse never handled in the portal (no pallets / photos): the signed BOL + the actual ship date.
 * One BOL can close every open PO of a truck. The AI reads the BOL and compares it with each order (PO on the BOL, cartons,
 * pallets, weight, load #, date, signed). Differences are kept as warnings (bol_check) — the order is shipped either way.
 */
/** Step 1 of closing with the signed BOL: keep the files (attachments) and let the AI read the BOL — nothing is shipped yet. */
async function readClose(db, orders, { files = [], read = readBol }) {
  const open = orders.filter((o) => o.status !== 'shipped'); if (!open.length) throw new Error('Already shipped');
  if (!files.length) throw new Error('Attach the signed BOL (PDF or photos)');
  const papers = await store(db, open[0].id, files, 'bol');
  let scan = null; let readErr = '';
  try { const f = files.find((x) => /pdf/i.test(x.type || '')) || files[0]; scan = await read(f); } catch (e) { readErr = e.message || 'could not read it'; }
  return { papers, scan, readErr, owner: open[0].id };
}
/** What closing would record for each order — shown in the check popup before anything changes. */
const previewClose = (orders, { scan = null, readErr = '', date = '' }) => orders.filter((o) => o.status !== 'shipped').map((o) => { const c = checkOne(o, scan, date, readErr); return { o, ...c, real: c.warn.length - 1 }; });
function checkOne(o, scan, date, readErr) {
    const s = summary(o); const bl = scan ? (scan.lines || []).find((l) => npo(l.po) && npo(l.po) === npo(o.po_no)) || null : null;
    const rows = []; const warn = [];
    const cmp = (k, label, plan, got, tol = 0) => { const d = plan != null && got != null ? got - plan : null; const ok = d == null ? null : Math.abs(d) <= tol;
      rows.push({ k, label, plan, got, ok, d }); if (ok === false) warn.push(`${label}: BOL ${got}, ${k === 'lb' ? 'plan' : 'routed'} ${plan}`); };
    if (scan) {
      rows.push({ k: 'po', label: 'PO on BOL', plan: o.po_no || '—', got: bl ? bl.po : null, ok: !!bl }); if (!bl) warn.push(`PO ${o.po_no || '—'} is not on the BOL`);
      if (bl) { cmp('ctns', 'Cartons', s.plan.ctns || null, bl.ctns); cmp('plt', 'Pallets', s.plan.plt || null, bl.plt);
        cmp('lb', 'Weight (lb)', s.plan.lb || null, bl.lb, Math.max(25, Math.round((s.plan.lb || 0) * 0.05)));
        if (bl.unsure) warn.push('Handwriting on this PO\'s BOL row is unclear — check the BOL'); if (bl.note) warn.push(`Handwritten on the BOL: “${bl.note}”`); }
      const lno = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      // IDs: compared when the order has one; filled from the BOL when it doesn't
      const idRow = (k, label, mine, theirs, eq = (a, b) => lno(a) === lno(b)) => { if (!mine && !theirs) return;
        const ok = mine && theirs ? eq(mine, theirs) : null; rows.push({ k, label, plan: mine || '—', got: theirs || null, ok, filled: !mine && !!theirs });
        if (ok === false) warn.push(`${label} on the BOL is ${theirs}, the order has ${mine}`); };
      idRow('load', 'Load #', o.load_no, scan.load_no); idRow('bol', 'BOL #', o.bol_no, scan.bol_no);
      const cw = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !['inc', 'llc', 'the', 'stores', 'store', 'corp', 'company', 'co'].includes(w));
      const sameName = (a, b) => { const x = cw(a), y = cw(b); return !x.length || !y.length || x.some((w) => y.includes(w)); };
      idRow('carrier', 'Carrier', o.carrier, scan.carrier, sameName);
      idRow('customer', 'Customer', o.customer, custFromBol(scan), sameName);
      if (scan.ship_to || scan.ship_to_city) rows.push({ k: 'shipto', label: 'Ship to', plan: '', got: [scan.ship_to, scan.ship_to_city].filter(Boolean).join(' · '), ok: null });
      if (scan.trailer || scan.seal) rows.push({ k: 'trl', label: 'Trailer / seal', plan: [o.load?.trailer || o.trailer, o.load?.seal].filter(Boolean).join(' / ') || '—', got: [scan.trailer, scan.seal].filter(Boolean).join(' / '), ok: null });
      if (scan.signed !== null) { rows.push({ k: 'signed', label: 'Signed by the driver', plan: '', got: scan.signed ? 'yes' : 'no', ok: scan.signed }); if (!scan.signed) warn.push('The BOL does not look signed by the driver'); }
      if (scan.date) { const ok = scan.date === date; rows.push({ k: 'date', label: 'Ship date', plan: date, got: scan.date, ok }); if (!ok) warn.push(`BOL date ${scan.date}, ship date entered ${date}`); }
    } else warn.push(`The BOL couldn't be read (${readErr || 'no AI'}) — check it by hand`);
    warn.push('Closed without warehouse records — no pallet photos or counts');
    return { rows, warn, bl, s };
}
/** Step 2: close every open order with the BOL that was read (or read it now when called in one go). The signed BOL is kept as the order's BOL attachment. */
async function closeWithBol(db, orders, { files = [], prepared = null, date = '', note = '', by = '', config = null, read = readBol }) {
  const open = orders.filter((o) => o.status !== 'shipped'); if (!open.length) throw new Error('Already shipped');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('Enter the actual ship date');
  if (!prepared && !files.length) throw new Error('Attach the signed BOL (PDF or photos)');
  const { papers, scan, readErr } = prepared || await readClose(db, open, { files, read });
  const at = now(); const shippedAt = `${date}T20:00:00.000Z`;   // about noon in Los Angeles that day
  const out = [];
  for (const o of open) {
    const { rows, warn, bl, s } = checkOne(o, scan, date, readErr);
    const check = { at, by, date, note: String(note || '').trim().slice(0, 500), rows, warnings: warn, real: warn.length - 1, bol_no: scan?.bol_no || '', carrier: scan?.carrier || '', checked: false,
      bol_row: bl ? { po: bl.po, ctns: bl.ctns, plt: bl.plt, plt0: bl.plt0, lb: bl.lb, by_hand: bl.by_hand, note: bl.note || '' } : null, read: !!scan };
    const result = { ctns: bl?.ctns ?? s.plan.ctns ?? null, plt: bl?.plt ?? s.plan.plt ?? null, lb: bl?.lb ?? s.plan.lb ?? null, from_bol: true, diffs: warn.slice(0, -1) };
    const patch = { status: 'shipped', shipped_at: shippedAt, shipped_by: by, result, bol_check: check,
      bol_file: papers[0] || o.bol_file || null,
      load: { ...(o.load || {}), papers: [...(o.load?.papers || []), ...(o.bol_file && papers[0] && o.bol_file.path !== papers[0].path && !(o.load?.papers || []).some((f) => f.path === o.bol_file.path) ? [{ ...o.bol_file, name: `Office BOL · ${o.bol_file.name || ''}` }] : []), ...papers], note: check.note || o.load?.note || null, trailer: o.load?.trailer || scan?.trailer || o.trailer || '', seal: o.load?.seal || scan?.seal || '' },
      // carrier, BOL # and load # from the BOL fill what the order doesn't have (a different value stays and is a warning)
      ...(scan?.bol_no && !o.bol_no ? { bol_no: scan.bol_no } : {}), ...(scan?.carrier && !o.carrier ? { carrier: scan.carrier } : {}), ...(scan?.load_no && !o.load_no ? { load_no: scan.load_no } : {}),
      ...(scan?.trailer && !o.trailer ? { trailer: scan.trailer } : {}),
      log: log(o, by, `Closed without warehouse records — signed BOL, ship date ${date}${check.real ? ` · BOL check: ${check.real} warning${check.real === 1 ? '' : 's'}` : ' · BOL check OK'}${check.note ? ` · ${check.note}` : ''}`), updated_at: at };
    await db.update(T_, { id: o.id }, patch); out.push({ ...o, ...patch });
  }
  const bad = out.filter((o) => o.bol_check.real);
  if (bad.length) await require('./placement').notify(db, { kind: 'outbound', ref: bad[0].id, link: `/admin/outbound/${bad[0].id}`, icon: '🚚',
    title: `BOL check: ${bad.map((o) => `PO ${o.po_no || o.so_no || ''}`).join(', ')} — ${bad.reduce((a, o) => a + o.bol_check.real, 0)} warning(s)`, body: bad.flatMap((o) => o.bol_check.warnings.slice(0, -1)).slice(0, 4).join(' · ') }).catch(() => null);
  else await require('./placement').notify(db, { kind: 'outbound', ref: out[0].id, link: `/admin/outbound/${out[0].id}`, action: false, icon: '🚚',
    title: `${out.map((o) => `PO ${o.po_no || o.so_no || ''}`).join(', ')} — closed with the signed BOL, ship date ${date}`, body: 'BOL matches the orders.' }).catch(() => null);
  return out;
}
async function bolChecked(db, o, by = '') {
  if (!o.bol_check) throw new Error('No BOL check');
  await db.update(T_, { id: o.id }, { bol_check: { ...o.bol_check, checked: true, checked_by: by, checked_at: now() }, log: log(o, by, 'BOL check marked checked'), updated_at: now() });
}
const bolWarn = (o) => (o.bol_check && !o.bol_check.checked ? o.bol_check.real || 0 : 0);

module.exports = { snapAdd, snapRemove, SNAP, shippedEmail, poSpot, spotOf, lineGaps, complete, autoReady, sweepReady, reportShort, decideShort, shortOpen, shortText, SHORT_WHY, closeWithBol, readClose, previewClose, bolChecked, bolWarn, bolDiff, restorePlan, needsRestore, readBol, custFromBol, matchBol, applyBol, npo, truckKey, truckOf, trucks, truckSum, putOnTruck, offTruck, shipTruck, sharedPaths, photoPaths, resetShipment, STATUS, markReady, spots, setLabels, late, all, get, parseNote, ctnsOf, packOf, packCtx, packFor, suggest, perPallet, calc, planCheck, nsku, summary, clean, create, save, addPallet, removePallet, tick, ship, reopen, announce, labelsPdf, reportPdf, extract, isMissing, nameOf, T_ };
