'use strict';
// Container planning: /admin/logistics/planning
//   views: By port (default) · Timeline (with sailings) · Table
//   import: pick or create a supplier → drop reports / POs / status emails → AI reads → review → save

const { html, raw, fmt } = require('../lib/html');
const { parseForm, flash, takeFlash, HttpError } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const PL = require('../planning');
const SC = require('../schedules');
const AI = require('../ai');
const SCR = require('./schedules');
const SAM = require('./samples');
const OI = require('../order-inbox');
const inboundDomain = () => (process.env.INBOUND_EMAIL_DOMAIN || 'in.lulyboo.space').toLowerCase();
const LP = require('./loadplan');
const PM = require('../portmap');
const cleanItem = (o) => PL.cleanName(o.product, o.sku);
const n2 = (v) => (Math.round(Number(v || 0) * 100) / 100).toFixed(2);
const BOXN = (c) => require('../shipname').shipName(c);

const PALETTE = ['#3b6fb6', '#d07a1e', '#2f8a63', '#7a5bb0', '#b4473b', '#1f8a9a', '#a5682a', '#5b6c8f', '#c0507e', '#4e7d2f'];
const portName = (code) => SC.PORT[code]?.name || null;
const n1 = (v) => (v === null || v === undefined || v === '' ? '—' : Math.round(Number(v) * 100) / 100);
const cbmText = (v) => (v ? `${n1(v)} m³` : 'CBM ?');
const BASE = '/admin/logistics/planning';
const usd = (v, cur) => `${!cur || cur === 'USD' ? '$' : `${cur} `}${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pcs = (v) => Number(v || 0).toLocaleString('en-US');
/** Review screen: the document's printed totals vs what AI read. */
function checkTiles(checks) {
  return checks.filter((c) => c.has || c.off.length).map((c) => {
    const tile = (ok, k, v, sub) => html`<div class="${`pk-t ${ok ? 'ok' : 'no'}`}"><span class="pk-k">${k}</span><b>${v}${ok ? html` <i aria-label="matches">✓</i>` : ''}</b><span class="pk-s">${sub}</span></div>`;
    const short = [];
    if (!c.qty.ok) short.push(`${pcs(Math.abs(c.qty.doc - c.qty.read))} pcs ${c.qty.read < c.qty.doc ? 'missing' : 'too many'}`);
    if (!c.amount.ok) short.push(`${usd(Math.abs(c.amount.doc - c.amount.read), c.currency)} ${c.amount.read < c.amount.doc ? 'missing' : 'too much'}`);
    if (!c.lines.ok) short.push(`${c.lines.read} of ${c.lines.doc} printed lines read`);
    return html`<div class="pk-chk" aria-label="${`Check against ${c.file}`}">
      ${c.qty.doc != null ? tile(c.qty.ok, 'Quantity', `${pcs(c.qty.read)} pcs`, `${c.type || 'Document'} total says ${pcs(c.qty.doc)}`) : ''}
      ${c.amount.doc != null ? tile(c.amount.ok, 'Amount', usd(c.amount.read, c.currency), `${c.type || 'Document'} subtotal says ${usd(c.amount.doc, c.currency)}`) : ''}
      ${tile(c.lines.ok, 'Lines', `${c.lines.read} line${c.lines.read === 1 ? '' : 's'} → ${c.lines.products} product${c.lines.products === 1 ? '' : 's'}`, c.lines.doc ? `${c.lines.doc} printed${c.lines.combined ? ` · ${c.lines.combined} repeated SKU${c.lines.combined === 1 ? '' : 's'} combined` : ''}` : c.lines.combined ? `${c.lines.combined} repeated SKU${c.lines.combined === 1 ? '' : 's'} combined` : 'line count not printed')}
      ${tile(!c.off.length, 'Each line', 'qty × cost = amount', c.off.length ? `${c.off.length} line${c.off.length === 1 ? '' : 's'} disagree — see below` : `${c.lines.read} of ${c.lines.read} agree`)}
    </div>${short.length ? html`<div class="pk-ban" role="alert">⚠ <span><b>${c.file}: AI read ${pcs(c.qty.read)} pcs · ${usd(c.amount.read, c.currency)} — the ${c.type || 'document'} says ${c.qty.doc != null ? `${pcs(c.qty.doc)} pcs` : ''}${c.qty.doc != null && c.amount.doc != null ? ' · ' : ''}${c.amount.doc != null ? usd(c.amount.doc, c.currency) : ''}.</b> ${short.join(' · ')}. Fix the quantities below, or go back and upload it again to re-read.</span></div>` : ''}`;
  });
}
/** One line for the flash message after saving. */
function checkFlash(checks = []) {
  return checks.filter((c) => c.has).map((c) => (c.ok ? ` · ✓ matches ${c.type || 'PO'} ${c.po} total (${pcs(c.qty.doc ?? c.qty.read)} pcs${c.amount.doc != null ? ` · ${usd(c.amount.doc, c.currency)}` : ''})`
    : ` · ⚠ ${c.type || 'PO'} ${c.po}: read ${pcs(c.qty.read)} pcs but the document says ${pcs(c.qty.doc)}${c.amount.doc != null ? ` (${usd(c.amount.read, c.currency)} vs ${usd(c.amount.doc, c.currency)})` : ''} — check the PO page`)).join('')
    + (checks.some((c) => c.noTable) ? ' · run supabase/po-checks.sql to keep PO totals' : '');
}

const editData = (o) => JSON.stringify({ id: o.id, po: o.po, supplier: o.sup?.name || '', product: o.product || '', qty: o.qty ?? '', cbm: o.cbm ?? '', unit_price: o.unit_price ?? '', units_per_carton: o.units_per_carton ?? '', carton_size: [o.carton_l_cm, o.carton_w_cm, o.carton_h_cm].every((x) => x) ? `${Number(o.carton_l_cm)}×${Number(o.carton_w_cm)}×${Number(o.carton_h_cm)}` : '', carton_gw_kg: o.carton_gw_kg ?? '', ready_date: o.ready_date || '', inspection_date: o.inspection_date || '', port: o.port || '', production_status: o.production_status || '', pending_from_us: o.pending_from_us || '', notes: o.notes || '', shipped: !!o.shipped });
const editBtn = (o, cls = 'cp-edit', label = '✎', title = 'Edit') => html`<button type="button" class="${cls}" data-edit-order="${editData(o)}" aria-label="${`${title} · ${o.po}`}" title="${title}">${label}</button>`;
/** The order-line edit popup (posts to /admin/logistics/planning/:id/edit; app.js fills it). */
const editDialog = (back) => html`<dialog class="cp-dlg" data-edit-dlg aria-labelledby="cp-dlg-t"><form method="post" data-edit-form>
          <div class="cp-dlg-h"><div><h2 id="cp-dlg-t" data-f-title>Edit order</h2><span class="sub" data-f-sub></span></div><button type="button" class="icon-btn" data-edit-close aria-label="Close">×</button></div>
          <input type="hidden" name="back" value="${back}">
          <div class="cp-dlg-grid">
            <label>Loading port<select name="port" data-f="port"><option value="">To confirm</option>${SC.ORIGINS.map((p) => html`<option value="${p.code}">${p.name}</option>`)}</select></label>
            <label>Ready date<input type="date" name="ready_date" data-f="ready_date"></label>
            <label>CBM<input name="cbm" data-f="cbm" inputmode="decimal" placeholder="m³"></label>
            <label>Quantity<input name="qty" data-f="qty" inputmode="numeric"></label>
            <label class="wide">Product<input name="product" data-f="product"></label>
            <label>Cost / pc (${'$'})<input name="unit_price" data-f="unit_price" inputmode="decimal"></label>
            <label>Pcs / carton<input name="units_per_carton" data-f="units_per_carton" inputmode="numeric"></label>
            <label>Carton L×W×H cm<input name="carton_size" data-f="carton_size" placeholder="60×40×35"></label>
            <label>Carton gross kg<input name="carton_gw_kg" data-f="carton_gw_kg" inputmode="decimal"></label>
            <p class="cp-dlg-hint sub">Leave CBM unchanged and it is calculated from quantity ÷ pcs per carton × carton size.</p>
            <label>Production status<input name="production_status" data-f="production_status"></label>
            <label>Inspection date<input type="date" name="inspection_date" data-f="inspection_date"></label>
            <label class="wide">Waiting on Lulyboo<input name="pending_from_us" data-f="pending_from_us" placeholder="e.g. Package artwork (leave empty if nothing)"></label>
            <label class="wide">Notes<textarea name="notes" rows="2" data-f="notes"></textarea></label>
          </div>
          <label class="cp-chk"><input type="checkbox" name="all_po" value="1" checked> Apply port, date and status to every line of this PO</label>
          <label class="cp-chk"><input type="checkbox" name="all_port" value="1"> Use this port for all open orders of this supplier that have none</label>
          <label class="cp-chk"><input type="checkbox" name="shipped" value="1" data-f="shipped"> Shipped</label>
          <div class="cp-dlg-a"><button class="btn">Save</button><button type="button" class="btn ghost" data-edit-close>Cancel</button></div>
        </form></dialog>`;

function planningRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);

  async function load() {
    let orders = []; let missing = false;
    try { orders = await db.list('plan_orders', { order: 'ready_date.asc' }); }
    catch (e) { if (/plan_orders|PGRST205|relation/i.test(e.message)) missing = true; else throw e; }
    // open lines without a volume: try the standard packing (earlier PO / product / product description) once more
    const noVol = [...new Set([...orders.filter((o) => (!o.shipped && o.product && !(Number(o.cbm) > 0)) || PL.needsPack(o)).map((o) => o.supplier_id), ...PL.packStale(orders, await db.list('products').catch(() => []))])];
    let changed = 0;
    for (const sid of noVol) changed += await PL.fillVolumes(db, sid).catch(() => 0);
    if (changed) orders = await db.list('plan_orders', { order: 'ready_date.asc' });
    await require('../forwarding').healShipped(db, orders, await db.list('plan_containers').catch(() => []));   // a line in a shipped container is shipped
    const ids = [...new Set(orders.map((o) => o.supplier_id))];
    const sups = Object.fromEntries((await Promise.all(ids.map((id) => db.get('suppliers', id).catch(() => null)))).filter(Boolean).map((s) => [s.id, s]));
    const files = await db.list('plan_files', { order: 'created_at.desc' }).catch(() => []);
    for (const f of files) if (!sups[f.supplier_id]) { const x = await db.get('suppliers', f.supplier_id).catch(() => null); if (x) sups[x.id] = x; }
    const allIds = [...new Set([...ids, ...files.map((f) => f.supplier_id)])];
    const color = Object.fromEntries(allIds.map((id, i) => [id, PALETTE[i % PALETTE.length]]));
    const filesFor = (supplierId, po) => files.filter((f) => f.supplier_id === supplierId && (f.pos || []).some((x) => PL.normPo(x) === PL.normPo(po)));
    return { orders, sups, color, missing, files, filesFor };
  }

  const viewTabs = (view, q) => html`<nav class="cp-views" aria-label="Views">${[['port', 'By port'], ['map', 'Map'], ['load', 'Load containers'], ['timeline', 'Timeline'], ['table', 'Table'], ['docs', 'Documents']].map(([k, l]) => html`<a href="${k === 'load' ? `${BASE}/load` : `${BASE}?${new URLSearchParams({ ...q, view: k })}`}" class="${view === k ? 'on' : ''}" ${view === k ? raw('aria-current="page"') : ''}>${l}</a>`)}</nav>`;
  /** Map view: ports with next-container fill, suppliers by location, consolidation ideas (drawn by /static/portmap.js). */
  async function mapView({ open, sups, day, thisWeek, by, poUrl }) {
    const WINDOWS = [1, 2, 3, 4].map((n) => ({ key: `w${n}`, end: PL.addDays(thisWeek, 7 * n - 1) })).concat([{ key: 'all', end: null }]);
    const win = WINDOWS.find((w) => w.key === by) || WINDOWS[1];
    const options = await db.list('logistics_options').catch(() => []);
    const lots = {}; const noPort = []; const noDate = []; const noPlace = {};
    for (const o of open) {
      if (!o.port || !PM.PORT_GEO[o.port]) { if (!o.port) noPort.push(o); continue; }
      if (!o.ready_date) { noDate.push(o); continue; }
      if (win.end && o.ready_date > win.end) continue;
      const s = sups[o.supplier_id]; const where = PM.cityOf(s);
      if (!where) { (noPlace[o.supplier_id] = noPlace[o.supplier_id] || { s, cbm: 0, lines: 0 }); noPlace[o.supplier_id].cbm += Number(o.cbm) || 0; noPlace[o.supplier_id].lines++; }
      const k = `${o.supplier_id}|${o.port}`;
      const lot = (lots[k] = lots[k] || { id: k, sid: o.supplier_id, name: s?.name || 'Supplier', port: o.port, home: o.port, ll: where?.city.ll || null, city: where ? where.city.en : null, cityHow: where?.how || null, cbm: 0, noCbm: 0, locked: false, orders: [] });
      const cbm = Number(o.cbm) || 0; lot.cbm += cbm; if (!cbm) lot.noCbm++;
      if (o.container_id) lot.locked = true;
      lot.orders.push({ id: o.id, po: o.po, product: o.product || '', qty: o.qty != null && o.qty !== '' ? Number(o.qty) : null, cbm: Math.round(cbm * 100) / 100, ready: PL.short(o.ready_date), late: o.ready_date < day, url: poUrl(o), locked: !!o.container_id });
    }
    const data = { ports: PM.PORT_GEO, views: PM.VIEWS, ref: PM.REF, caps: PM.CAPS, lclMax: PM.LCL_MAX, rates: PM.rates(options), lots: Object.values(lots).map((l) => ({ ...l, cbm: Math.round(l.cbm * 100) / 100 })), moveUrl: `${BASE}/map/move` };
    const winLabel = (w) => (w.end ? `By ${PL.short(w.end)}` : 'All open');
    const unplaced = Object.values(noPlace);
    return html`<div class="pm" data-pm>
      <div class="pm-bar"><span class="pm-lbl">Ready by</span><nav class="seg-links" aria-label="Ready by">${WINDOWS.map((w) => html`<a href="${BASE}?view=map&by=${w.key}" class="${w === win ? 'on' : ''}" ${w === win ? raw('aria-current="true"') : ''}>${winLabel(w)}</a>`)}</nav>
        <span class="sub">${data.lots.length ? `${data.lots.reduce((a, l) => a + l.orders.length, 0)} open lines ready ${win.end ? `by ${PL.short(win.end)} (late ones included)` : '(all dates)'}` : ''}${noDate.length ? ` · ${noDate.length} without a ready date not shown` : ''}${noPort.length ? html` · <a href="${BASE}?view=table">${noPort.length} without a port</a>` : ''}</span></div>
      <div class="pm-grid">
        <div class="pm-main">
          <div class="card pm-mapcard"><div class="pm-head"><svg class="pm-inset" data-pm-inset viewBox="0 0 150 120" aria-hidden="true"></svg>
            <div class="pm-legend"><span><i class="dot"></i>Supplier · size = m³ · colour = its port</span><span><em></em>Suggested move</span><span><b class="ringk"></b>Port ring = next container fill</span><span class="sub">Scroll or pinch to zoom, drag the map to pan · click a port to see its suppliers · drag a supplier onto any port to move its orders</span></div></div>
            <div class="pm-map" data-pm-map>
              <div class="pm-zoombar"><nav class="pm-views" aria-label="Zoom to">${Object.entries(PM.VIEWS).filter(([k]) => k !== 'china').concat([['china', PM.VIEWS.china]]).map(([k, v]) => html`<button type="button" class="${k === 'all' ? 'on' : ''}" data-pm-zoom-to="${k}">${v.label}</button>`)}</nav>
                <span class="pm-zoom"><button type="button" data-pm-zoom="in" aria-label="Zoom in">+</button><button type="button" data-pm-zoom="out" aria-label="Zoom out">−</button></span></div>
            </div></div>
          <div class="pm-strip" data-pm-strip></div>
        </div>
        <aside class="pm-side">
          <section class="card pm-card" data-pm-ideas></section>
          <section class="card pm-card" data-pm-port></section>
          ${unplaced.length ? html`<section class="card pm-card"><h3>Not on the map (${unplaced.length})</h3><p class="sub">Their city could not be found in the name or address. Pick it once and they appear on the map.</p>
            <ul class="pm-unplaced">${unplaced.map((u) => html`<li><span><b>${u.s?.name || 'Supplier'}</b><small>${u.lines} line${u.lines === 1 ? '' : 's'} · ${u.cbm.toFixed(1)} m³</small></span>
              <form method="post" action="${BASE}/map/geo" class="inline"><input type="hidden" name="supplier_id" value="${u.s?.id}"><input type="hidden" name="by" value="${win.key}"><select name="city" aria-label="City of ${u.s?.name}" data-autosubmit required><option value="">City…</option>${PM.CITIES.map((c) => html`<option value="${c.key}">${c.en} ${c.zh}</option>`)}</select></form></li>`)}</ul></section>` : ''}
          <section class="card pm-card pm-how"><h3>How it decides</h3><ul>
            <li>Open orders at each port, ready in the chosen window, are packed into the cheapest mix of 40HQ, 40GP, 20GP and LCL (usable ${PM.CAPS['40HQ']} / ${PM.CAPS['40GP']} / ${PM.CAPS['20GP']} m³).</li>
            <li>Ocean costs: ${data.rates.fromLogistics ? html`your cheapest active rates in <a href="/admin/logistics">Logistics</a>` : html`example rates — add your forwarder rates in <a href="/admin/logistics">Logistics</a>`}. Trucking to a farther port is estimated from road distance; the forwarder confirms.</li>
            <li>A move is suggested when it saves more than the extra trucking — also across areas, e.g. Shenzhen → Ningbo, when the trucking pays for itself. Moving changes the loading port on those PO lines; tell the supplier and forwarder.</li></ul></section>
        </aside>
      </div>
      <script type="application/json" data-pm-data>${raw(JSON.stringify(data).replace(/</g, '\\u003c'))}</script>
      <script src="/static/china-coast.js?v=3" defer></script><script src="/static/portmap.js?v=4" defer></script>
    </div>`;
  }

  const tag = (st) => html`<span class="cp-tag ${PL.STATE[st].tag}">${PL.STATE[st].label}</span>`;

  router.get(BASE, G(async (req, res) => {
    const { orders, sups, color, missing, files, filesFor } = await load();
    const ci = await LP.containerIndex(db).catch(() => ({ labelFor: () => null }));
    const poUrl = (o) => `/admin/orders/view?supplier=${encodeURIComponent(o.supplier_id)}&po=${encodeURIComponent(o.po)}`;
    /** Details for the hover card on a PO number. */
    const tip = (o) => {
      const same = orders.filter((x) => x.supplier_id === o.supplier_id && PL.normPo(x.po) === PL.normPo(o.po) && !x.shipped);
      const st = PL.STATE[PL.state(o)] || {};
      const pack = [o.units_per_carton ? `${Number(o.units_per_carton)} pcs/ctn` : null, o.carton_l_cm && o.carton_w_cm && o.carton_h_cm ? `${Number(o.carton_l_cm)}×${Number(o.carton_w_cm)}×${Number(o.carton_h_cm)} cm` : null, o.carton_gw_kg ? `${Number(o.carton_gw_kg)} kg` : null].filter(Boolean).join(' · ');
      return JSON.stringify({
        po: o.po, supplier: sups[o.supplier_id]?.name || '', product: o.product || '', sku: o.sku || '',
        qty: o.qty != null && o.qty !== '' ? Number(o.qty) : null, cbm: o.cbm ? Number(o.cbm) : null, calc: !!o.cbm_estimated, cartons: o.cartons ? Number(o.cartons) : null, kg: o.gross_kg ? Number(o.gross_kg) : null, pack,
        ready: o.ready_date ? PL.short(o.ready_date) : '', inspection: o.inspection_date ? PL.short(o.inspection_date) : o.inspection_note || '', port: portName(o.port) || o.port_text || '',
        status: st.label || '', tag: st.tag || '', production: o.production_status || '', waiting: PL.state(o) === 'waiting' ? o.pending_from_us : '', container: ci.labelFor(o)?.text || '',
        docs: filesFor(o.supplier_id, o.po).length,
        poLines: same.length, poQty: same.reduce((a, x) => a + (Number(x.qty) || 0), 0), poCbm: Math.round(same.reduce((a, x) => a + (Number(x.cbm) || 0), 0) * 100) / 100,
      });
    };
    const poLink = (o, inner) => html`<a class="cp-po-link" href="${poUrl(o)}" data-po-tip="${tip(o)}">${inner}</a>`;
    const day = PL.today(); const thisWeek = PL.weekStart(day);
    const view = ['port', 'map', 'timeline', 'table', 'docs'].includes(req.query.view) ? req.query.view : 'port';
    const fSup = sups[req.query.supplier] ? req.query.supplier : '';
    const showShipped = req.query.shipped === '1';
    const q = { ...(fSup ? { supplier: fSup } : {}), ...(showShipped ? { shipped: '1' } : {}) };
    const all = orders.map((o) => ({ ...o, st: PL.state(o, day), sup: sups[o.supplier_id], col: color[o.supplier_id] }));
    const list = all.filter((o) => (!fSup || o.supplier_id === fSup) && (showShipped || !o.shipped));
    const open = list.filter((o) => !o.shipped);

    // group: port → week (overdue lines go to this week)
    const portKey = (o) => o.port || '?';
    const weekKey = (o) => (!o.ready_date ? 'nodate' : o.ready_date < thisWeek ? thisWeek : PL.weekStart(o.ready_date));
    const ports = {};
    for (const o of open) { const p = (ports[portKey(o)] = ports[portKey(o)] || {}); (p[weekKey(o)] = p[weekKey(o)] || []).push(o); }
    const portOrder = [...SC.ORIGINS.map((x) => x.code), ...Object.keys(ports).filter((k) => k !== '?' && !SC.PORT[k]), '?'].filter((k) => ports[k]);
    const sixWeeks = PL.addDays(thisWeek, 42);
    const soon = open.filter((o) => o.ready_date && o.ready_date < sixWeeks);
    const soonCbm = soon.reduce((a, o) => a + (Number(o.cbm) || 0), 0);
    let boxes = [];
    for (const k of portOrder) for (const [wk, ls] of Object.entries(ports[k])) if (wk !== 'nodate' && wk < sixWeeks && k !== '?') boxes = boxes.concat(PL.suggest(ls.reduce((a, o) => a + (Number(o.cbm) || 0), 0)).boxes);
    const boxCount = boxes.reduce((m, b) => ((m[b] = (m[b] || 0) + 1), m), {});
    const attention = open.filter((o) => ['overdue', 'waiting'].includes(o.st) || !o.cbm || !o.port);

    const kpis = html`<div class="cp-kpis">
      <div class="cp-kpi"><span>Open PO lines</span><b>${open.length}</b><small>${new Set(open.map((o) => o.po)).size} POs · ${new Set(open.map((o) => o.supplier_id)).size} suppliers</small></div>
      <div class="cp-kpi"><span>Ready in next 6 weeks</span><b>${n1(soonCbm)} m³</b><small>${soon.length} lines${soon.some((o) => !o.cbm) ? ` · ${soon.filter((o) => !o.cbm).length} without CBM` : ''}</small></div>
      <div class="cp-kpi"><span>Suggested bookings</span><b>${Object.entries(boxCount).filter(([k]) => k !== 'LCL').map(([k, n]) => `${n} × ${k}`).join(' + ') || '—'}</b><small>${boxCount.LCL ? `+ ${boxCount.LCL} LCL` : 'next 6 weeks'}</small></div>
      <div class="cp-kpi ${attention.length ? 'warn' : ''}"><span>Needs attention</span><b>${attention.length}</b><small>${[['overdue', 'late'], ['waiting', 'waiting on us']].map(([s, l]) => { const c = open.filter((o) => o.st === s).length; return c ? `${c} ${l}` : null; }).filter(Boolean).concat(open.filter((o) => !o.cbm).length ? [`${open.filter((o) => !o.cbm).length} no CBM`] : []).concat(open.filter((o) => !o.port).length ? [`${open.filter((o) => !o.port).length} no port`] : []).join(' · ') || 'All good'}</small></div>
    </div>`;

    const card = (o) => html`<div class="cp-card" style="--c:${o.col}">${editBtn(o)}
      <div class="cp-card-top"><b>${o.sup?.name || 'Supplier'}</b><span>${cbmText(o.cbm)}${o.cbm_estimated ? html`<i title="Estimated from carton size"> est.</i>` : ''}</span></div>
      <div class="sub">${poLink(o, o.po)}${filesFor(o.supplier_id, o.po).length ? html` <a class="cp-clip" href="${BASE}?view=docs&po=${encodeURIComponent(o.po)}" title="Documents for ${o.po}">📎${filesFor(o.supplier_id, o.po).length}</a>` : ''}${o.product ? ` · ${o.product}` : ''}${o.qty ? ` · ${fmt.int ? fmt.int(o.qty) : o.qty} pcs` : ''}</div>
      <div class="cp-card-foot"><span>${o.ready_date ? `Ready ${PL.short(o.ready_date)}` : 'No ready date'}</span>${tag(o.st)}</div>
      ${o.st === 'waiting' ? html`<div class="cp-wait">Waiting on us: ${o.pending_from_us}</div>` : ''}</div>`;

    let body;
    if (view === 'map') body = await mapView({ open, sups, day, thisWeek, by: req.query.by, poUrl });
    else if (view === 'port') {
      // one card per PO: lines of the same supplier + PO at this port, placed in the week of the latest ready date
      const RANK = { overdue: 0, waiting: 1, production: 2, ready: 3, booked: 3.5, shipped: 4 };
      const poGroups = {};
      for (const o of open) {
        const k = portKey(o);
        const key = `${o.supplier_id}|${PL.normPo(o.po)}`;
        const g = ((poGroups[k] = poGroups[k] || {})[key] = poGroups[k]?.[key] || { key, port: k, lines: [] });
        g.lines.push(o);
      }
      const portWeeks = {};
      for (const [k, gs] of Object.entries(poGroups)) {
        for (const g of Object.values(gs)) {
          const f = g.lines[0];
          const dates = g.lines.map((o) => o.ready_date).filter(Boolean).sort();
          g.ready = dates[dates.length - 1] || null;
          g.split = new Set(dates.map((d) => PL.weekStart(d))).size > 1;
          g.st = g.lines.map((o) => o.st).sort((a, b) => (RANK[a] ?? 9) - (RANK[b] ?? 9))[0];
          g.po = f.po; g.sup = f.sup; g.col = f.col; g.supplier_id = f.supplier_id;
          g.qty = g.lines.reduce((a, o) => a + (Number(o.qty) || 0), 0);
          g.cbm = g.lines.reduce((a, o) => a + (Number(o.cbm) || 0), 0);
          g.noCbm = g.lines.filter((o) => !(Number(o.cbm) > 0)).length;
          g.waiting = [...new Set(g.lines.filter((o) => o.st === 'waiting' && o.pending_from_us).map((o) => o.pending_from_us))];
          const ctn = g.lines.map((o) => ci.labelFor(o)).find(Boolean);
          g.ctn = ctn || null;
          if (ctn?.c?.sailing) g.etd = { etd: ctn.c.sailing.etd, carrier: ctn.c.sailing.carrier, planned: true };
          const wk = !g.ready ? 'nodate' : g.ready < thisWeek ? thisWeek : PL.weekStart(g.ready);
          ((portWeeks[k] = portWeeks[k] || {})[wk] = portWeeks[k]?.[wk] || []).push(g);
        }
      }
      const int = (v) => Number(v).toLocaleString('en-US');
      const item = (o, one = false) => { const name = o.product && o.product !== o.sku ? o.product : ''; return html`<div class="cp-it">
        <div class="cp-it-n" title="${[o.sku, name].filter(Boolean).join(' · ') || '(whole PO)'}">${o.sku ? html`<b>${o.sku}</b>` : ''}${name ? html`<span>${name}</span>` : o.sku ? '' : html`<span>(whole PO)</span>`}</div>
        ${editBtn(o, 'cp-it-ed')}
        <div class="cp-it-m${one ? ' cp-it-one' : ''}"><span>${o.qty ? (one ? html`<b>${int(o.qty)}</b> pcs` : `${int(o.qty)} pcs`) : '—'}</span><span class="${Number(o.cbm) > 0 ? '' : 'miss'}">${Number(o.cbm) > 0 ? html`${one ? html`<b>${n2(o.cbm)} m³</b>` : `${n2(o.cbm)} m³`}${o.cbm_estimated ? html`<i title="Calculated from the carton size">calc.</i>` : ''}` : 'CBM ?'}</span></div></div>`; };
      const poCard = (g) => {
        const docs = filesFor(g.supplier_id, g.po).length;
        const many = g.lines.length > 4;
        return html`<article class="cp-po" style="--c:${g.col}">
          <div class="cp-po-h"><div class="cp-po-id"><b>${g.sup?.name || 'Supplier'}</b><div class="sub">${poLink(g.lines[0], g.po)}${docs ? html` <a class="cp-clip" href="${BASE}?view=docs&po=${encodeURIComponent(g.po)}" title="Documents for ${g.po}">📎${docs}</a>` : ''} · ${g.lines.length} product${g.lines.length === 1 ? '' : 's'}</div></div>${tag(g.st)}</div>
          <div class="cp-its">${(many ? g.lines.slice(0, 3) : g.lines).map((o) => item(o))}
            ${many ? html`<details class="cp-more"><summary>+ ${g.lines.length - 3} more products</summary>${g.lines.slice(3).map((o) => item(o))}</details>` : ''}</div>
          <div class="cp-po-d"><div class="cp-po-r1"><span>${g.ready ? html`Ready <b>${PL.short(g.ready)}</b>` : 'No ready date'}${g.split ? html` <em title="Its products are ready in different weeks">· split dates</em>` : ''}</span>
            ${g.etd ? html`<span class="cp-po-ar">→</span><span>ETD <b>${PL.short(g.etd.etd)}</b> <span class="sub">${g.etd.carrier}</span></span>` : ''}
            <span class="cp-po-vol" title="Total volume of the PO${g.noCbm ? ` — ${g.noCbm} product${g.noCbm > 1 ? 's' : ''} without CBM` : ''}">${g.cbm > 0 ? html`<b>${n2(g.cbm)} m³</b>` : html`<em>CBM ?</em>`}${g.noCbm && g.cbm > 0 ? html`<em> +?</em>` : ''}</span></div>
            ${g.waiting.length || g.ctn ? html`<div class="cp-po-r2">${g.waiting.length ? html`<span class="cp-po-w">Needs: ${g.waiting.join(', ')}</span>` : ''}${g.ctn ? html`<a class="cp-po-c" href="${g.ctn.url}">📦 ${BOXN(g.ctn.c)}</a>` : ''}</div>` : ''}</div>
        </article>`;
      };
      body = portOrder.length ? html`<div class="cp-board">${portOrder.map((k) => {
        const weeks = Object.keys(portWeeks[k] || {}).sort((a, b) => (a === 'nodate' ? 1 : b === 'nodate' ? -1 : a.localeCompare(b)));
        const total = Object.values(ports[k]).flat().reduce((a, o) => a + (Number(o.cbm) || 0), 0);
        return html`<section class="cp-col ${k === '?' ? 'unknown' : ''}"><div class="cp-col-h"><h2>${k === '?' ? 'Port to confirm' : portName(k) || k}</h2><span class="sub">${k === '?' ? 'set the port' : k}</span></div>
          <div class="cp-col-sum"><b>${n1(total)} m³</b>${k !== '?' ? ` · ≈ ${PL.suggest(total).text}` : ''}</div>
          ${weeks.map((w) => {
            const gs = portWeeks[k][w]; const cbm = gs.reduce((a, g) => a + g.cbm, 0); const sg = PL.suggest(cbm);
            const lab = w === 'nodate' ? { wk: 'No ready date', dates: '' } : PL.weekLabel(w);
            return html`<div class="cp-week"><div class="cp-week-h"><span>${lab.wk}${w === thisWeek ? ' · this week' : ''}</span><span>${lab.dates}</span></div>
              ${gs.map(poCard)}
              ${k !== '?' && cbm ? html`<div class="cp-fit"><div><b>${sg.text}</b><span>${sg.lcl ? 'LCL' : `${sg.fill}% full`}</span></div><div class="cp-bar"><i style="width:${sg.lcl && sg.boxes.length === 1 ? Math.round(cbm / 15 * 100) : sg.fill}%;background:${sg.lcl && sg.boxes.length === 1 ? '#d07a1e' : sg.fill >= 75 ? '#2f8a63' : '#d07a1e'}"></i></div></div>` : ''}</div>`;
          })}</section>`;
      })}</div>` : html`<div class="card cp-empty"><h2>No open orders yet</h2><p class="muted">Import a supplier's open-order report, PO or status email to start planning.</p><a class="btn" href="${BASE}/import">Import orders</a></div>`;
    } else if (view === 'timeline') {
      const weeks = Array.from({ length: 10 }, (_, i) => PL.addDays(thisWeek, i * 7));
      const end = PL.addDays(weeks[9], 7);
      const sail = await db.list('sailings', { filters: { etd: ['gte', thisWeek] }, order: 'etd.asc' }).catch(() => []);
      const col = (d) => { if (!d || d < thisWeek) return 0; const i = Math.floor((Date.parse(d) - Date.parse(thisWeek)) / (7 * 864e5)); return Math.min(9, i); };
      body = html`<div class="cp-legend">${['ready', 'production', 'waiting', 'overdue'].map((s) => html`<span><i style="background:${PL.STATE[s].color}"></i>${PL.STATE[s].label}</span>`)}<span><svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1l5 5-5 5-5-5z" fill="#2c568f"></path></svg>Sailing to LA / Long Beach</span></div>
        <div class="card cp-tl-wrap"><div class="cp-tl">
          <div class="cp-tl-row head"><div class="cp-tl-l">Port · PO</div>${weeks.map((w) => { const l = PL.weekLabel(w); return html`<div class="cp-tl-w ${w === thisWeek ? 'now' : ''}"><b>${l.wk}</b><span>${l.dates}</span></div>`; })}</div>
          ${portOrder.map((k) => {
            const ls = Object.values(ports[k]).flat().filter((o) => !o.ready_date || o.ready_date < end);
            const sp = sail.filter((s) => s.origin === k && s.etd < end);
            return html`<div class="cp-tl-port"><div class="cp-tl-row ph"><div class="cp-tl-l"><b>${k === '?' ? 'Port to confirm' : portName(k) || k}</b><span class="sub">${n1(ls.reduce((a, o) => a + (Number(o.cbm) || 0), 0))} m³</span></div>
              ${weeks.map((w, i) => html`<div class="cp-tl-s">${sp.filter((s) => col(s.etd) === i && s.etd >= w).slice(0, 4).map((s) => html`<span title="${s.carrier}${s.vessel ? ` · ${s.vessel}` : ''} · ${SC.PORT[s.destination]?.name || ''} · ${s.transit_days || '?'} d"><svg width="8" height="8" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1l5 5-5 5-5-5z" fill="#2c568f"></path></svg>${s.carrier} ${Number(s.etd.slice(8))}</span>`)}</div>`)}</div>
              ${ls.map((o) => { const c = col(o.ready_date); return html`<div class="cp-tl-row"><div class="cp-tl-l">${poLink(o, html`<b>${o.po}</b>`)}<span class="sub" title="${[o.product, o.sup?.name].filter(Boolean).join(' · ')}">${[o.product, o.sup?.name].filter(Boolean).join(' · ')}${o.cbm ? ` · ${n1(o.cbm)} m³` : ''}</span></div><div class="cp-tl-bar" style="grid-column:${c + 2} / ${Math.min(c + 3, 12)};background:${PL.STATE[o.st].color}" title="${[o.product, o.ready_date ? `Ready ${PL.short(o.ready_date)}` : 'No ready date', o.production_status, o.st === 'waiting' ? `Waiting on us: ${o.pending_from_us}` : null].filter(Boolean).join(' · ')}">${o.st === 'overdue' ? `Since ${PL.short(o.ready_date)}` : o.ready_date ? `Ready ${PL.short(o.ready_date)}` : 'No date'}${o.st === 'waiting' ? ` · ${o.pending_from_us}` : ''}</div></div>`; })}</div>`;
          })}
        </div></div>`;
    } else if (view === 'docs') {
      const fPo = String(req.query.po || '').trim();
      const shown = files.filter((f) => (!fSup || f.supplier_id === fSup) && (!fPo || (f.pos || []).some((x) => PL.normPo(x) === PL.normPo(fPo))));
      const allSup = await db.list('suppliers', { select: 'id,name,country,contact_name,email,active', order: 'name.asc' });
      const icon = (f) => (/pdf/.test(f.content_type) ? 'PDF' : /image/.test(f.content_type) ? 'IMG' : /sheet|excel|csv/.test(f.content_type) ? 'XLS' : /word/.test(f.content_type) ? 'DOC' : 'FILE');
      body = html`<div class="cp-docs">
        <section class="card cp-up"><h2 class="sec">Upload POs and documents</h2>
          <form method="post" action="${BASE}/files" enctype="multipart/form-data" data-busy>
            ${SAM.supplierPicker(SAM.pickableSuppliers(allSup, fSup), fSup)}
            <label>PO numbers <input name="pos" value="${fPo}" placeholder="e.g. PO200013, PO200014 (optional)"></label>
            <label>Type ${require('./logistics-costs').ddSel('kind', '', PL.kindOptions(), { cls: 'dc-ksel' })}</label>
            <div class="mdrop small" data-filebox><div class="mdrop-box"><input type="file" name="file" multiple required aria-label="Choose files"><span class="dz-main" data-main>Drag &amp; drop or choose files</span><span class="dz-hint">PDF, Excel, Word, images · up to 25 MB each</span></div><ul class="dz-list" data-list></ul><p class="dz-note" data-note role="status"></p></div>
            <label class="cp-chk"><input type="checkbox" name="read" value="1" checked> Read products, quantities and packing with AI (calculates the volume)</label>
            <button class="btn">Upload</button></form></section>
        <section class="card cp-files"><div class="head-row"><h2 class="sec">${fPo ? `Documents for ${fPo}` : 'All documents'} <span class="sub">${shown.length}</span></h2>${fPo ? html`<a class="link small" href="${BASE}?view=docs${fSup ? `&supplier=${fSup}` : ''}">Show all</a>` : ''}</div>
          ${shown.length ? html`<ul class="cp-filelist">${shown.map((f) => html`<li>
            <span class="cp-ficon ${icon(f).toLowerCase()}">${icon(f)}</span>
            <div class="cp-fmain"><a href="${BASE}/files/${f.id}?inline=1" ${/pdf|image/.test(f.content_type || '') ? raw(`data-preview="${BASE}/files/${f.id}?inline=1" data-type="${/image/.test(f.content_type) ? 'image' : 'doc'}" data-dl="${BASE}/files/${f.id}"`) : raw('target="_blank" rel="noopener"')}><b>${f.name}</b></a>
              <div class="sub">${PL.kindLabel(f.kind)} · ${sups[f.supplier_id]?.name || ''} · ${fmt.date(f.created_at)}${f.size ? ` · ${Math.max(1, Math.round(f.size / 1024))} KB` : ''}</div>
              ${(f.pos || []).length ? html`<div class="cp-pos">${f.pos.slice(0, 12).map((x) => html`<a href="${BASE}?view=docs&po=${encodeURIComponent(x)}">${x}</a>`)}${f.pos.length > 12 ? html`<span class="sub">+${f.pos.length - 12}</span>` : ''}</div>` : ''}</div>
            <div class="cp-facts"><a class="icon-btn" href="${BASE}/files/${f.id}" title="Download" aria-label="Download ${f.name}">⬇</a>
              ${require('../staff').can(require('../staff').current()?.role, 'delete') ? html`<span data-armbox><button type="button" class="bd-del" data-arm title="Delete" aria-label="Delete ${f.name}">×</button><button type="submit" class="bd-yes" form="cp-del-${f.id}">Delete</button><form id="cp-del-${f.id}" method="post" action="${BASE}/files/${f.id}/delete" hidden></form></span>` : ''}</div></li>`)}</ul>`
          : html`<p class="muted">No documents yet. Upload POs here, or they are kept automatically when you import orders.</p>`}</section></div>`;
    } else {
      body = html`<div class="card"><div class="table-wrap"><table class="list cp-table"><thead><tr><th>Supplier</th><th>PO</th><th>Product</th><th class="r">Qty</th><th class="r">CBM</th><th>Ready</th><th>Inspection</th><th>Port</th><th>Status</th><th>Docs</th><th></th></tr></thead>
        <tbody>${list.map((o) => html`<tr class="${o.shipped ? 'done' : ''}"><td><span class="cp-dot" style="background:${o.col}"></span>${o.sup?.name || '—'}</td><td class="cp-po">${poLink(o, html`<b>${o.po}</b>`)}</td><td class="cp-pr">${o.product || '—'}</td><td class="r">${o.qty ?? '—'}</td><td class="r">${o.cbm ? n1(o.cbm) : '—'}${o.cbm_estimated ? html`<i class="sub"> est.</i>` : ''}</td>
          <td class="cp-rd">${o.ready_date ? PL.short(o.ready_date) : '—'}</td><td>${o.inspection_date ? PL.short(o.inspection_date) : o.inspection_note || '—'}</td><td>${portName(o.port) || o.port_text || '—'}</td><td>${tag(o.st)}${o.production_status ? html`<div class="sub">${o.production_status}</div>` : ''}${o.st === 'waiting' && o.pending_from_us ? html`<div class="sub">Waiting on us: ${o.pending_from_us}</div>` : ''}</td>
          <td>${filesFor(o.supplier_id, o.po).length ? html`<a href="${BASE}?view=docs&po=${encodeURIComponent(o.po)}">📎 ${filesFor(o.supplier_id, o.po).length}</a>` : '—'}</td>
          <td class="cp-acts">${editBtn(o, 'link small')} <form method="post" action="${BASE}/${o.id}/shipped" class="inline"><button class="link small">${o.shipped ? 'Undo shipped' : 'Mark shipped'}</button></form>
            <form method="post" action="${BASE}/${o.id}/delete" class="inline" data-confirm="Delete this order line?"><button class="icon-btn" title="Delete" aria-label="Delete">×</button></form></td></tr>`)}</tbody></table></div>
        ${list.length ? '' : html`<p class="muted">Nothing to show.</p>`}</div>`;
    }

    res.html(page({
      title: 'Container planning · Logistics', nav: adminNav('planning'), flash: takeFlash(req, res), wide: true, req,
      body: html`${SCR.logisticsTabs('planning')}
        ${missing ? html`<p class="flash warn">Run the container planning SQL in Supabase first (supabase/schema.sql, "Container planning").</p>` : ''}
        ${(() => { const dup = PL.duplicateGroups(orders); return dup.length ? html`<form method="post" action="${BASE}/dedupe" class="flash warn cp-dup"><span><b>${dup.length} item${dup.length === 1 ? ' appears' : 's appear'} twice on the same PO</b> — ${dup.slice(0, 3).map((g) => `${g[0].po} ${cleanItem(g[0])}`).join(', ')}${dup.length > 3 ? '…' : ''}. Merge keeps one line per item with all its details — skip it if they are separate shipments.</span><button class="btn small">Merge duplicates</button></form>` : ''; })()}
        <div class="cp-head"><div><h2 class="sl-title">Container planning</h2><p class="muted">Open purchase orders grouped by loading port and ready week, with a suggested container mix.</p></div>
          <div class="cp-head-r">${viewTabs(view, q)}<a class="btn" href="${BASE}/import">Import orders</a></div></div>
        <form class="cp-filters" method="get" action="${BASE}"><input type="hidden" name="view" value="${view}">
          ${SAM.supplierPicker(Object.values(sups).sort((a, b) => a.name.localeCompare(b.name)), fSup, { name: 'supplier', required: false, all: 'All suppliers', submit: true, cls: 'pick1-filter' })}
          <label class="cp-chk"><input type="checkbox" name="shipped" value="1" ${showShipped ? raw('checked') : ''} data-autosubmit> Show shipped</label>
          <a class="link small" href="${BASE}.csv">Download CSV</a></form>
        ${kpis}${body}
        ${editDialog(req.url)}`,
    }));
  }));

  // ── map: move a supplier's lines to another loading port; set a supplier's city ──
  router.post(`${BASE}/map/move`, G(async (req, res) => {
    const { fields: f } = await parseForm(req);
    const port = PM.PORT_GEO[f.port] ? f.port : null;
    const ids = [].concat(f.ids || []).filter(Boolean).slice(0, 500);
    if (!port || !ids.length) return res.json({ ok: false, error: 'Choose a port and order lines' }, 400);
    const moved = []; const skipped = [];
    for (const id of ids) {
      const o = await db.get('plan_orders', id).catch(() => null);
      if (!o || o.shipped) continue;
      if (o.container_id) { skipped.push(o.po); continue; }
      if (o.port === port) continue;
      await db.update('plan_orders', { id }, { port, updated_at: new Date().toISOString() });
      moved.push(o);
    }
    for (const [sid, list] of Object.entries(moved.reduce((m, o) => ((m[o.supplier_id] = m[o.supplier_id] || []).push(o), m), {}))) {
      const pos = [...new Set(list.map((o) => o.po))].join(', ');
      await db.insert('supplier_activities', { supplier_id: sid, type: 'Note', summary: `Loading port changed to ${PM.PORT_GEO[port].name} for PO ${pos} (container planning, from ${list.map((o) => portName(o.port) || o.port).filter((v, i, a) => a.indexOf(v) === i).join(' / ')}).`, }).catch(() => null);
    }
    res.json({ ok: true, moved: moved.map((o) => ({ id: o.id, from: o.port })), skipped });
  }));
  router.post(`${BASE}/map/geo`, G(async (req, res) => {
    const { fields: f } = await parseForm(req);
    const back = `${BASE}?view=map${/^(w[1-4]|all)$/.test(f.by || '') ? `&by=${f.by}` : ''}`;
    if (!PM.CITY[f.city] || !f.supplier_id) { flash(res, 'error', 'Choose a city'); return res.redirect(back); }
    try { await db.update('suppliers', { id: f.supplier_id }, { geo_city: f.city }); flash(res, 'ok', `Location set: ${PM.CITY[f.city].en}`); }
    catch (e) { console.error('Saving supplier city failed:', e.message); flash(res, 'error', 'Run the supplier location SQL in Supabase first (supabase/schema.sql: suppliers.geo_city).'); }
    res.redirect(back);
  }));

  // ── import ────────────────────────────────────────────────────────────────
  // lines read by AI → defaults (port, CBM) and the change list against what's already planned
  async function prepare(supplier, lines) {
    // default port: from the documents, else the supplier's usual FOB port
    let defPort = null;
    {
      const prods = await db.list('products', { filters: { supplier_id: supplier.id }, select: 'fob_port' }).catch(() => []);
      const cnt = {}; for (const p of prods) { const c = SC.portCode(p.fob_port); if (c) cnt[c] = (cnt[c] || 0) + 1; }
      defPort = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    }
    for (const o of lines) if (!o.port && defPort) { o.port = defPort; o.port_from_supplier = true; }
    await PL.estimateCbm(db, supplier.id, lines);
    const existing = await db.list('plan_orders', { filters: { supplier_id: supplier.id } }).catch(() => []);
    const d = PL.diff(lines, existing);
    return d;
  }
  function checkPage(req, res, { supplier, created = false, aiName = null, notes = [], d, source, inboxId = null, from = null }) {
    const count = (c) => d.filter((x) => x.change === c).length;
    const portOpts = (sel) => html`<option value="">To confirm</option>${SC.ORIGINS.map((p) => html`<option value="${p.code}" ${p.code === sel ? raw('selected') : ''}>${p.name}</option>`)}`;
    res.html(page({
      title: 'Check orders · Container planning', nav: adminNav('orders-import'), wide: true, req,
      body: html`<p><a href="${BASE}/import">‹ Back</a></p><h1>Check what AI read</h1>${from ? html`<p class="sub">From email: ${from}</p>` : ''}
        <p class="muted">${created ? html`New supplier: <b>${supplier.name}</b>` : supplier.name}${aiName && supplier && aiName.toLowerCase() !== supplier.name.toLowerCase() ? html` · document names <b>${aiName}</b>` : ''} · ${notes.join(' · ')}</p>
        ${checkTiles(PL.docChecks(d))}
        <div class="cp-chips"><span class="cp-tag ok">${count('new')} new</span><span class="cp-tag plan">${count('updated')} updated</span><span class="cp-tag done">${count('same')} unchanged</span>${d.some((x) => !x.cbm) ? html`<span class="cp-tag wait">${d.filter((x) => !x.cbm).length} without CBM</span>` : ''}</div>
        <form method="post" action="${BASE}/save" data-busy class="card">
          <input type="hidden" name="supplier_id" value="${supplier.id}"><input type="hidden" name="n" value="${d.length}">
          <input type="hidden" name="source" value="${source}">${inboxId ? html`<input type="hidden" name="inbox_id" value="${inboxId}">` : ''}
          <div class="table-wrap"><table class="list cp-review"><thead><tr><th>Save</th><th>PO</th><th>SKU</th><th>Product</th><th class="r">Qty</th><th class="r">Cost / pc</th><th class="r">CBM</th><th>Ready</th><th>Status</th><th>Waiting on us</th><th>Port</th><th>Change</th></tr></thead>
          <tbody>${d.map((o, i) => html`<tr class="${o.change}">
            <td><input type="checkbox" name="r${i}_on" value="1" ${o.change === 'same' ? '' : raw('checked')} aria-label="Save line ${i + 1}"><input type="hidden" name="r${i}_json" value="${JSON.stringify(o)}"></td>
            <td><input name="r${i}_po" value="${o.po}" class="w-po"></td>
            <td><input name="r${i}_sku" value="${o.sku || ''}" class="w-sku" placeholder="—" aria-label="SKU"></td>
            <td><input name="r${i}_product" value="${o.product || ''}" class="w-prod" placeholder="(whole PO)"></td>
            <td class="r"><input name="r${i}_qty" value="${o.qty ?? ''}" class="w-num" inputmode="numeric">${o.parts ? html`<div class="sub" title="${`Printed on ${o.parts.length} lines${o.line_nos?.length ? ` (No. ${o.line_nos.join(', ')})` : ''} — added together`}">${o.parts.map(pcs).join(' + ')}</div>` : ''}</td>
            <td class="r"><input name="r${i}_price" value="${o.unit_price ?? ''}" class="w-num" inputmode="decimal" placeholder="—" aria-label="Cost per piece">${(o.amount_off || []).map((x) => html`<div class="pk-off" title="qty or cost misread">${x.line_no ? `No. ${x.line_no}: ` : ''}${pcs(x.qty)} × ${x.price} = ${usd(x.calc)}, printed ${usd(x.printed)}</div>`)}</td>
            <td class="r"><input name="r${i}_cbm" value="${o.cbm ?? ''}" class="w-num ${o.cbm_estimated ? 'est' : ''}" inputmode="decimal" title="${o.cbm_estimated ? 'Estimated from carton size' : ''}"></td>
            <td><input type="date" name="r${i}_ready" value="${o.ready_date || ''}"></td>
            <td><input name="r${i}_status" value="${o.production_status || ''}" class="w-st"></td>
            <td><input name="r${i}_pending" value="${o.pending_from_us || ''}" class="w-st"></td>
            <td><select name="r${i}_port">${portOpts(o.port)}</select></td>
            <td>${o.parts ? html`<span class="cp-tag pk-cmb">${o.parts.length} PO lines combined</span> ` : ''}${o.change === 'new' ? html`<span class="cp-tag ok">New</span>` : o.change === 'same' ? html`<span class="cp-tag done">Unchanged</span>` : html`<span class="cp-tag plan">Updated</span><div class="sub">${o.changes.map((c) => `${c.field}: ${c.from} → ${c.to}`).join(' · ')}</div>`}</td></tr>`)}</tbody></table></div>
          <p class="sub">Lines with no SKU and no product update every line of that PO (ready date, status). Orange CBM is calculated from the carton size. New products are added to the supplier's product list with this cost.</p>
          <div class="oi-acts"><button class="btn">${PL.docChecks(d).some((c) => !c.ok) ? 'Save anyway' : 'Save checked lines'}</button>${inboxId ? html`<button class="link small" form="oi-discard">Discard this email</button>` : ''}</div>
        </form>${inboxId ? html`<form id="oi-discard" method="post" action="${BASE}/import/inbox/${inboxId}/discard" data-confirm="Discard this email import? Its lines won't be saved."></form>` : ''}`,
    }));
  }

  router.get(`${BASE}/import`, G(async (req, res) => {
    const all = await db.list('suppliers', { select: 'id,name,country,contact_name,email,active', order: 'name.asc' });
    const sups = SAM.pickableSuppliers(all, req.query.supplier);
    const inbox = (await db.list('order_imports', { order: 'created_at.desc' }).catch(() => [])).filter((x) => x.status === 'pending');
    const supName = Object.fromEntries(all.map((x) => [x.id, x.name]));
    const addr = `orders@${inboundDomain()}`;
    const inboxCard = html`<section class="card oi-box"><div class="oi-h"><h2 class="sec">From email ${inbox.length ? html`<span class="cp-tag wait">${inbox.length} to check</span>` : ''}</h2>
        <span class="sub">Forward or CC new POs to <b class="cu-mono">${addr}</b> <button type="button" class="btn small ghost" data-copy-text="${addr}">Copy</button></span></div>
      ${inbox.length ? html`<div class="oi-list">${inbox.map((x) => { const pos = [...new Set((x.lines || []).map((l) => l.po).filter(Boolean))]; return html`<div class="oi-r">
          <div><b>${pos.length ? `PO ${pos.slice(0, 4).join(', ')}${pos.length > 4 ? ` +${pos.length - 4}` : ''}` : x.subject || 'Email'}</b>
          <div class="sub">${x.supplier_id ? supName[x.supplier_id] || 'Supplier' : html`<span class="oi-nos">${x.supplier_name ? `“${x.supplier_name}” — not matched` : 'Supplier to choose'}</span>`} · ${(x.lines || []).length} line${(x.lines || []).length === 1 ? '' : 's'} · ${(x.files || []).length} file${(x.files || []).length === 1 ? '' : 's'} · ${PL.short(String(x.created_at).slice(0, 10))}${x.from_email ? ` · from ${String(x.from_email).replace(/<.*>/, '').replace(/"/g, '').trim() || x.from_email}` : ''}</div></div>
          <span class="r"><form method="post" action="${BASE}/import/inbox/${x.id}/discard" class="inline" data-confirm="Discard this email import? Its lines won't be saved."><button class="link small">Discard</button></form><a class="btn small" href="${BASE}/import/inbox/${x.id}">Check &amp; save</a></span></div>`; })}</div>` : html`<p class="sub oi-empty">Nothing waiting. A PO sent to this address is read by AI and waits here until you check it — nothing is saved on its own.</p>`}
    </section>`;
    res.html(page({
      title: 'Import orders · Container planning', nav: adminNav('orders-import'), flash: takeFlash(req, res), wide: true, req,
      body: html`<p><a href="${BASE}">‹ Container planning</a></p><h1>Import orders</h1>
        <p class="muted">Drop the supplier's open-order report, PO or production status (Excel, PDF, screenshot, or pasted email). AI reads every line; you check it before it is saved.</p>
        ${inboxCard}
        <form method="post" action="${BASE}/import" enctype="multipart/form-data" data-busy class="cp-import">
          <section class="card"><h2 class="sec">1 · Supplier</h2>${SAM.supplierPicker(sups, req.query.supplier || '')}
            <label class="cp-new">Or a new supplier <input name="new_supplier" placeholder="Company name" autocomplete="off"></label></section>
          <section class="card"><h2 class="sec">2 · Documents</h2>
            <div class="mdrop" data-filebox><div class="mdrop-box"><input type="file" name="file" multiple accept=".xlsx,.xls,.csv,.pdf,.png,.jpg,.jpeg,.webp" aria-label="Choose order files"><span class="dz-main" data-main>Drag &amp; drop, paste a screenshot, or choose files</span><span class="dz-hint">Excel · CSV · PDF · photo · up to 20 MB</span></div><ul class="dz-list" data-list></ul><p class="dz-note" data-note role="status"></p></div>
            <label class="cp-paste">Or paste an email / table<textarea name="text" rows="4" placeholder="Paste the supplier's update"></textarea></label>
            <button class="btn" ${AI.enabled() ? '' : raw('disabled title="Set ANTHROPIC_API_KEY"')}>Read with AI</button></section>
        </form>`,
    }));
  }));

  router.post(`${BASE}/import`, G(async (req, res) => {
    const { fields, files } = await parseForm(req, { limitBytes: 80 * 1024 * 1024 });
    const back = (m) => { flash(res, 'error', m); res.redirect(`${BASE}/import${fields.supplier_id ? `?supplier=${encodeURIComponent(fields.supplier_id)}` : ''}`); };
    const newName = String(fields.new_supplier || '').trim().slice(0, 200);
    let supplier = fields.supplier_id ? await db.get('suppliers', fields.supplier_id) : null;
    if (!supplier && !newName) return back('Choose a supplier or type a new one');
    let created = false;
    if (!supplier) {   // a new supplier is created now, so its documents can be stored with it
      supplier = (await db.list('suppliers', { select: 'id,name' })).find((x) => x.name.trim().toLowerCase() === newName.toLowerCase()) || null;
      if (!supplier) { supplier = await db.insert('suppliers', { name: newName, crm_status: 'Active', created_via: 'planning' }).catch(() => db.insert('suppliers', { name: newName })); created = true; }
    }
    const docs = (files.file ? [].concat(files.file) : []).filter((f) => f.buffer?.length);
    const text = String(fields.text || '').trim();
    if (!docs.length && text.length < 10) return back('Add a file or paste the update');
    let lines = []; const notes = []; let aiName = null;
    for (const f of docs) {
      try { const r = await PL.readOrders({ name: f.name, buffer: f.buffer }); f.pos = r.orders.map((o) => o.po); lines = lines.concat(r.orders); aiName = aiName || r.supplierName; notes.push(`${f.name}: ${r.orders.length} lines`); }
      catch (e) { notes.push(`${f.name}: could not be read (${String(e.message).slice(0, 120)})`); }
    }
    if (text.length >= 10) { try { const r = await PL.readOrders({ name: 'Pasted text', text }); lines = lines.concat(r.orders); aiName = aiName || r.supplierName; notes.push(`Pasted text: ${r.orders.length} lines`); } catch (e) { notes.push(`Pasted text: could not be read (${String(e.message).slice(0, 120)})`); } }
    // keep every uploaded document, linked to the POs found in it
    const stored = await PL.storeFiles(db, supplier.id, docs, { batch: `imp-${Date.now().toString(36)}`, by: req.staff?.name || 'Owner' }).catch((e) => ({ saved: [], errors: [e.message] }));
    if (stored.saved.length) notes.push(`${stored.saved.length} file${stored.saved.length === 1 ? '' : 's'} stored`);
    if (stored.errors.length) notes.push(stored.errors.join(' · '));
    if (!lines.length) { flash(res, stored.saved.length ? 'warn' : 'error', `No order lines found. ${notes.join(' · ')}`); return res.redirect(stored.saved.length ? `${BASE}?view=docs&supplier=${supplier.id}` : `${BASE}/import`); }
    const d = await prepare(supplier, lines);
    checkPage(req, res, { supplier, created, aiName, notes, d, source: docs.map((f) => f.name).join(', ') || 'Pasted text' });
  }));

  router.post(`${BASE}/dedupe`, G(async (req, res) => {
    const n = await PL.mergeDuplicates(db);
    flash(res, 'ok', n ? `Merged ${n} duplicate line${n === 1 ? '' : 's'}` : 'No duplicates found');
    res.redirect(BASE);
  }));

  // ── POs that arrived by email (orders@…): check and save like an upload ──
  const getImp = async (id) => { const x = await db.get('order_imports', id).catch(() => null); if (!x) throw new HttpError(404, 'Email import not found'); return x; };
  router.get(`${BASE}/import/inbox/:id`, G(async (req, res) => {
    const imp = await getImp(req.params.id);
    if (imp.status !== 'pending') { flash(res, 'warn', imp.status === 'saved' ? 'This email was already saved' : 'This email import was discarded'); return res.redirect(`${BASE}/import`); }
    const supplier = await db.get('suppliers', String(req.query.supplier || imp.supplier_id || '')).catch(() => null);
    const from = [imp.from_email, imp.subject ? `“${imp.subject}”` : ''].filter(Boolean).join(' · ');
    if (!supplier) {
      const all = await db.list('suppliers', { select: 'id,name,country,contact_name,email,active', order: 'name.asc' });
      return res.html(page({ title: 'Choose the supplier · Import orders', nav: adminNav('orders-import'), req, flash: takeFlash(req, res),
        body: html`<p><a href="${BASE}/import">‹ Import orders</a></p><h1>Which supplier is this PO for?</h1>
          <p class="muted">${from}${imp.supplier_name ? html` · the PO names <b>${imp.supplier_name}</b>` : ''} · ${(imp.lines || []).length} lines read</p>
          <form method="get" action="${BASE}/import/inbox/${imp.id}" class="card">${SAM.supplierPicker(SAM.pickableSuppliers(all, ''), '')}<button class="btn">Continue</button></form>
          <form method="post" action="${BASE}/import/inbox/${imp.id}/supplier" class="card"><label class="cp-new">Or a new supplier <input name="new_supplier" value="${imp.supplier_name || ''}" required></label><button class="btn ghost">Create and continue</button></form>` }));
    }
    if (!(imp.lines || []).length) { flash(res, 'warn', `No order lines were read from this email — ${(imp.notes || []).join(' · ') || 'try Import orders with the file'}`); return res.redirect(`${BASE}/import`); }
    const lines = JSON.parse(JSON.stringify(imp.lines));
    const d = await prepare(supplier, lines);
    checkPage(req, res, { supplier, aiName: imp.supplier_name, notes: imp.notes || [], d, source: (imp.files || []).map((f) => f.name).join(', ') || 'Email', inboxId: imp.id, from });
  }));
  router.post(`${BASE}/import/inbox/:id/supplier`, G(async (req, res) => {
    const imp = await getImp(req.params.id); const { fields } = await parseForm(req);
    const name = String(fields.new_supplier || '').trim().slice(0, 200); if (!name) throw new HttpError(400, 'Type the supplier name');
    const sup = (await db.list('suppliers', { select: 'id,name' })).find((x) => x.name.trim().toLowerCase() === name.toLowerCase()) || await db.insert('suppliers', { name, crm_status: 'Active', created_via: 'planning' }).catch(() => db.insert('suppliers', { name }));
    await db.update('order_imports', { id: imp.id }, { supplier_id: sup.id, matched_by: 'chosen' });
    res.redirect(`${BASE}/import/inbox/${imp.id}`);
  }));
  router.post(`${BASE}/import/inbox/:id/discard`, G(async (req, res) => {
    const imp = await getImp(req.params.id); await OI.close(db, imp, 'discarded', req.staff?.name || 'Owner');
    flash(res, 'ok', 'Email import discarded'); res.redirect(`${BASE}/import`);
  }));

  router.post(`${BASE}/save`, G(async (req, res) => {
    const { fields } = await parseForm(req, { limitBytes: 8 * 1024 * 1024 });
    let supplier = fields.supplier_id ? await db.get('suppliers', fields.supplier_id) : null;
    if (!supplier) {
      const name = String(fields.new_supplier || '').trim().slice(0, 200);
      if (!name) throw new HttpError(400, 'Choose a supplier');
      const existing = (await db.list('suppliers', { select: 'id,name' })).find((s) => s.name.trim().toLowerCase() === name.toLowerCase());
      supplier = existing || await db.insert('suppliers', { name, crm_status: 'Active', created_via: 'planning' }).catch(() => db.insert('suppliers', { name }));
    }
    const n = Math.min(2000, Number(fields.n) || 0);
    const lines = []; const all = [];
    for (let i = 0; i < n; i++) {
      if (fields[`r${i}_on`] !== '1') { try { const o = JSON.parse(fields[`r${i}_json`] || '{}'); if (o.po) all.push(o); } catch { /* ignore */ } continue; }
      let o = {}; try { o = JSON.parse(fields[`r${i}_json`] || '{}'); } catch { /* ignore */ }
      const num = (v) => { const x = Number(String(v || '').replace(/[^0-9.\-]/g, '')); return String(v || '').trim() && Number.isFinite(x) ? x : null; };
      const cbm = num(fields[`r${i}_cbm`]);
      lines.push({ ...o, po: String(fields[`r${i}_po`] || o.po || '').trim().slice(0, 60), sku: String(fields[`r${i}_sku`] ?? o.sku ?? '').trim().slice(0, 80) || null, product: String(fields[`r${i}_product`] || '').trim().slice(0, 300) || String(fields[`r${i}_sku`] ?? o.sku ?? '').trim().slice(0, 300) || null,
        qty: num(fields[`r${i}_qty`]), unit_price: num(fields[`r${i}_price`]), currency: o.currency || (num(fields[`r${i}_price`]) ? 'USD' : null), cbm, cbm_estimated: !!o.cbm_estimated && cbm === o.cbm, ready_date: PL.isoDay(fields[`r${i}_ready`]),
        production_status: String(fields[`r${i}_status`] || '').trim().slice(0, 120) || null, pending_from_us: String(fields[`r${i}_pending`] || '').trim().slice(0, 200) || null,
        port: SC.PORT[fields[`r${i}_port`]] ? fields[`r${i}_port`] : null });
    }
    const valid = lines.filter((o) => o.po); all.push(...valid);   // the totals check counts unticked (unchanged) lines too
    if (!valid.length) { flash(res, 'warn', 'No lines were checked'); return res.redirect(`${BASE}/import?supplier=${supplier.id}`); }
    const batch = `imp-${Date.now().toString(36)}`;
    const r = await PL.save(db, supplier.id, valid, { batch, sourceName: String(fields.source || '').slice(0, 200), checkLines: all });
    // an email import: keep its files with the supplier's documents (linked to the POs) and close it
    const imp = fields.inbox_id ? await db.get('order_imports', String(fields.inbox_id)).catch(() => null) : null;
    if (imp && imp.status === 'pending') {
      const fs = await OI.filesOf(db, imp);
      if (fs.length) await PL.storeFiles(db, supplier.id, fs.map((f) => ({ ...f, pos: f.pos?.length ? f.pos : valid.map((o) => o.po) })), { batch, by: req.staff?.name || 'Owner' }).catch(() => null);
      await db.update('order_imports', { id: imp.id }, { supplier_id: supplier.id });
      await OI.close(db, imp, 'saved', req.staff?.name || 'Owner');
      await db.docs.remove((imp.files || []).map((f) => f.path)).catch(() => null);
    }
    flash(res, (r.checks || []).some((c) => c.has && !c.ok) ? 'warn' : 'ok', `${supplier.name}: ${r.added} new, ${r.updated} updated${r.same ? `, ${r.same} unchanged` : ''}${checkFlash(r.checks)}`);
    res.redirect(`${BASE}?supplier=${supplier.id}`);
  }));

  router.post(`${BASE}/:id/edit`, G(async (req, res) => {
    const { fields: f } = await parseForm(req);
    const o = await db.get('plan_orders', req.params.id); if (!o) throw new HttpError(404, 'Not found');
    const num = (v) => { const x = Number(String(v ?? '').replace(/[^0-9.\-]/g, '')); return String(v ?? '').trim() && Number.isFinite(x) ? x : null; };
    const t = (v, n) => String(v ?? '').trim().slice(0, n) || null;
    const port = SC.PORT[f.port] ? f.port : null;
    const shared = { port, ready_date: PL.isoDay(f.ready_date), production_status: t(f.production_status, 120), inspection_date: PL.isoDay(f.inspection_date), ...(PL.isoDay(f.inspection_date) ? { inspection_note: null } : {}), pending_from_us: t(f.pending_from_us, 200), shipped: f.shipped === '1' };
    const own = { product: t(f.product, 300), qty: num(f.qty), cbm: num(f.cbm), notes: t(f.notes, 1000) };
    const size = String(f.carton_size || '').match(/(\d+(?:[.,]\d+)?)\D+(\d+(?:[.,]\d+)?)\D+(\d+(?:[.,]\d+)?)/);
    if (f.unit_price !== undefined) own.unit_price = num(f.unit_price);
    if (f.units_per_carton !== undefined) {
      Object.assign(own, { units_per_carton: num(f.units_per_carton), carton_gw_kg: num(f.carton_gw_kg) });
      const [l, w, h] = size ? size.slice(1, 4).map((x) => Number(x.replace(',', '.'))) : [null, null, null];
      Object.assign(own, { carton_l_cm: l, carton_w_cm: w, carton_h_cm: h });
    }
    const was = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
    const packChanged = PL.PACK.some((k) => own[k] !== undefined && own[k] !== was(o[k])) || own.qty !== was(o.qty);
    if (own.cbm !== was(o.cbm)) own.cbm_estimated = false;
    else if (packChanged && own.carton_l_cm && own.carton_w_cm && own.carton_h_cm) { const v = PL.volumeFrom(own.qty, own); if (v) Object.assign(own, { cbm: v.cbm, cartons: v.cartons, gross_kg: v.gross_kg, cbm_estimated: true }); }
    const now = new Date().toISOString();
    await db.update('plan_orders', { id: o.id }, { ...shared, ...own, updated_at: now });
    await PL.fillVolumes(db, o.supplier_id).catch(() => 0);
    let extra = 0;
    if (f.all_po === '1') {
      for (const x of await db.list('plan_orders', { filters: { supplier_id: o.supplier_id } })) {
        if (x.id === o.id || PL.normPo(x.po) !== PL.normPo(o.po)) continue;
        await db.update('plan_orders', { id: x.id }, { ...shared, updated_at: now }); extra++;
      }
    }
    if (f.all_port === '1' && port) {
      for (const x of await db.list('plan_orders', { filters: { supplier_id: o.supplier_id } })) {
        if (x.id === o.id || x.port || x.shipped) continue;
        await db.update('plan_orders', { id: x.id }, { port, updated_at: now }); extra++;
      }
    }
    flash(res, 'ok', `${o.po} saved${extra ? ` (+${extra} other line${extra === 1 ? '' : 's'})` : ''}`);
    const back = String(f.back || '');
    res.redirect(back.startsWith(BASE) || back.startsWith('/admin/orders') ? back : BASE);
  }));

  router.post(`${BASE}/:id/shipped`, G(async (req, res) => {
    await parseForm(req).catch(() => null);
    const o = await db.get('plan_orders', req.params.id); if (!o) throw new HttpError(404, 'Not found');
    await db.update('plan_orders', { id: o.id }, { shipped: !o.shipped, updated_at: new Date().toISOString() });
    flash(res, 'ok', `${o.po} ${o.shipped ? 'back to open' : 'marked shipped'}`);
    res.redirect(`${BASE}?view=table`);
  }));
  router.post(`${BASE}/:id/delete`, G(async (req, res) => {
    const { fields } = await parseForm(req).catch(() => ({ fields: {} }));
    const o = await db.get('plan_orders', req.params.id).catch(() => null);
    await db.remove('plan_orders', { id: req.params.id });
    flash(res, 'ok', o ? `Deleted ${o.po}${o.product ? ` · ${o.product}` : ''}` : 'Order line deleted');
    const back = String(fields.back || '');
    if (back.startsWith('/admin/orders/view')) {
      const left = o ? (await db.list('plan_orders', { filters: { supplier_id: o.supplier_id } })).filter((x) => PL.normPo(x.po) === PL.normPo(o.po)).length : 1;
      return res.redirect(left ? back : '/admin/orders');
    }
    res.redirect(back.startsWith(BASE) ? back : `${BASE}?view=table`);
  }));

  // re-read the PO on file (PO page "Fix from the PO"): AI reads it again, lines are updated, totals checked
  router.post(`${BASE}/po-recheck`, G(async (req, res) => {
    const { fields } = await parseForm(req);
    const supplier = await db.get('suppliers', String(fields.supplier_id || '')).catch(() => null); if (!supplier) throw new HttpError(404, 'Supplier not found');
    const po = String(fields.po || '').trim();
    const backTo = String(fields.back || '').startsWith('/admin/orders/view') ? String(fields.back) : `/admin/orders/view?supplier=${encodeURIComponent(supplier.id)}&po=${encodeURIComponent(po)}`;
    const done = (t, m) => { flash(res, t, m); res.redirect(backTo); };
    if (!AI.enabled()) return done('warn', 'AI is not configured');
    const chk = await PL.poCheck(db, supplier.id, po);
    const files = (await db.list('plan_files', { filters: { supplier_id: supplier.id } }).catch(() => [])).filter((f) => (f.pos || []).some((x) => PL.normPo(x) === PL.normPo(po)) && /\.(pdf|png|jpe?g|webp|xlsx|xlsm|csv)$/i.test(f.name || ''));
    const byDate = (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''));
    const f = files.find((x) => chk && x.name === chk.file_name) || files.filter((x) => /^(PO|PI|Proforma invoice)$/i.test(x.kind || '') || /\bp\.?o\b|purchase|proforma|\bpi\b/i.test(x.name)).sort((a, b) => (b.signed ? 1 : 0) - (a.signed ? 1 : 0) || byDate(a, b))[0];
    if (!f) return done('warn', `No PO file on ${po} to read — upload the PO in Documents`);
    const buffer = await db.docs.download(f.path);
    const r = await PL.readOrders({ name: f.name, buffer, defaultPo: po, hint: `This document is a purchase order from ${supplier.name}. It belongs to PO ${po}. Record one line per printed line with its quantity, cost and amount.` });
    const lines = r.orders.filter((o) => PL.normPo(o.po) === PL.normPo(po));
    if (!lines.length) return done('warn', `AI found no lines for ${po} in ${f.name}`);
    for (const o of lines) if (!o.port) o.port = null;
    const s = await PL.save(db, supplier.id, lines, { batch: `doc-${Date.now().toString(36)}`, sourceName: f.name });
    done((s.checks || []).some((c) => c.has && !c.ok) ? 'warn' : 'ok', `Re-read ${f.name}: ${s.added} new, ${s.updated} updated${checkFlash(s.checks)}`);
  }));

  router.post(`${BASE}/files`, G(async (req, res) => {
    const { fields, files } = await parseForm(req, { limitBytes: 120 * 1024 * 1024 });
    const supplier = fields.supplier_id ? await db.get('suppliers', fields.supplier_id) : null;
    const back = (t, m, q = '') => { flash(res, t, m); const b = String(fields.back || ''); res.redirect(b.startsWith('/admin/orders') ? `${b.split('#')[0]}#docs` : `${BASE}?view=docs${q}`); };
    if (!supplier) return back('error', 'Choose a supplier');
    const docs = (files.file ? [].concat(files.file) : []).filter((f) => f.buffer?.length);
    if (!docs.length) return back('error', 'Choose at least one file', `&supplier=${supplier.id}`);
    const typed = String(fields.pos || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
    let read = null; const unread = [];
    const kind = PL.DOC_KINDS.includes(fields.kind) ? fields.kind : null;
    // a customs entry summary (CBP 7501): read, link and check it on the Customs page
    if (kind === 'Customs entry') {
      const CU = require('../customs');
      try {
        const e = await CU.createEntry(db, config, { files: docs, source: 'upload', poHint: typed, by: req.staff?.name || 'Owner' });
        flash(res, 'ok', 'Customs entry read — check it and save.');
        return res.redirect(`/admin/logistics/customs?review=${e.id}`);
      } catch (err) { if (err.status !== 400 && !CU.missingTable(err)) throw err; return back('warn', CU.missingTable(err) ? 'Run the customs SQL in Supabase first.' : err.message, `&supplier=${supplier.id}`); }
    }
    if (fields.read === '1' && AI.enabled()) {
      const lines = [];
      for (const f of docs) {
        if (!/\.(pdf|png|jpe?g|webp|gif|xlsx|xlsm|xls|csv)$/i.test(f.name || '')) continue;
        const k = kind || PL.guessKind(f.name, typed);
        const hint = [`This document is a ${/packing/i.test(k) ? 'packing list' : k === 'PO' ? 'purchase order' : k.toLowerCase()} from ${supplier.name}.`,
          typed.length ? `It belongs to PO ${typed.join(', ')}; use that PO number for lines that do not show one.` : '',
          'Record one line per product with its order quantity, and the export-carton packing when shown: pieces per carton, the size of ONE carton (L×W×H in cm), gross and net kg of ONE carton, and the number of cartons.',
          /packing/i.test(k) ? 'Totals of cartons, m³ and kg per product go in cartons, cbm and gross_kg.' : 'Do not copy a carton or volume total that is not printed.'].filter(Boolean).join(' ');
        try { const r = await PL.readOrders({ name: f.name, buffer: f.buffer, hint, defaultPo: typed.length === 1 ? typed[0] : '' }); f.pos = [...new Set([...typed, ...r.orders.map((o) => o.po)])]; lines.push(...r.orders.map((o) => (/packing/i.test(k) ? { ...o, fromPackingList: true } : o))); }
        catch { unread.push(f.name); }
      }
      if (lines.length) { for (const o of lines) if (!o.port) o.port = null; read = await PL.save(db, supplier.id, lines, { batch: `doc-${Date.now().toString(36)}`, sourceName: docs.map((f) => f.name).join(', ') }); }
    }
    const r = await PL.storeFiles(db, supplier.id, docs, { pos: typed, kind, by: req.staff?.name || 'Owner', signed: fields.signed === '1' }).catch(async (e) => { if (!/signed/i.test(e.message)) throw e; return PL.storeFiles(db, supplier.id, docs, { pos: typed, kind, by: req.staff?.name || 'Owner' }); });
    const readText = read ? ` · AI read ${read.added} new line${read.added === 1 ? '' : 's'}, ${read.updated} updated${read.products ? ` · added to ${supplier.name}'s products: ${read.productNames.join(', ')}` : ''}${read.volumes ? ` · volume calculated for ${read.volumes}` : ''}${read.catalog ? ` · packing saved to ${read.catalog} product${read.catalog === 1 ? '' : 's'} in the product list` : ''}${checkFlash(read.checks)}` : fields.read === '1' && AI.enabled() && !unread.length ? ' · AI found no product lines' : '';
    back(r.errors.length || unread.length || (read?.checks || []).some((c) => c.has && !c.ok) ? 'warn' : 'ok', `${r.saved.length ? `${r.saved.length} document${r.saved.length === 1 ? '' : 's'} stored for ${supplier.name}` : 'No new documents stored'}${r.skipped?.length ? ` · already stored: ${r.skipped.join(', ')}` : ''}${readText}${unread.length ? ` · could not read ${unread.join(', ')}` : ''}${r.errors.length ? ` · ${r.errors.join(' · ')}` : ''}`, `&supplier=${supplier.id}`);
  }));
  router.get(`${BASE}/files/:id`, G(async (req, res) => {
    const f = await db.get('plan_files', req.params.id); if (!f) throw new HttpError(404, 'Document not found');
    const buf = await db.docs.download(f.path);
    // email attachments often arrive as application/octet-stream: fall back to the file name
    const EXT = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
    const ext = (String(f.name || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1];
    const type = !f.content_type || /octet-stream|binary/i.test(f.content_type) ? EXT[ext] || 'application/octet-stream' : f.content_type;
    const inline = req.query.inline === '1' && /^(image\/(png|jpeg|webp|gif)|application\/pdf)$/.test(type);
    const head = { 'Content-Type': type, 'Content-Length': buf.length, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
    // the preview window shows it in a frame on our own page (the site default forbids framing)
    if (inline) Object.assign(head, { 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': type === 'application/pdf' ? "frame-ancestors 'self'" : "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'" });
    res.writeHead(200, head);
    res.end(buf);
  }));
  router.post(`${BASE}/files/:id/delete`, G(async (req, res) => {
    const { fields } = await parseForm(req).catch(() => ({ fields: {} }));
    const ST = require('../staff'); if (!ST.can(ST.current()?.role, 'delete')) throw new HttpError(403, 'Only an admin can delete documents');
    const f = await db.get('plan_files', req.params.id);
    if (f) { await db.docs.remove([f.path]).catch(() => null); await db.remove('plan_files', { id: f.id }); }
    flash(res, 'ok', f ? `Deleted ${f.name}` : 'Document deleted');
    const b = String(fields?.back || '');
    res.redirect(b.startsWith('/admin/orders') ? `${b.split('#')[0]}#docs` : `${BASE}?view=docs${f ? `&supplier=${f.supplier_id}` : ''}`);
  }));

  router.get(`${BASE}.csv`, G(async (req, res) => {
    const { orders, sups } = await load();
    const esc = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const rows = [['Supplier', 'PO', 'Product', 'SKU', 'Qty', 'Cartons', 'CBM', 'CBM estimated', 'Gross kg', 'Ready', 'Inspection', 'Status', 'Waiting on Lulyboo', 'Port', 'Shipped'],
      ...orders.map((o) => [sups[o.supplier_id]?.name, o.po, o.product, o.sku, o.qty, o.cartons, o.cbm, o.cbm_estimated ? 'yes' : '', o.gross_kg, o.ready_date, o.inspection_date || o.inspection_note, o.production_status, o.pending_from_us, portName(o.port) || o.port_text, o.shipped ? 'yes' : ''])];
    const body = '﻿' + rows.map((r) => r.map(esc).join(',')).join('\r\n');
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="container-planning-${PL.today()}.csv"` });
    res.end(body);
  }));
}

module.exports = planningRoutes;
module.exports.editDialog = editDialog;
module.exports.editBtn = editBtn;
