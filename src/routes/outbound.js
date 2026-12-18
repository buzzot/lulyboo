'use strict';
// Outbound shipments (retail orders picked up from our warehouse).
// Warehouse (phone / tablet, role "warehouse"):
//   GET  /admin/whs                      pick-ups: loading now, today, coming up, shipped today
//   GET  /admin/whs/:id                  1. Build pallets: items to pick, pallets (photo each), routing plan vs built
//   POST /admin/whs/:id/pallet           a pallet: cartons per item, weight / height, photo of the wrapped pallet (required)
//   POST /admin/whs/:id/pallet/:n/remove
//   GET  /admin/whs/:id/load             2. Load truck: tick pallets, truck photo, signed BOL, trailer / seal
//   POST /admin/whs/:id/pallet/:n/tick   tick / untick (from the phone, no reload)
//   POST /admin/whs/:id/ship             3. truck left → shipped (notice to the office)
//   GET  /admin/whs/bol                  scan a BOL (warehouse manager, admin) → check → its POs on one truck
//   GET  /admin/whs/truck/:load          one truck (POs with the same carrier load #): tick every pallet, one truck photo + signed BOL
//   POST /admin/whs/truck/:load/ship     truck left — ships all its POs
//   GET  /admin/whs/:id/labels.pdf       4×6 pallet labels (?n=2 one pallet · ?c_<line>=17 the pallet being built, from the popup)
//   GET  /admin/whs/:id/report.pdf       shipment report (shipped): routing plan, items, pallets, history
//   GET  /admin/whs/photo/:id?path=      a photo of this order
// Office:
//   GET  /admin/outbound                 list + add orders (paste / drop from the order system → AI reads; or type one)
//   POST /admin/outbound/import | /new
//   GET  /admin/outbound/:id             edit, progress, photos, BOL      POST /admin/outbound/:id (save) | /delete | /reopen | /reset
const { html, raw } = require('../lib/html');
const { parseForm, flash, takeFlash, HttpError } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const PL = require('../planning');
const OB = require('../outbound');
const ST = require('../staff');
const L = require('../whlang');
const AI = require('../ai');
const SV = require('../services');
const { ddSel } = require('./logistics-costs');

// the short name in "Add at least one photo of …"
const SHORT = { 'Photo of the wrapped pallet': 'the wrapped pallet' };
const B = '/admin/whs'; const O = '/admin/outbound';
const fmtN = (n) => Number(n || 0).toLocaleString('en-US');
const by = (req) => req.staff?.name || 'Warehouse';
const cm = (v) => (v ? String(Math.round(v * 10) / 10) : '?');
/** "60/ctn · 50×40×35 cm · 8.2 kg" */
const packTxt = (l) => [l.upc ? `${l.upc}/ctn` : '', l.l && l.w && l.h ? `${cm(l.l)}×${cm(l.w)}×${cm(l.h)} cm` : 'no carton size', l.kg ? `${l.kg} kg` : 'no carton weight'].filter(Boolean).join(' · ');
const FROM = { catalog: 'catalog', link: 'catalog (linked)', po: 'our PO' };
/** First photo (thumbnail URL) per product. */
async function thumbs(db, ids) { ids = [...new Set(ids.filter(Boolean))]; if (!ids.length) return {};
  const imgs = await SV.imagesFor(db, ids).catch(() => ({})); const urls = await db.storage.signedUrls(ids.map((i) => imgs[i]?.[0]?.thumb_path).filter(Boolean)).catch(() => ({}));
  return Object.fromEntries(ids.map((i) => [i, urls[imgs[i]?.[0]?.thumb_path] || null])); }
const flat = (v) => [].concat(v || []).flat().filter((f) => f && f.buffer && f.buffer.length);
const la = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const tm = (v) => (v ? new Date(v).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }) : '');
const stamp = (v) => (v ? new Date(v).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/, (\d{4}),/, ', $1 ·') : '');
const laDay = (v) => (v ? new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }) : '');
const took = (a, b) => { const m = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60000)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };

module.exports = function outboundRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const Tq = (req) => L.tr(L.langOf(req));
  const langSw = (req, T) => { const here = String(req.url || B);
    return html`<div class="wr-lang" role="group" aria-label="Language / Idioma">${L.LANGS.map((l) => html`<a href="${`/admin/wh/lang?l=${l}&back=${encodeURIComponent(here)}`}" class="${T.lang === l ? 'on' : ''}" lang="${l}" ${T.lang === l ? raw('aria-current="true"') : ''}>${l.toUpperCase()}</a>`)}</div>`; };
  const wpage = (req, res, { title, body, back = '', wide = false }) => { const T = Tq(req);
    res.html(page({ title: T(title), req, nav: adminNav('whs'), flash: takeFlash(req, res), wide, uiLang: T.lang,
      body: html`<div class="wr ${wide ? 'wr-wide' : ''}">${back || L.allowed(req) ? html`<div class="wr-top">${back ? html`<a class="wr-back" href="${back}"><span aria-hidden="true">‹</span> ${T('Back')}</a>` : html`<span></span>`}${L.allowed(req) ? langSw(req, T) : ''}</div>` : ''}${body}</div>` })); };
  const load = async (id) => { try { const o = await OB.get(db, id); return OB.complete(o) ? await OB.autoReady(db, o, { config }).catch(() => o) : o; } catch (e) { if (OB.isMissing(e)) throw new HttpError(400, 'Run supabase/outbound.sql in Supabase first'); throw new HttpError(404, 'Order not found'); } };
  const purl = (o, f) => `${B}/photo/${o.id}?path=${encodeURIComponent(f.path)}`;
  // photos already saved on these orders (one truck shares its photos — each shown once)
  const savedOf = (os, k) => { const seen = new Set(); return os.flatMap((x) => (x.load?.[k] || []).map((f) => ({ o: x, f }))).filter(({ f }) => f?.path && !seen.has(f.path) && seen.add(f.path)); };
  const truckUrl = (o) => `${B}/truck/${encodeURIComponent(OB.truckKey(o))}`;
  const palCap = (o, p, T) => { const items = (p.items || []).map((x) => { const l = (o.lines || []).find((y) => y.id === x.line) || {}; return l.sku || l.name || ''; }).filter(Boolean).join(', ');
    return raw(` data-cap="${html`${T.lang === 'es' ? 'Tarima' : 'Pallet'} #${p.n} · ${T.n(p.ctns, 'carton')}`}" data-cap-sub="${html`${stamp(p.at)}`}"${items ? html` data-cap-mid="${items}"` : ''}`); };
  const ph = (o, f, gal, cap = '') => (f ? html`<a class="wr-ph sm" href="${purl(o, f)}" data-preview="${purl(o, f)}" data-type="image" data-gallery="${gal}"${cap} aria-label="${`View ${f.name || 'photo'}`}"><img src="${`${purl(o, f)}&w=thumb`}" alt="" loading="lazy"></a>` : '');
  // live: { o, kind, saved: [{ o, f }] } — each photo is saved the moment it's taken; the ones already saved show as thumbnails
  const snapSaved = (live) => (live ? html`<span class="wr-thumbs" data-snap-saved>${(live.saved || []).map(({ o: so, f }) => html`<span class="wr-th ok" data-snap-path="${f.path}" data-snap-del="${`${B}/${so.id}/snap/remove`}"><img src="${`${purl(so, f)}&w=thumb`}" alt="" loading="lazy"><i class="wr-thok" aria-hidden="true">✓</i><button type="button" class="wr-thx" data-snap-unsave aria-label="Remove photo">×</button></span>`)}</span>` : '');
  const snap = (name, label, sub, multiple, req_, T, extra = '', live = null) => html`<label class="wr-snap ${req_ ? 'sh-req' : ''} ${live && (live.saved || []).length ? 'has' : ''}" data-snap ${req_ ? raw('data-snap-req') : ''} ${live ? raw(`data-snap-up="${B}/${live.o.id}/snap" data-snap-kind="${live.kind}" data-snap-err="${T('Not saved yet — it goes with the form')}"`) : ''}>${snapSaved(live)}<input type="file" name="${name}" accept="image/*" capture="environment" ${multiple ? raw('multiple') : ''} ${name === 'papers' ? raw('data-doc') : ''}><span class="wr-cam" aria-hidden="true">📷</span><b data-l="${T(SHORT[label] || label)}">${T(label)}</b><span class="sub">${T(sub)}</span>${extra ? html`<span class="sh-tip">${T(extra)}</span>` : ''}<span class="wr-thumbs" data-snap-thumbs></span>${multiple ? html`<span class="wr-more" data-snap-more ${live && (live.saved || []).length ? '' : raw('hidden')}>${T('+ Tap to add more')}</span>` : ''}</label>`;
  const when = (o, T) => { const t = la(); const d = o.pickup_date;
    return d === t ? T('Today') : d === PL.addDays(t, 1) ? T('Tomorrow') : d ? `${T.wk(d)} ${T.day(d)}` : T('No date'); };
  // link = false inside a card (the card itself is a link — no link in a link)
  // not enough stock: the warning, and (for the warehouse manager / lead / admin) the decision
  const shortBan = (o, T, req, compact = false) => { const sh = o.short; if (!sh || sh.status === 'found') return '';
    const ls = Object.values(sh.lines || {}).map((x) => `${x.sku} ${x.have}/${x.need}`).join(' · ');
    if (sh.status === 'open') return html`<div class="${`sh-short ${compact ? 'sm' : ''}`}"><b>⚠ ${T('Not enough stock')}</b> <span>${ls} ${T('ctns')} · ${T(OB.SHORT_WHY[sh.reason] || 'Other')}</span>${compact ? '' : html`<span class="sub">${canBol(req) ? T('Decide: ship short, wait for stock, or found') : T('Waiting for the warehouse manager — do not load the truck')}</span>${canBol(req) ? html` <a class="btn small" href="${`${O}/${o.id}#short`}">${T('Decide')} →</a>` : ''}`}</div>`;
    if (compact) return html`<div class="sh-short sm done">${sh.status === 'wait' ? `${T('Waiting for stock')} · ${T('pick-up')} ${T.day(sh.new_date)}` : `${T('Ships short')} · ${ls}`}</div>`;
    return html`<div class="sh-short done"><b>${sh.status === 'wait' ? `⏳ ${T('Waiting for stock')} · ${T('new pick-up')} ${T.day(sh.new_date)}` : `✓ ${T('Ships short')}`}</b> <span>${ls} ${T('ctns')}</span><span class="sub">${T('Decided by')} ${sh.decided_by || '—'}${sh.decision_note ? ` · ${sh.decision_note}` : ''}</span></div>`; };
  const docChips = (o, T, link = true) => { const s = OB.summary(o);
    const lab = o.labels_at ? 'ok' : '';
    return html`<span class="wr-docs">${link ? html`<a class="${`wr-doc ${lab}`}" href="${`${B}/${o.id}/labels.pdf`}" target="_blank" rel="noopener" title="${o.labels_at ? T('Labels printed') : T('Labels not printed yet — our 4×6 labels as a backup')}">${o.labels_at ? '✓ ' : ''}${T('Labels')}</a>` : html`<span class="${`wr-doc ${lab}`}">${o.labels_at ? '✓ ' : ''}${T('Labels')}</span>`}${galChip(o, T, 'pals', (o.pallets || []).filter((p) => p.photo).map((p) => [p.photo, palCap(o, p, T)]), `✓ ${T('Photos')}`, T('Photos'))}${galChip(o, T, 'bol', [...(o.load?.papers || []).map((f, i, a) => [f, raw(` data-cap="${html`BOL · ${big(o, T)}`}" data-cap-sub="${html`${[stamp(f.at), a.length > 1 ? `page ${i + 1} of ${a.length}` : ''].filter(Boolean).join(' · ')}`}"`)]), ...(o.load?.truck || []).map((f) => [f, raw(` data-cap="${html`${T('Truck')}${o.load?.trailer ? ` · ${o.load.trailer}` : ''}`}" data-cap-sub="${html`${stamp(f.at)}`}"`)])], '✓ BOL', 'BOL', (o.load?.papers || []).length)}</span>`; };
  /** A chip that opens its photos in the viewer (first one shown, the rest in the same gallery) — or a plain grey chip when there are none. */
  const galChip = (o, T, kind, list, on, off, ok = list.length) => { if (!list.length || !ok) return html`<span class="wr-doc">${off}</span>`; const g = `${kind}-${o.id}`;
    const a = ([f, cap], hide) => html`<a class="${hide ? '' : 'wr-doc ok'}" ${raw(hide ? 'hidden data-gal-hidden' : '')} href="${purl(o, f)}" data-preview="${purl(o, f)}" data-type="image" data-gallery="${g}"${cap}>${hide ? '' : on}</a>`;
    return html`${a(list[0], false)}${list.slice(1).map((x) => a(x, true))}`; };
  // warehouse screens: the SO is the big number (what the warehouse works by), the customer's PO smaller under it
  const big = (o, T) => (o.po_no ? `PO ${o.po_no}` : o.so_no || T('Order'));
  const small = (o) => (o.so_no && o.po_no ? o.so_no : '');
  const head = (o, T) => html`<div class="wr-chead"><div>${o.customer ? html`<span class="sh-cust">${o.customer}</span>` : ''}<h1>${big(o, T)}</h1><div class="sub">${[small(o), `${T('pick-up')} ${when(o, T)}${o.pickup_time ? ` ${o.pickup_time}` : ''}`].filter(Boolean).join(' · ')}</div>${o.load_no ? html`<div class="sub">${T('Load')} ${o.load_no}</div>` : ''}</div>${docChips(o, T)}</div>`;
  const stagedThumbs = (o, T) => ((o.load?.staged || []).length ? html`<div class="sh-thumbs sh-stg">${o.load.staged.map((f) => html`<a class="sh-th" href="${purl(o, f)}" data-preview="${purl(o, f)}" data-type="image" data-gallery="staged" data-cap="${`${T('Ready')}${o.spot ? ` · ${o.spot}` : ''}`}" data-cap-sub="${stamp(f.at)}"><img src="${`${purl(o, f)}&w=thumb`}" alt="" loading="lazy"></a>`)}</div>` : '');
  const steps = (T, at) => html`<ol class="wr-steps">${['Build pallets', 'Load truck', 'Done'].map((s, i) => html`<li class="${i < at ? 'ok' : i === at ? 'on' : ''}">${T(s)}</li>`)}</ol>`;
  // the warehouse sees cartons and pallets only (no weight to fill in); the office sees the weight too
  const plan = (o, s, T, lite = false) => { const c = (got, want, done) => (!want ? '' : got === want ? 'ok' : done && got !== want ? 'warn' : '');
    const done = s.left === 0;
    return html`<div class="sh-route"><div class="sh-rh"><span>${T('Routing plan vs built')}</span><span>${o.routing || ''}</span></div>
      <div class="${`sh-cmp ${lite ? 'two' : ''}`}"><div class="${c(s.got, s.plan.ctns, done)}"><b>${fmtN(s.got)}</b><span>${T('of {n} cartons', { n: fmtN(s.plan.ctns) })}</span></div>
      <div class="${c(s.pallets, s.plan.plt, done)}"><b>${s.pallets}</b><span>${s.plan.plt ? T('of {n} pallets', { n: s.plan.plt }) : T('pallets')}</span></div>
      ${lite ? '' : html`<div class="${s.plan.lb && done ? (s.diffs.some((d) => /lb/.test(d)) ? 'warn' : 'ok') : ''}"><b>${s.lb ? fmtN(s.lb) : '—'}</b><span>${s.plan.lb ? T('of {n} lb', { n: fmtN(s.plan.lb) }) : 'lb'}</span></div>`}</div>
      ${OB.bolDiff(o).filter((d) => !lite || d.field !== 'lb').length ? html`<p class="sh-bolp">${T('BOL says')} ${OB.bolDiff(o).filter((d) => !lite || d.field !== 'lb').map((d) => `${fmtN(d.bol)} ${T(d.unit)}`).join(' · ')} <span class="sub">(${T('order')}: ${OB.bolDiff(o).filter((d) => !lite || d.field !== 'lb').map((d) => `${fmtN(d.order)} ${T(d.unit)}`).join(' · ')})</span></p>` : ''}
      ${(lite ? s.diffs.filter((d) => !/ lb/.test(d)) : s.diffs).length && done ? html`<p class="sh-warn">${T('Different from the routing — tell the office before the truck leaves:')} ${(lite ? s.diffs.filter((d) => !/ lb/.test(d)) : s.diffs).join(' · ')}</p>` : ''}</div>`; };

  // search keys of an order: PO, SO (also its digits, so 134310 finds S-ORD134310), customer, load, routing
  const sq = (o) => [o.po_no, o.so_no, String(o.so_no || '').replace(/\D+/g, ''), o.customer, o.load_no, o.routing].filter(Boolean).join(' ').toLowerCase();
  const searchBox = (T, n) => html`<div class="sh-search" data-sh-search><span class="sh-s-ic" aria-hidden="true">🔍</span><input type="search" inputmode="numeric" enterkeyhint="search" autocomplete="off" placeholder="${T('Search PO, SO or customer')}" aria-label="${T('Search PO, SO or customer')}"><button type="button" class="sh-s-abc" data-sh-abc aria-label="${T('Letters')}">ABC</button><button type="button" class="sh-s-x" data-sh-x hidden aria-label="${T('Clear')}">×</button></div>
      <div class="sh-s-res" data-sh-res hidden><span data-sh-cnt data-one="${T('1 order')}" data-many="${T('{n} orders')}" data-none="${T('No order with “{q}”')}"></span><a class="btn wr-big sh-s-open" data-sh-open hidden href="#">${T('Open')} →</a></div>`;
  // ── warehouse: list ───────────────────────────────────────────────────────
  router.get(B, G(async (req, res) => {
    const T = Tq(req); const t = la(); let list;
    try { list = await OB.sweepReady(db, await OB.all(db), config); } catch (e) { list = []; }
    const open0 = list.filter((o) => o.status !== 'shipped');
    // every load # is a truck — one PO or several (same carrier load #) — shown as a truck card
    const trk = OB.trucks(open0).filter((g) => g.key).sort((a, b) => `${a.orders[0].pickup_date || '9'}${a.orders[0].pickup_time || ''}`.localeCompare(`${b.orders[0].pickup_date || '9'}${b.orders[0].pickup_time || ''}`));
    const onTruck = new Set(trk.flatMap((g) => g.orders.map((o) => o.id)));
    const open = open0.filter((o) => !onTruck.has(o.id));
    const busy = open.filter((o) => ['building', 'loading'].includes(o.status));
    const ready = open.filter((o) => o.status === 'ready').sort((a, b) => `${a.pickup_date || '9'}${a.pickup_time || ''}`.localeCompare(`${b.pickup_date || '9'}${b.pickup_time || ''}`));
    const sched = open.filter((o) => o.status === 'planned').sort((a, b) => `${a.pickup_date || '9'}${a.pickup_time || ''}`.localeCompare(`${b.pickup_date || '9'}${b.pickup_time || ''}`));
    const allShipped = list.filter((o) => o.status === 'shipped').sort((a, b) => String(b.shipped_at || '').localeCompare(String(a.shipped_at || '')));
    const shipped = allShipped.filter((o) => String(o.shipped_at || '').slice(0, 10) >= PL.addDays(t, -1)).slice(0, 8);
    const older = allShipped.filter((o) => !shipped.includes(o)).slice(0, 300); // only shown when searching
    const card = (o) => { const s = OB.summary(o); const today = o.pickup_date === t;
      const prog = o.status === 'ready' ? `✓ ${T('Ready')}${o.spot ? ` · ${o.spot}` : ''}` : o.status === 'building' ? T('Pallets: {n} built · {got} of {need} cartons', { n: s.pallets, got: s.got, need: s.need }) : o.status === 'loading' ? T('Truck loading · {a} of {b} pallets on', { a: s.loaded, b: s.pallets }) : o.status === 'shipped' ? `${T('Shipped')} ${tm(o.shipped_at)}` : '';
      return html`<div class="wr-card sh-card ${today && o.status !== 'shipped' ? 'today' : ''} ${o.status}" data-sh-q="${sq(o)}"><a class="sh-cl" href="${`${B}/${o.id}`}" aria-label="${`${big(o, T)} — ${o.customer || ''}`}"></a>
        ${o.status === 'shipped' ? html`<div class="wr-when"><b>${laDay(o.shipped_at) === t ? T('Today') : T.wk(laDay(o.shipped_at))}</b>${laDay(o.shipped_at) === t ? '' : html`<span>${T.day(laDay(o.shipped_at))}</span>`}<span>${tm(o.shipped_at)}</span></div>`
          : html`<div class="wr-when"><b>${when(o, T).split(' ')[0]}</b>${o.pickup_date && o.pickup_date !== t && o.pickup_date !== PL.addDays(t, 1) ? html`<span>${T.day(o.pickup_date)}</span>` : ''}${o.pickup_time ? html`<span>${o.pickup_time}</span>` : ''}</div>`}
        <div class="wr-main"><div class="wr-ttl">${o.customer ? html`<span class="sh-cust">${o.customer}</span>` : ''}<b>${big(o, T)}</b><span class="sub">${[small(o), (o.lines || []).length === 1 ? o.lines[0].sku || o.lines[0].name : T.n((o.lines || []).length, 'item')].filter(Boolean).join(' · ')}</span></div>
          <div class="wr-meta"><span><b>${fmtN(s.plan.ctns || s.need)}</b> ${T('ctns')}</span>${s.plan.plt ? html`<span>${s.plan.plt} ${T('plt')}${s.plan.lb ? ` · ${fmtN(s.plan.lb)} lb` : ''}</span>` : ''}${docChips(o, T)}</div>
          ${prog ? html`<div class="${`wr-pt ${o.status === 'ready' ? 'sh-rdy' : ''}`}">${prog}</div>` : ''}${OB.late(o, t) ? html`<div class="sh-late">${T('Pick-up today — not ready yet')}</div>` : ''}${o.status !== 'shipped' ? shortBan(o, T, req, true) : ''}${!o.labels_at && o.status !== 'shipped' ? html`<div class="sh-nolab">${T('Labels not printed yet')}</div>` : ''}</div>
        <span class="wr-go">${o.status === 'shipped' ? T('View') : o.status === 'planned' ? T('Start') : T('Continue')}</span></div>`; };
    const truckCard = (g) => { const os = g.orders; const o0 = os.find((o) => o.pickup_date) || os[0]; const ts = OB.truckSum(os);
      const rdy = os.filter((o) => ['ready', 'loading'].includes(o.status)).length; const go = rdy === os.length || os.some((o) => o.status === 'loading');
      const custs = [...new Set(os.map((o) => o.customer).filter(Boolean))].join(', '); const bol = os.find((o) => o.bol_file); const bno = os.map((o) => o.bol_no).find(Boolean);
      return html`<div class="${`sh-truck ${os.some((o) => o.pickup_date === t) ? 'today' : ''}`}" data-sh-q="${os.map(sq).join(' ')}">
        <div class="sh-th">${canBol(req) && os.some((o) => !(o.pallets || []).length) ? html`<a class="sh-tclose" href="${`${O}/truck/${encodeURIComponent(OB.truckKey(os[0]))}#close`}" data-tip="${T('Already left? Close with the signed BOL')}" aria-label="${T('Already left? Close with the signed BOL')}">✓ ${T('Close')}</a>` : ''}<div class="sh-th1"><b>🚚 ${T('Truck')} · ${when(o0, T)}${o0.pickup_time ? ` ${o0.pickup_time}` : ''}</b><span class="${`chip ${go ? 'c-ok' : 'c-amb'}`}">${T('{a} of {b} ready', { a: rdy, b: os.length })}</span></div>
          <div class="sub">${[custs, `${T('Load')} ${os[0].load_no}`, bno ? `BOL ${bno}` : ''].filter(Boolean).join(' · ')}</div>
          <div class="sh-th2">${T('{n} POs', { n: os.length })} · ${fmtN(ts.ctns)} ${T('ctns')} · ${T.n(ts.plt, 'pallet')}</div></div>
        ${os.map((o) => { const s = OB.summary(o);
          const st = o.status === 'ready' ? html`<span class="chip c-ok">✓ ${T('Ready')}${o.spot ? ` · ${o.spot}` : ''}</span>` : o.status === 'loading' ? html`<span class="chip c-ok">${T('Loading')}</span>` : o.status === 'building' ? html`<span class="chip c-amb">${T('Building')}</span>` : html`<span class="chip c-gr">${T('Start')}</span>`;
          return html`<a class="sh-tpo" href="${`${B}/${o.id}`}"><div class="m"><b>PO ${o.po_no || '—'}</b> ${st}${OB.shortOpen(o) ? html` <span class="chip c-bad">⚠ ${T('Short')}</span>` : ''}<div class="sub">${[o.so_no, (o.lines || []).length === 1 ? o.lines[0].sku || o.lines[0].name : T.n((o.lines || []).length, 'item'), o.status === 'building' ? `${T.n(s.pallets, 'pallet')} · ${s.got}/${s.need} ${T('ctns')}` : `${fmtN(s.plan.ctns || s.need)} ${T('ctns')}${s.pallets ? ` · ${s.pallets} ${T('plt')}` : s.plan.plt ? ` · ${s.plan.plt} ${T('plt')}` : ''}`].filter(Boolean).join(' · ')}</div>
            ${o.status === 'building' && s.need ? html`<span class="wr-prog sm"><span style="${`width:${Math.min(100, Math.round((s.got / s.need) * 100))}%`}"></span></span>` : ''}</div><span class="sh-tgo" aria-hidden="true">›</span></a>`; })}
        <div class="sh-tf">${go ? html`<a class="btn wr-big" href="${truckUrl(os[0])}">🚚 ${T('Load truck')}</a>` : html`<span class="btn ghost wr-big sh-off">🚚 ${T('Load truck — when all POs are ready')}</span>`}
          ${bol ? html`<a class="sh-tbol" href="${purl(bol, bol.bol_file)}" data-preview="${purl(bol, bol.bol_file)}" data-type="${/pdf/i.test(bol.bol_file.type || bol.bol_file.path) ? 'pdf' : 'image'}" target="_blank" rel="noopener">📄 ${T('BOL from the office')}</a>` : ''}</div></div>`; };
    const kpi = (n, l, sub, cls = '') => html`<div class="wr-k ${cls}"><b>${n}</b><span>${l}</span>${sub ? html`<em>${sub}</em>` : ''}</div>`;
    const all0 = open0; /* pick-ups by date: every PO not shipped yet, whatever its status */ const tdy = all0.filter((o) => o.pickup_date === t); const tmr = all0.filter((o) => o.pickup_date === PL.addDays(t, 1)); const wk = all0.filter((o) => o.pickup_date && o.pickup_date <= PL.addDays(t, 6));
    wpage(req, res, { title: 'Shipping', wide: true, body: html`
      <div class="wr-head"><h1>${T('Shipping')}</h1><span class="sub">${T.wk(t)} ${T.day(t)}</span></div>
      ${searchBox(T)}
      ${canBol(req) ? html`<a class="sh-scan" href="${`${B}/bol`}" data-sh-hide><span aria-hidden="true">📷</span><span><b>${T('Scan a BOL')}</b><small>${T('Photo of the BOL from the office → the POs on it go on one truck')}</small></span><span aria-hidden="true">›</span></a>` : ''}
      <div class="wr-kpis" data-sh-hide>${kpi(open0.filter((o) => ['building', 'loading'].includes(o.status)).length, T('Loading now'), '', open0.some((o) => ['building', 'loading'].includes(o.status)) ? 'amb' : '')}${kpi(open0.filter((o) => o.status === 'ready').length, T('Ready'), [...new Set(open0.filter((o) => o.status === 'ready').map((o) => o.spot).filter(Boolean))].join(' · '), open0.some((o) => o.status === 'ready') ? 'ok' : '')}${kpi(tdy.length, T('Pick up today'), tdy.map((o) => o.pickup_time).filter(Boolean).join(' · '), tdy.length ? 'red' : '')}${kpi(tmr.length, T('Tomorrow'), tmr.map((o) => o.pickup_time).filter(Boolean).join(' · '), 'sh-k-tmr')}${kpi(wk.length, T('Next 7 days'), T('{n} cartons', { n: fmtN(wk.reduce((a, o) => a + (OB.summary(o).plan.ctns || 0), 0)) }))}</div>
      ${trk.length ? html`<section data-sh-grp><h2 class="wr-sec">${T('Trucks')}</h2><div class="wr-cards">${trk.map(truckCard)}</div></section>` : ''}
      ${busy.length ? html`<section data-sh-grp><h2 class="wr-sec">${T('Loading now')}</h2><div class="wr-cards">${busy.map(card)}</div></section>` : ''}
      ${ready.length ? html`<section data-sh-grp><h2 class="wr-sec">${T('Ready for the driver')}</h2><div class="wr-cards">${ready.map(card)}</div></section>` : ''}
      <section data-sh-grp><h2 class="wr-sec">${T('Pick-ups')}</h2>
      ${sched.length ? html`<div class="wr-cards">${sched.map(card)}</div>` : html`<p class="wr-empty" data-sh-hide>${T('No pick-ups planned.')}</p>`}</section>
      ${shipped.length ? html`<section data-sh-grp><h2 class="wr-sec">${T('Shipped')}</h2><div class="wr-cards">${shipped.map(card)}</div></section>` : ''}
      ${older.length ? html`<section data-sh-grp data-sh-old hidden><h2 class="wr-sec">${T('Older shipped')}</h2><div class="wr-cards">${older.map(card)}</div></section>` : ''}` });
  }));

  // ── scan a BOL (warehouse manager + admin): read it, check it, put its POs on one truck ──
  const roleOf = (req) => req.staff?.role || ST.current()?.role;
  const canBol = (req) => ST.can(roleOf(req), 'delete') || ST.isWhMgr(roleOf(req));
  const needBol = (req) => { if (!canBol(req)) throw new HttpError(403, 'Only a Warehouse manager or an Admin can scan a BOL'); };
  const scanPath = (sid) => `outbound/scan-${sid}/scan.json`;
  const loadScan = async (sid) => { if (!/^[a-z0-9]{6,24}$/.test(String(sid))) throw new HttpError(404, 'Scan not found'); const b = await db.docs.download(scanPath(sid)).catch(() => null); if (!b) throw new HttpError(404, 'Scan not found — scan the BOL again'); return JSON.parse(Buffer.from(b).toString('utf8')); };
  router.get(`${B}/bol`, G(async (req, res) => {
    needBol(req); const T = Tq(req);
    wpage(req, res, { title: 'Scan a BOL', back: B, body: html`<div class="wr-head"><h1>📷 ${T('Scan a BOL')}</h1></div>
      <p class="sub">${T('Photo of the BOL from the office (every page) or its PDF. The portal reads the POs, the load # and the handwritten changes — you check them, then they go on one truck.')}</p>
      <form method="post" action="${`${B}/bol`}" enctype="multipart/form-data" class="fw-drop bol-ddrop" data-fwd-drop data-fwd-busy="Reading" data-busy>
        <input type="file" name="bol" hidden data-fwd-file accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,image/*,application/pdf">
        <div class="fw-dz" data-fwd-zone tabindex="0"><span aria-hidden="true">📄</span><span><b>${T('Drop the BOL here')}</b> — ${T('the PDF or a photo, paste it (⌘V) or')} <button type="button" class="link small" data-fwd-choose>${T('choose a file')}</button></span></div></form>
      <form method="post" action="${`${B}/bol`}" enctype="multipart/form-data" class="wr-form bol-mup" data-busy>
        <label class="wr-snap sh-req bol-up" data-snap data-snap-req><input type="file" name="bol" accept="image/*,application/pdf" required><span class="wr-cam" aria-hidden="true">📄</span><b data-l="BOL">${T('BOL')}</b><span class="sub">${T('Take a photo or choose the PDF')}</span><span class="wr-thumbs" data-snap-thumbs></span></label>
        <p class="wr-need" data-snap-need role="status"></p>
        <button class="btn wr-big" data-snap-go>${T('Read the BOL')}</button></form>` });
  }));
  router.post(`${B}/bol`, G(async (req, res) => {
    needBol(req); const T = Tq(req);
    const { fields: ff, files } = await parseForm(req, { limitBytes: 30 * 1024 * 1024 }); const file = flat(files?.bol)[0];
    const truck = /^[A-Z0-9\-_.]{1,60}$/i.test(String(ff?.truck || '')) ? String(ff.truck) : ''; const home = truck ? `${O}/truck/${encodeURIComponent(truck)}` : `${B}/bol`;
    if (!file) { flash(res, 'warn', T('Take a photo of the BOL first')); return res.redirect(home); }
    const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    let scan; try { scan = await OB.readBol(file); } catch (e) { flash(res, 'warn', `${T("Couldn't read the BOL")}: ${e.message}`); return res.redirect(home); }
    if (!scan.lines.length) { flash(res, 'warn', T('No PO numbers found on that — try a sharper photo of the whole page')); return res.redirect(home); }
    const path = `outbound/scan-${sid}/${Date.now().toString(36)}-bol-${String(file.name || 'bol.jpg').replace(/[^\w.\-]+/g, '_').slice(-60)}`;
    await db.docs.upload(path, file.buffer, file.type || 'image/jpeg');
    const ref = { name: String(file.name || 'BOL').slice(0, 160), path, type: file.type || 'image/jpeg', at: new Date().toISOString() };
    await db.docs.upload(scanPath(sid), Buffer.from(JSON.stringify({ scan, file: ref, by: by(req), at: ref.at, truck })), 'application/json');
    res.redirect(truck ? `${home}?scan=${sid}` : `${B}/bol/${sid}`);
  }));
  router.get(`${B}/bol/:sid/file`, G(async (req, res) => {
    needBol(req); const sc = await loadScan(req.params.sid); const buf = await db.docs.download(sc.file.path); if (!buf) throw new HttpError(404, 'File not found');
    res.writeHead(200, { 'content-type': sc.file.type || 'image/jpeg', 'cache-control': 'private, max-age=3600', 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': "frame-ancestors 'self'" }); res.end(buf);
  }));
  // the check-and-confirm view of a scanned BOL: its own page, or a popup on the truck page (cancel = back to the truck)
  const scanView = async (req, sid, cancel = '') => {
    const T = Tq(req); const sc = await loadScan(sid); const b = sc.scan; const list = await OB.all(db);
    const rows = OB.matchBol(list, b); const key = OB.truckKey({ load_no: b.load_no });
    const others = key ? list.filter((o) => OB.truckKey(o) === key && o.status !== 'shipped' && !rows.some((r) => r.order?.id === o.id)) : [];
    const cust = sc.customer || OB.custFromBol(b) || rows.map((r) => r.order?.customer).find(Boolean) || '';
    const tot = rows.reduce((a, r) => ({ c: a.c + (r.ctns || 0), p: a.p + (r.plt || 0), lb: a.lb + (r.lb || 0) }), { c: 0, p: 0, lb: 0 });
    const missing = rows.filter((r) => !r.order).length; const fileUrl = `${B}/bol/${sid}/file`; const pdf = /pdf/i.test(sc.file.type || '');
    const day = b.date || rows.map((r) => r.order?.pickup_date).find(Boolean) || '';
    const time = sc.pickup_time ?? (rows.map((r) => r.order?.pickup_time).find(Boolean) || '');
    const stOf = (o) => (o.status === 'shipped' ? html`<span class="chip c-gr">${T('Shipped')}</span>` : o.status === 'ready' ? html`<span class="chip c-ok">✓ ${T('Ready')}${o.spot ? ` · ${o.spot}` : ''}</span>` : o.status === 'loading' ? html`<span class="chip c-ok">${T('Loading')}</span>` : o.status === 'building' ? html`<span class="chip c-amb">${T('Building')} ${(o.pallets || []).length}/${o.plan_plt || '?'}</span>` : html`<span class="chip c-gr">${T('Planned')}</span>`);
    const diff = (r) => { if (!r.order) return '—'; const o = r.order; const d = [[o.plan_ctns, r.ctns, 'ctns'], [o.plan_plt, r.plt, 'plt'], [o.plan_lb, r.lb, 'lb']].filter(([a, c]) => c != null && a != null && Number(a) !== Number(c)).map(([a, c, u]) => html`<span>${T('order')} ${fmtN(a)} · BOL <b>${fmtN(c)}</b> ${u}</span>`);
      return d.length ? html`<span class="bol-dif">${d}</span>` : html`<span class="bol-same">✓ ${T('same')}</span>`; };
    const what = (r) => (!r.order ? T('New order · items later') : r.order.status === 'shipped' ? T('Already shipped — skipped') : OB.truckKey(r.order) && OB.truckKey(r.order) !== key ? T('Moves from load {l}', { l: r.order.load_no }) : T('On the truck'));
    return html`<form method="post" action="${`${B}/bol/${sid}`}" class="bol-rv" data-busy>
      <div class="bol-hd"><div><span class="sh-cust">${T('BOL read ✓ · check and confirm')}</span><h1>BOL ${b.bol_no || '—'}</h1><div class="sub">${[sc.by, stamp(sc.at), sc.file.name].filter(Boolean).join(' · ')}</div></div>
        <div class="bol-hda"><a class="btn ghost" href="${`${B}/bol`}">${T('Scan again')}</a><a class="btn ghost" href="${cancel || B}">${T('Cancel')}</a></div></div>
      ${sc.applied ? html`<div class="bol-done">✓ ${T('Confirmed')} ${stamp(sc.applied.at)}${sc.applied.by ? ` · ${sc.applied.by}` : ''} — ${T('{n} POs on the truck', { n: sc.applied.n })}. ${T('Change a number and confirm again to update them.')}${ST.can(roleOf(req), 'delete') ? html` <a href="${`${O}/truck/${encodeURIComponent(sc.applied.key)}`}">${T('Open the truck')} →</a>` : ''}</div>` : ''}
      <div class="bol-grid"><div class="bol-img">${pdf ? html`<iframe src="${fileUrl}" title="BOL"></iframe>` : html`<a href="${fileUrl}" data-preview="${fileUrl}" data-type="image" data-cap="${`BOL ${b.bol_no || ''}`}"><img src="${fileUrl}" alt="The BOL"></a>`}<a class="sub" href="${fileUrl}" target="_blank" rel="noopener">${T('Open full size')}</a></div>
      <div class="bol-main">
        <div class="bol-kv"><label><span>${T('Carrier load #')}</span><input name="load_no" value="${b.load_no || ''}" required maxlength="40" autocomplete="off"><small>${b.load_no ? T('from the BOL') : T('not on the BOL — type it')}</small></label>
          <label><span>BOL #</span><input name="bol_no" value="${b.bol_no || ''}" maxlength="40" autocomplete="off"></label>
          <label><span>${T('Pick-up')}</span><input type="date" name="pickup_date" value="${day}"><input name="pickup_time" value="${time}" maxlength="20" placeholder="${T('time')}"></label>
          <label><span>${T('Carrier')}</span><input name="carrier" value="${b.carrier || ''}" maxlength="80"><small>${[b.freight_terms, b.ship_to, b.ship_to_city].filter(Boolean).join(' · ')}</small></label></div>
        <div class="bol-tbl"><div class="bol-th"><span>PO</span><span class="n">${T('Cartons')}</span><span class="n">${T('Pallets')}</span><span class="n">lb</span><span>${T('In the portal')}</span><span>${T('Order')}<br>${T('vs BOL')}</span><span>${T('What happens')}</span></div>
          ${rows.map((r) => html`<div class="${`bol-ln ${!r.order ? 'new' : ''} ${r.unsure ? 'chk' : ''}`}"><input type="hidden" name="ln_po" value="${r.po}">
            <span class="bol-po">${r.order ? html`<span class="bol-pop" tabindex="0"><b>${r.po}</b><span class="bol-tip" role="tooltip"><b>PO ${r.po}${r.order.so_no ? html` <span class="sub">· ${r.order.so_no}</span>` : ''}</b>${(r.order.lines || []).length ? html`<table><thead><tr><th>${T('Item')}</th><th class="n">${T('Qty')}</th><th class="n">${T('Cartons')}</th></tr></thead><tbody>${r.order.lines.map((l) => html`<tr><td><b>${l.sku || '—'}</b> <span class="sub">${l.name || ''}</span></td><td class="n">${l.qty ? `${fmtN(l.qty)} pcs` : '—'}</td><td class="n">${fmtN(OB.ctnsOf(l)) || '—'}</td></tr>`)}</tbody>${r.order.lines.length > 1 ? html`<tfoot><tr><td>${T('Total')}</td><td class="n">${fmtN(r.order.lines.reduce((a, l) => a + (Number(l.qty) || 0), 0))} pcs</td><td class="n">${fmtN(r.order.lines.reduce((a, l) => a + OB.ctnsOf(l), 0))}</td></tr></tfoot>` : ''}</table>` : html`<span class="sub">${T('No items yet')}</span>`}</span></span>` : html`<b>${r.po}</b>`}
              ${r.unsure ? html`<small class="bol-q" title="${r.note || ''}">? ${r.note ? `“${r.note.length > 48 ? `${r.note.slice(0, 46)}…` : r.note}” — ` : ''}${T('check')}</small>` : r.note && !r.by_hand ? html`<small class="sub" title="${r.note}">“${r.note.length > 48 ? `${r.note.slice(0, 46)}…` : r.note}”</small>` : ''}</span>
            <label class="n"><small>${T('Cartons')}</small><input name="ln_ctns" type="number" min="0" inputmode="numeric" value="${r.ctns ?? ''}" class="${r.unsure ? 'on' : ''}"></label>
            <label class="n"><small>${T('Pallets')}</small><span class="bol-in"><span class="bol-nohand"></span><input name="ln_plt" type="number" min="0" inputmode="numeric" value="${r.plt ?? ''}" class="${r.unsure ? 'on' : ''}"><span class="bol-nohand"></span></span></label>
            <label class="n"><small>lb</small><input name="ln_lb" type="number" min="0" inputmode="numeric" value="${r.lb ?? ''}" class="${r.unsure ? 'on' : ''}"></label>
            <span>${r.order ? stOf(r.order) : html`<span class="chip c-amb">+ ${T('Not in the portal')}</span>`}</span>
            <span class="${r.order ? '' : 'bol-nod'}">${r.order ? diff(r) : '—'}</span><span class="sub">${what(r)}</span></div>`)}
          <div class="bol-ln tot"><span><b>${T('Total')}</b></span><span class="n"><b>${fmtN(tot.c)}</b><small class="bol-m"> ctns</small></span><span class="n"><b>${tot.p}</b><small class="bol-m"> plt</small></span><span class="n"><b>${fmtN(tot.lb)}</b><small class="bol-m"> lb</small></span>
            <span class="sub" style="grid-column:span 3">${b.total_ctns != null || b.total_lb != null ? html`${T('BOL grand total')} ${b.total_ctns ?? '—'} · ${b.total_lb != null ? fmtN(b.total_lb) : '—'} ${(b.total_ctns == null || b.total_ctns === tot.c) && (b.total_lb == null || b.total_lb === tot.lb) ? '✓' : html`<b class="bol-q">≠ ${T('check the lines')}</b>`}` : ''}</span></div></div>
        <p class="sub bol-note">${T('Your orders are not changed — the BOL numbers are saved next to each order to compare with the order and with what the warehouse builds.')}</p>
        <div class="bol-opts">${missing ? html`<label class="bol-opt"><input type="checkbox" name="add_new" value="1" ${sc.add_new === false ? '' : raw('checked')}><span><b>${T('Add the {n} POs not in the portal', { n: missing })}</b><small>${T('Customer')} <input name="customer" value="${cust}" maxlength="80" class="bol-cust" placeholder="${T('Customer')}">${/[A-Z]{2,4}$/.test(String(b.bol_no || '').toUpperCase()) && OB.custFromBol(b) ? html` (${T('BOL suffix')} “${String(b.bol_no).toUpperCase().match(/[A-Z]{2,4}$/)[0]}”)` : ''}</small></span></label>` : ''}</div>
        ${others.length ? html`<div class="bol-oth">${others.map((o) => html`<label><input type="checkbox" name="off" value="${o.id}" checked> ${T('PO {p} is on load {l} too but not on this BOL — take it off the truck', { p: o.po_no || o.so_no, l: o.load_no })}</label>`)}</div>` : ''}
        <div class="bol-go"><button class="btn wr-big">🚚 ${sc.applied ? T('Save the changes') : T('Put all {n} POs on one truck', { n: rows.filter((r) => r.order?.status !== 'shipped').length })}</button><span class="sub">${T('The BOL is saved with the truck')}</span></div>
      </div></div></form>`;
  };
  router.get(`${B}/bol/:sid`, G(async (req, res) => {
    needBol(req); wpage(req, res, { title: 'Check the BOL', wide: true, back: `${B}/bol`, body: await scanView(req, req.params.sid) });
  }));
  router.post(`${B}/bol/:sid`, G(async (req, res) => {
    needBol(req); const T = Tq(req); const sc = await loadScan(req.params.sid); const { fields: f } = await parseForm(req);
    const arr = (v) => [].concat(v ?? []); const po = arr(f.ln_po); const c = arr(f.ln_ctns); const pl = arr(f.ln_plt); const lb = arr(f.ln_lb);
    const num = (v) => (String(v ?? '').trim() === '' ? null : Math.max(0, Math.round(Number(v) || 0)));
    const lines = po.map((p, i) => ({ po: p, ctns: num(c[i]), plt: num(pl[i]), lb: num(lb[i]) }));
    // what was typed stays with the scan: coming back (or an error) shows the edited numbers, not the AI's again
    const saveScan = (extra = {}) => db.docs.upload(scanPath(req.params.sid), Buffer.from(JSON.stringify({ ...sc, ...extra,
      scan: { ...sc.scan, load_no: String(f.load_no || '').trim(), bol_no: String(f.bol_no || '').trim(), carrier: String(f.carrier || '').trim(), date: /^\d{4}-\d{2}-\d{2}$/.test(f.pickup_date || '') ? f.pickup_date : sc.scan.date,
        lines: sc.scan.lines.map((l) => { const e = lines.find((x) => x.po === l.po); return e ? { ...l, ctns: e.ctns, plt: e.plt, lb: e.lb, unsure: false } : l; }) },
      pickup_time: String(f.pickup_time || '').trim(), customer: String(f.customer ?? sc.customer ?? '').trim(), add_new: !!f.add_new })), 'application/json').catch(() => null);
    await saveScan();
    try {
      const r = await OB.applyBol(db, { lines, load_no: f.load_no, bol_no: f.bol_no, pickup_date: f.pickup_date, pickup_time: f.pickup_time, carrier: f.carrier, customer: f.customer, addNew: !!f.add_new, file: sc.file, off: arr(f.off), by: by(req) });
      await saveScan({ applied: { at: new Date().toISOString(), by: by(req), key: r.key, n: r.orders.length } });
      flash(res, 'ok', `${T('On one truck: {n} POs — load {l}', { n: r.orders.length, l: String(f.load_no || '').trim() })}${r.made.length ? ` · ${T('added {n}', { n: r.made.length })}` : ''}${r.skipped.length ? ` · ${T('skipped')}: ${r.skipped.join(', ')}` : ''}`);
      return res.redirect(ST.can(roleOf(req), 'delete') || sc.truck ? `${O}/truck/${encodeURIComponent(r.key)}` : B);
    } catch (e) { flash(res, 'warn', /bol_no|bol_file|bol_plan|column/i.test(e.message) ? 'Run supabase/outbound-truck.sql and supabase/outbound-bol-plan.sql in Supabase first' : T.err(e.message)); return res.redirect(sc.truck ? `${O}/truck/${encodeURIComponent(sc.truck)}?scan=${req.params.sid}` : `${B}/bol/${req.params.sid}`); }
  }));

  // ── one truck, several POs: load them all, one truck photo, one signed BOL ──
  const truckOrders = async (key) => { const k = String(key || '').toUpperCase().replace(/\s+/g, ''); const os = (await OB.all(db)).filter((o) => k && OB.truckKey(o) === k).sort((a, b) => String(a.po_no || '').localeCompare(String(b.po_no || ''))); if (!os.length) throw new HttpError(404, 'Truck not found'); return os; };
  router.get(`${B}/truck/:key`, G(async (req, res) => {
    const T = Tq(req); const os = await truckOrders(req.params.key); const open = os.filter((o) => o.status !== 'shipped');
    if (!open.length) return res.redirect(`${B}/${os[0].id}`);
    const none = open.filter((o) => !(o.pallets || []).length);
    if (none.length) { flash(res, 'warn', `${T('Build the pallets first')}: PO ${none.map((o) => o.po_no || o.so_no).join(', ')}`); return res.redirect(`${B}/${none[0].id}`); }
    const ts = OB.truckSum(open); const o0 = open[0]; const ld = open.map((o) => o.load || {});
    const tr = ld.map((x) => x.trailer).find(Boolean) || open.map((o) => o.trailer).find(Boolean) || ''; const seen = new Set();
    const saved = ld.flatMap((x) => [...(x.truck || []), ...(x.papers || [])]).filter((f) => !seen.has(f.path) && seen.add(f.path)).length;
    const left = open.filter((o) => OB.summary(o).left > 0); const bno = os.map((o) => o.bol_no).find(Boolean); const bol = os.find((o) => o.bol_file);
    wpage(req, res, { title: 'Load truck', back: B, body: html`<div class="wr-chead"><div><span class="sh-cust">${[...new Set(open.map((o) => o.customer).filter(Boolean))].join(', ')} · 🚚 ${T('One truck')}</span><h1>${T('Load')} ${o0.load_no}</h1><div class="sub">${[T('{n} POs', { n: open.length }), T.n(ts.built, 'pallet'), `${fmtN(ts.got)} ${T('ctns')}`, bno ? `BOL ${bno}` : ''].filter(Boolean).join(' · ')}</div></div></div>
      ${steps(T, 1)}
      ${left.length ? html`<div class="sh-late">${T('Not all cartons are on pallets')}: ${left.map((o) => `PO ${o.po_no || o.so_no} (${OB.summary(o).left} ${T('ctns')})`).join(', ')}</div>` : ''}
      ${open.some((o) => o.spot) ? html`<div class="sh-ready"><b>${T('Pallets are at')} <span>${[...new Set(open.map((o) => o.spot).filter(Boolean))].join(' · ')}</span></b></div>` : ''}
      ${bol ? html`<a class="sh-tbol big" href="${purl(bol, bol.bol_file)}" data-preview="${purl(bol, bol.bol_file)}" data-type="${/pdf/i.test(bol.bol_file.type || bol.bol_file.path) ? 'pdf' : 'image'}" target="_blank" rel="noopener">📄 ${T('BOL from the office')}</a>` : ''}
      <form method="post" action="${`${B}/truck/${encodeURIComponent(OB.truckKey(o0))}/ship`}" enctype="multipart/form-data" data-shrink class="wr-form" data-busy data-sh-load="${B}" data-snap-msg="${T('Add at least one photo of')}" data-snap-and="${T('and')}" data-sh-msg="${T('Tick every pallet on the truck')}">
        <h2 class="wr-sec">${T('Tick each pallet as it goes on')}</h2>
        ${open.map((o) => { const s = OB.summary(o); return html`<div class="sh-tgrp"><div class="sh-tgh"><span><b>PO ${o.po_no || o.so_no}</b> <span class="sub">· ${(o.lines || []).length === 1 ? o.lines[0].sku || o.lines[0].name : T.n((o.lines || []).length, 'item')}</span></span><span class="${`chip ${s.loaded === s.pallets ? 'c-ok' : 'c-amb'}`}">${T('{a} of {b} on', { a: s.loaded, b: s.pallets })}</span></div>
          <div class="wr-pals">${o.pallets.map((p) => html`<label class="sh-pal load ${p.loaded ? 'on' : ''}"><input type="checkbox" class="sh-tickin" name="loaded" value="${`${o.id}:${p.n}`}" ${p.loaded ? raw('checked') : ''} data-sh-tick="${p.n}" data-sh-base="${`${B}/${o.id}`}" data-sh-name="${`PO ${o.po_no || o.so_no} #${p.n}`}"><span class="sh-tick" aria-hidden="true">✓</span><span class="wr-pn">#${p.n}</span><div><b>${fmtN(p.ctns)} ${T('ctns')}</b><div class="sub">${p.lb && !L.allowed(req) ? `${fmtN(p.lb)} lb` : ''}</div></div>${p.photo ? html`<img src="${`${purl(o, p.photo)}&w=thumb`}" alt="" loading="lazy">` : html`<span></span>`}</label>`)}</div></div>`; })}
        <h2 class="wr-sec">${T('One truck photo and one signed BOL for all POs')}</h2>
        ${saved ? html`<p class="sub">${T('Already saved')}: ${T.n(saved, 'photo')}</p>` : ''}
        ${snap('truck', 'Truck', 'Trailer number, then the pallets inside. At least 1.', true, !ld.some((x) => (x.truck || []).length), T, '', { o: o0, kind: 'truck', saved: savedOf(open, 'truck') })}
        ${snap('papers', "Driver's papers", 'Signed BOL — every page. At least 1.', true, !ld.some((x) => (x.papers || []).length), T, '', { o: o0, kind: 'papers', saved: savedOf(open, 'papers') })}
        <div class="wr-g2"><label class="wr-fld"><span class="wr-fl">${T('Trailer #')}</span><input name="trailer" autocomplete="off" value="${tr}" placeholder="${T('e.g. {s}', { s: 'DFSU7357159' })}"></label>
          <label class="wr-fld"><span class="wr-fl">${T('Seal #')} <span class="sub">${T('optional')}</span></span><input name="seal" autocomplete="off" value="${ld.map((x) => x.seal).find(Boolean) || ''}"></label></div>
        <label class="wr-fld">${T('Note')} <span class="sub">${T('optional')}</span><textarea name="note" rows="2" placeholder="${T('Anything the office should know')}">${ld.map((x) => x.note).find(Boolean) || ''}</textarea></label>
        <p class="wr-need" data-snap-need data-sh-need role="status"></p>
        <button class="btn wr-big" data-snap-go>${T('Truck left — ships all {n} POs', { n: open.length })}</button></form>` });
  }));
  router.post(`${B}/truck/:key/ship`, G(async (req, res) => {
    const T = Tq(req); const os = await truckOrders(req.params.key);
    const { fields: f, files } = await parseForm(req, { limitBytes: 80 * 1024 * 1024 });
    try { const done = await OB.shipTruck(db, os, { truck: flat(files?.truck), papers: flat(files?.papers), trailer: f.trailer, seal: f.seal, note: f.note, loaded: f.loaded || [], by: by(req), config }); flash(res, 'ok', T('Truck shipped with {n} POs — the office has been told', { n: done.length })); }
    catch (e) { flash(res, 'warn', T.err(e.message)); return res.redirect(`${B}/truck/${encodeURIComponent(req.params.key)}`); }
    res.redirect(B);
  }));

  // ── 1. build pallets ──────────────────────────────────────────────────────
  router.get(`${B}/:id`, G(async (req, res) => {
    const T = Tq(req); const o = await load(req.params.id); const s = OB.summary(o);
    if (o.status === 'shipped') return doneView(req, res, o, s, T);
    const P = T.lang === 'es' ? 'Tarima' : 'Pallet'; const nx = s.pallets + 1;
    const one = s.lines.length === 1 ? s.lines[0] : null;
    const th = await thumbs(db, (o.lines || []).map((l) => l.product_id));
    const mates = OB.truckKey(o) ? OB.truckOf(await OB.all(db), o) : [o];
    const tban = mates.length > 1 ? html`<a class="sh-tban" href="${truckUrl(o)}"><span><b>🚚 ${T('One truck with PO {p}', { p: mates.filter((x) => x.id !== o.id).map((x) => x.po_no || x.so_no).join(', ') })}</b><span class="sub">${T('Load')} ${o.load_no} · ${T('{a} of {b} ready', { a: mates.filter((x) => ['ready', 'loading', 'shipped'].includes(x.status)).length, b: mates.length })}</span></span><span aria-hidden="true">›</span></a>` : '';
    // weight to expect on the next pallet: cartons × carton weight + the pallet (~45 lb)
    const lbPer = one?.kg ? one.kg * 2.20462 : null;
    const spotsList = [...new Set([o.spot, ...(await OB.spots(db))].filter(Boolean))].slice(0, 8);
    const last = (o.pallets || []).length ? o.pallets[o.pallets.length - 1] : null;
    const shDone = (l) => !!(o.short?.status === 'open' && o.short.lines?.[l.id] && l.got >= o.short.lines[l.id].have);
    const nesOk = (l) => l.need > 0 && l.got < l.need && !(o.short?.status === 'open' && o.short.lines?.[l.id]);
    const nesBtn = (l) => (nesOk(l) ? html`<button type="button" class="sh-nes" data-open-dialog="${`sh-s1-${l.id}`}">⚠ ${T('Not enough?')}</button>` : '');
    wpage(req, res, { title: 'Build pallets', back: B, body: html`${head(o, T)}
      ${steps(T, 0)}${tban}${shortBan(o, T, req)}
      ${o.status === 'ready' ? html`<div class="sh-ready"><b>✓ ${T('Ready')}${o.spot ? html` · <span>${o.spot}</span>` : ''}</b><span class="sub">${[o.ready_by, `${T.day(laDay(o.ready_at))} ${tm(o.ready_at)}`].filter(Boolean).join(' · ')}</span><button type="button" class="btn ghost small" data-open-dialog="sh-rdy">${o.spot ? T('Moved?') : T('Add the spot')}</button>${stagedThumbs(o, T)}</div>` : ''}
      ${plan(o, s, T, L.allowed(req))}
      ${!o.labels_at ? html`<div class="sh-nolab big">${T('Labels not printed yet — ask the office before you start')}</div>` : ''}
      ${o.notes && !L.allowed(req) ? html`<div class="sh-note"><b>${T('Note')}:</b> ${o.notes}</div>` : ''}
      ${!one && s.left > 0 ? html`<p class="sh-hint">${T('Tap an item to build its pallet')}</p>` : ''}
      <div class="wr-items">${s.lines.map((l) => { const st = !l.got ? '' : l.got === l.need ? 'ok' : l.got > l.need ? 'over' : 'part';
        const tap = !one && l.need - l.got > 0 && !shDone(l);
        return html`<${raw(tap ? 'button type="button"' : 'div')} class="${`wr-it ${st} ${th[l.product_id] ? 'sh-hasimg' : ''} ${tap ? 'sh-tap' : ''}`}" ${tap ? raw(`data-open-dialog="sh-pal" data-sh-line="${l.id}"`) : ''}>${th[l.product_id] ? html`<img class="sh-itimg" src="${th[l.product_id]}" alt="">` : ''}<div class="wr-it-t"><b>${l.sku || l.name}</b>${l.sku && l.name ? html`<span>${l.name}</span>` : ''}<span class="sub">${fmtN(l.qty)} ${T('pcs')}${l.upc ? ` · ${l.upc} ${T('pcs/ctn')}` : ''}</span></div>
          <div class="wr-it-n"><b>${fmtN(l.got)}</b><span>/ ${fmtN(l.need)} ${T('ctns')}</span>${o.short?.status === 'open' && o.short.lines[l.id] ? html`<em class="sh-shortc">−${o.short.lines[l.id].need - o.short.lines[l.id].have} ${T('short')}</em>` : ''}</div>
          <div class="wr-it-p"><span class="wr-prog sm ${st}"><span style="${`width:${l.need ? Math.min(100, Math.round((l.got / l.need) * 100)) : 0}%`}"></span></span><span class="sub">${l.got > l.need ? html`<b class="wr-over">+${l.got - l.need}</b>` : l.got && l.got >= (o.short?.status === 'open' && o.short.lines[l.id] ? o.short.lines[l.id].have : l.need) ? html`<b class="sh-itok">✓ ${T('Ready')}</b>` : T('on pallets')}</span></div></${raw(tap ? 'button' : 'div')}>`; })}</div>
      ${s.left > 0 && o.short?.status !== 'open' ? html`<button type="button" class="sh-shortbtn" data-open-dialog="sh-short">⚠ ${T('Not enough stock?')}</button>` : ''}
      <dialog id="sh-short" class="rp-modal wr-sheet" aria-labelledby="sh-short-t"><form method="post" action="${`${B}/${o.id}/short`}" enctype="multipart/form-data" data-shrink data-busy>
        <div class="rp-top"><h2 id="sh-short-t">⚠ ${T('Not enough stock')}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="${T('Close')}">×</button></div>
        <p class="sub">${T('Only items not fully on pallets are shown. How many cartons are there in total? Leave empty if the item is complete.')}</p>
        ${s.lines.filter((l) => l.need > 0 && l.got < l.need).map((l) => html`<label class="sh-shrow"><span><b>${l.sku || l.name}</b><span class="sub">${T('Ordered')} ${fmtN(l.need)} · ${T('On pallets')} ${fmtN(l.got)} · <b class="sh-miss">${T('Missing')} ${fmtN(l.need - l.got)}</b></span></span><input name="${`h_${l.id}`}" type="number" inputmode="numeric" min="${l.got || 0}" max="${l.need}" placeholder="—" aria-label="${`${l.sku || l.name}: ${T('there are…')}`}" class="wr-num sm"></label>`)}
        <div class="sh-spots" role="radiogroup" aria-label="${T('Why')}">${Object.entries(OB.SHORT_WHY).map(([k, v], i) => html`<label class="sh-spot"><input type="radio" name="reason" value="${k}" ${i ? '' : raw('checked')}><span>${T(v)}</span></label>`)}</div>
        <label class="wr-fld">${T('Note')} <span class="sub">${T('optional')}</span><input name="note" maxlength="300" autocomplete="off"></label>
        ${snap('photo', 'Photo', 'optional', true, false, T)}
        <button class="btn wr-big sh-go">✓ ${T('Confirm and inform')}</button></form></dialog>
      <h2 class="wr-sec">${T('Pallets')}</h2>
      <div class="wr-pals">${(o.pallets || []).length ? o.pallets.map((p) => html`<div class="sh-pal"><span class="wr-pn">#${p.n}</span><div><b>${fmtN(p.ctns)} ${T('ctns')}</b>${(p.items || []).length > 1 ? html` <span class="sh-mixtag">${T('MIXED')}</span>` : ''}<div class="sub">${[s.lines.length > 1 ? p.items.map((x) => `${(o.lines.find((l) => l.id === x.line) || {}).sku || ''} ${x.ctns}`).join(', ') : '', p.lb ? `${fmtN(p.lb)} lb` : '', tm(p.at)].filter(Boolean).join(' · ')}</div></div>${ph(o, p.photo, 'pals', palCap(o, p, T))}
        <a class="icon-btn sh-rel" href="${`${B}/${o.id}/labels.pdf?n=${p.n}`}" target="_blank" rel="noopener" aria-label="${T('Print label')} #${p.n}" title="${T('Print label')}">🖨</a>
        <form method="post" action="${`${B}/${o.id}/pallet/${p.n}/remove`}" data-confirm="${T('Remove pallet {n} ({c} ctns)?', { n: p.n, c: p.ctns })}"><button class="icon-btn" aria-label="${T('Remove')}">×</button></form></div>`) : html`<p class="wr-empty">${T('No pallets yet. Tap + Pallet when the first pallet is wrapped and has its sticker.')}</p>`}</div>
      <div style="height:84px"></div>
      <div class="wr-sticky wr-two">${o.status === 'ready' ? html`<button type="button" class="btn ghost wr-big" data-open-dialog="sh-pal" ${raw(!one ? `data-sh-line="${(s.lines.find((l) => l.need - l.got > 0 && !shDone(l)) || s.lines[0] || {}).id || ''}"` : '')}>+ ${P} #${nx}</button><a class="btn wr-big" href="${`${B}/${o.id}/load`}">${T('Load truck')}</a>`
        : s.pallets && s.left <= (o.short?.status === 'open' ? Object.values(o.short.lines || {}).reduce((a, x) => a + (x.need - x.have), 0) : 0) ? html`<button type="button" class="btn ghost wr-big" data-open-dialog="sh-pal" ${raw(!one ? `data-sh-line="${(s.lines.find((l) => l.need - l.got > 0 && !shDone(l)) || s.lines[0] || {}).id || ''}"` : '')}>+ ${P} #${nx}</button><button type="button" class="btn wr-big sh-go" data-open-dialog="sh-rdy">✓ ${T('Mark ready')}</button>`
        : html`<a class="btn ghost wr-big" href="${`${B}/${o.id}/load`}">${T('Load truck')}</a><button type="button" class="btn wr-big" data-open-dialog="sh-pal" ${raw(!one ? `data-sh-line="${(s.lines.find((l) => l.need - l.got > 0 && !shDone(l)) || s.lines[0] || {}).id || ''}"` : '')}>+ ${P} #${nx}</button>`}</div>
      <dialog id="sh-rdy" class="rp-modal wr-sheet" aria-labelledby="sh-rdy-t"><form method="post" action="${`${B}/${o.id}/ready`}" enctype="multipart/form-data" data-shrink data-busy>
        <div class="rp-top"><h2 id="sh-rdy-t">${o.status === 'ready' ? T('Where are the pallets?') : T('Mark ready')}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="${T('Close')}">×</button></div>
        <p class="sub">${T('{n} pallets, wrapped and labelled.', { n: s.pallets })} ${T('Where are the pallets? (optional)')}</p>
        ${s.plan.plt && s.pallets > s.plan.plt ? html`<div class="sh-relall"><span>${T('You built {n} pallets — the first labels may say “of {p}”.', { n: s.pallets, p: s.plan.plt })}</span><a class="btn ghost small" href="${`${B}/${o.id}/labels.pdf`}" target="_blank" rel="noopener">🖨 ${T('Reprint all labels')}</a></div>` : ''}
        ${spotsList.length ? html`<div class="sh-spots" role="radiogroup" aria-label="${T('Spot')}">${spotsList.map((v) => html`<label class="sh-spot"><input type="radio" name="spot" value="${v}" ${o.spot === v ? raw('checked') : ''}><span>${v}</span></label>`)}</div>` : ''}
        <label class="wr-fld">${spotsList.length ? T('Or another spot') : T('Spot')} <span class="sub">${T('optional')}</span><input name="spot_new" autocomplete="off" maxlength="40" placeholder="${T('e.g. {s}', { s: 'Dock 2 / Back left' })}"></label>
        ${snap('staged', 'Photo of the pallets', 'optional — all pallets together', true, false, T)}
        <button class="btn wr-big sh-go">${o.status === 'ready' ? T('Save') : `✓ ${T('Mark ready')}`}</button></form></dialog>
      <dialog id="sh-pal" class="rp-modal wr-sheet" aria-labelledby="sh-pal-t"><form method="post" action="${`${B}/${o.id}/pallet`}" enctype="multipart/form-data" data-shrink data-busy data-snap-msg="${T('Add at least one photo of')}" data-snap-and="${T('and')}">
        <div class="rp-top"><h2 id="sh-pal-t">${P} #${nx}${s.plan.plt ? html` <span class="sub">${T('of {n}', { n: Math.max(s.plan.plt, nx) })}</span>` : ''}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="${T('Close')}">×</button></div>
        ${one ? html`<label class="wr-fld">${T('Cartons of {s}', { s: one.sku || one.name })}<input name="${`c_${one.id}`}" type="number" inputmode="numeric" min="1" max="9999" required class="wr-num" data-wr-num></label>${nesBtn(one)}`
        : html`<div class="sh-mix" data-sh-mix><span class="wr-fl">${T('Cartons on this pallet')} <span class="sh-mixtag" data-sh-mixtag hidden>${T('MIXED')}</span></span>
          ${s.lines.map((l) => html`<div class="sh-mixr" data-sh-row="${l.id}" hidden><span><b>${l.sku || l.name}</b><span class="sub">${T('{n} left', { n: Math.max(0, l.need - l.got) })}</span>${nesBtn(l)}</span><input name="${`c_${l.id}`}" type="number" inputmode="numeric" min="1" max="9999" required disabled class="wr-num sm"><button type="button" class="icon-btn sh-rm" data-sh-rm aria-label="${T('Remove')}">×</button></div>`)}
          <div class="sh-add"><button type="button" class="sh-addbtn" data-sh-add>${T('+ Add another item (mixed pallet)')}</button>
            <div class="sh-addl" data-sh-addl hidden><span class="sub">${T('Best: one item per pallet — mix only a few leftover cartons.')}</span><div class="wr-quick">${s.lines.map((l) => html`<button type="button" class="wr-chip" data-sh-addline="${l.id}" ${l.need - l.got > 0 && !shDone(l) ? '' : raw('data-sh-done')}>${l.sku || l.name} · ${T('{n} left', { n: Math.max(0, l.need - l.got) })}</button>`)}</div></div></div></div>`}
        ${L.allowed(req) || ST.isWhMgr(roleOf(req)) ? '' : html`<div class="sh-wt"><label class="wr-fld">${T('Weight')} <span class="sub">${T('lb · optional')}</span><input name="lb" type="number" inputmode="numeric" min="0" max="5000" ${lbPer ? raw(`placeholder="~${Math.round(lbPer * (one.need - one.got > 0 && s.plan.plt > s.pallets ? Math.ceil((one.need - one.got) / (s.plan.plt - s.pallets)) : last?.ctns || 1) + 45)}"`) : ''}></label><label class="wr-fld">${T('Height')} <span class="sub">${T('in · optional')}</span><input name="h" type="number" inputmode="numeric" min="0" max="120"></label></div>`}
        <button type="button" class="btn ghost sh-print" data-sh-print="${`${B}/${o.id}/labels.pdf`}" data-sh-print-need="${T('Enter the cartons first')}">🖨 ${T('Print label')} <span class="sub">${T('with these cartons')}</span></button>
        <div class="sh-labchk"><label><input type="checkbox" required> <span>${T('Pallet label on (2 sides)')}</span></label></div>
        ${snap('photo', 'Photo of the wrapped pallet', 'required', false, !(o.load?.pallet_draft || []).length, T, 'The sticker must be readable in the photo', { o, kind: 'pallet', saved: savedOf([o], 'pallet_draft') })}
        <p class="wr-need" data-snap-need role="status"></p>
        <button class="btn wr-big" data-snap-go>${T('Save pallet')}</button></form></dialog>
      ${s.lines.filter(nesOk).map((l) => html`<dialog id="${`sh-s1-${l.id}`}" class="rp-modal wr-sheet" aria-labelledby="${`sh-s1t-${l.id}`}"><form method="post" action="${`${B}/${o.id}/short`}" enctype="multipart/form-data" data-shrink data-busy>
        <div class="rp-top"><h2 id="${`sh-s1t-${l.id}`}">⚠ ${T('Not enough')} · ${l.sku || l.name}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="${T('Close')}">×</button></div>
        <p class="sub">${T('Ordered')} ${fmtN(l.need)} · ${T('On pallets')} ${fmtN(l.got)} · <b class="sh-miss">${T('Missing')} ${fmtN(l.need - l.got)}</b></p>
        <label class="sh-shrow"><span><b>${T('How many cartons are there in total?')}</b><span class="sub" data-sh-shortn data-need="${l.need}" data-t="${T('{n} short')}"></span></span><input name="${`h_${l.id}`}" type="number" inputmode="numeric" min="${l.got || 0}" max="${l.need - 1}" value="${l.got}" required class="wr-num sm" data-sh-have></label>
        <div class="sh-spots" role="radiogroup" aria-label="${T('Why')}">${Object.entries(OB.SHORT_WHY).map(([k, v], i) => html`<label class="sh-spot"><input type="radio" name="reason" value="${k}" ${i ? '' : raw('checked')}><span>${T(v)}</span></label>`)}</div>
        <label class="wr-fld">${T('Note')} <span class="sub">${T('optional')}</span><input name="note" maxlength="300" autocomplete="off"></label>
        <p class="sh-s1warn" data-sh-palwarn hidden data-photo="${T('The pallet you are building has cartons but no photo — take the pallet photo first.')}" data-ctns="${T('The pallet you are building has a photo but no cartons — enter its cartons first.')}"></p>
        <p class="sh-s1info">${T('If all other items are on pallets, the PO is marked Ready. The warehouse manager is told right away.')}</p>
        <button class="btn wr-big sh-go">✓ ${T('Confirm and inform')}</button></form></dialog>`)}` });
  }));
  router.post(`${B}/:id/pallet`, G(async (req, res) => {
    const T = Tq(req); const o = await load(req.params.id);
    const { fields: f, files } = await parseForm(req, { limitBytes: 30 * 1024 * 1024 });
    const items = Object.fromEntries(Object.entries(f).filter(([k]) => k.startsWith('c_')).map(([k, v]) => [k.slice(2), v]));
    let saved = null;
    try { const n = await OB.addPallet(db, o, { items, lb: f.lb, h: f.h, photo: flat(files?.photo), by: by(req), config }); saved = n.pallets[n.pallets.length - 1]; flash(res, 'ok', T('Pallet {n} saved — {c} cartons', { n: saved.n, c: saved.ctns })); }
    catch (e) { flash(res, 'warn', T.err(e.message)); }
    // "Not enough?" pressed while this pallet was being built: the pallet is saved first (above), then the shortage
    if (saved && f.then_short === '1') {
      const have = Object.fromEntries(Object.entries(f).filter(([k]) => k.startsWith('s_h_')).map(([k, v]) => [k.slice(4), v]));
      try { const n = await OB.reportShort(db, await load(o.id), { have, reason: f.s_reason, note: f.s_note, by: by(req), config });
        const pal = T('Pallet {n} saved — {c} cartons', { n: saved.n, c: saved.ctns });
        if (OB.complete(n)) { await OB.autoReady(db, n, { by: by(req), config }); flash(res, 'warn', `${pal}. ${T('Reported — all other items are on pallets, the PO is marked Ready. Do not load the truck until the warehouse manager decides.')}`); }
        else flash(res, 'warn', `${pal}. ${T('Reported — the warehouse manager decides: ship short or wait. Do not load the truck yet.')}`); }
      catch (e) { flash(res, 'warn', /short/.test(e.message) && /column|schema/i.test(e.message) ? 'Run supabase/outbound-short.sql in Supabase first' : T.err(e.message)); }
    }
    res.redirect(`${B}/${o.id}`);
  }));
  router.post(`${B}/:id/snap`, G(async (req, res) => {
    const o = await load(req.params.id); const { fields: f, files } = await parseForm(req, { limitBytes: 30 * 1024 * 1024 });
    const file = flat(files?.photo)[0];
    try { const x = await OB.snapAdd(db, o, f.kind, file, by(req)); return res.json({ ok: true, path: x.path, del: `${B}/${o.id}/snap/remove`, thumb: `${purl(o, x)}&w=thumb` }); }
    catch (e) { return res.json({ ok: false, error: e.message }, 400); }
  }));
  router.post(`${B}/:id/snap/remove`, G(async (req, res) => {
    const o = await load(req.params.id); const { fields: f } = await parseForm(req);
    try { return res.json({ ok: await OB.snapRemove(db, o, String(f.path || '')) }); } catch (e) { return res.json({ ok: false, error: e.message }, 400); }
  }));
  router.post(`${B}/:id/short`, G(async (req, res) => {
    const T = Tq(req); const o = await load(req.params.id); const { fields: f, files } = await parseForm(req, { limitBytes: 30 * 1024 * 1024 });
    const have = Object.fromEntries(Object.entries(f).filter(([k]) => k.startsWith('h_')).map(([k, v]) => [k.slice(2), v]));
    try { const n = await OB.reportShort(db, o, { have, reason: f.reason, note: f.note, photo: flat(files?.photo), by: by(req), config });
      if (OB.complete(n)) { await OB.autoReady(db, n, { by: by(req), config }); flash(res, 'warn', T('Reported — all other items are on pallets, the PO is marked Ready. Do not load the truck until the warehouse manager decides.')); }
      else flash(res, 'warn', T('Reported — the warehouse manager decides: ship short or wait. Do not load the truck yet.')); }
    catch (e) { flash(res, 'warn', /short/.test(e.message) && /column|schema/i.test(e.message) ? 'Run supabase/outbound-short.sql in Supabase first' : T.err(e.message)); }
    res.redirect(`${B}/${o.id}`);
  }));
  router.post(`${O}/:id/short/decide`, G(async (req, res) => {
    if (!canBol(req)) throw new HttpError(403, 'The warehouse manager, the warehouse lead or an Admin decides');
    const o = await load(req.params.id); const { fields: f } = await parseForm(req);
    try { const n = await OB.decideShort(db, o, { action: f.action, date: f.date, note: f.note, by: by(req), config });
      flash(res, 'ok', n.short.status === 'ship_short' ? 'Ships short — the order is lowered to the cartons there are; the warehouse can finish and load' : n.short.status === 'wait' ? `Waiting for stock — new pick-up date ${PL.short(n.short.new_date)}` : 'Shortage withdrawn — the order ships in full'); }
    catch (e) { flash(res, 'warn', e.message); }
    res.redirect(`${O}/${o.id}`);
  }));
  router.post(`${B}/:id/ready`, G(async (req, res) => {
    const T = Tq(req); const o = await load(req.params.id); const { fields: f, files } = await parseForm(req, { limitBytes: 40 * 1024 * 1024 });
    // a spot left empty when changing it keeps the one there was
    const spot = String(f.spot_new || '').trim() || String(f.spot || '').trim() || (o.status === 'ready' ? o.spot || '' : '');
    try { const n = await OB.markReady(db, o, { spot, photos: flat(files?.staged), by: by(req), config }); flash(res, 'ok', n.spot ? T('Ready — pallets at {s}', { s: n.spot }) : T('Ready')); }
    catch (e) { flash(res, 'warn', T.err(e.message)); }
    res.redirect(`${B}/${o.id}`);
  }));
  router.post(`${B}/:id/pallet/:n/remove`, G(async (req, res) => {
    const T = Tq(req); const o = await load(req.params.id);
    try { await OB.removePallet(db, o, req.params.n, by(req)); flash(res, 'ok', T('Removed')); } catch (e) { flash(res, 'warn', T.err(e.message)); }
    res.redirect(`${B}/${o.id}`);
  }));
  router.post(`${B}/:id/pallet/:n/tick`, G(async (req, res) => {
    const o = await load(req.params.id); const { fields: f } = await parseForm(req);
    try { const n = await OB.tick(db, o, req.params.n, f.on === '1', by(req)); const s = OB.summary(n); return res.json({ ok: true, loaded: s.loaded, pallets: s.pallets }); }
    catch (e) { return res.json({ ok: false, error: e.message }, 400); }
  }));

  // ── 2. load truck ─────────────────────────────────────────────────────────
  router.get(`${B}/:id/load`, G(async (req, res) => {
    const T = Tq(req); const o = await load(req.params.id); const s = OB.summary(o);
    if (o.status === 'shipped') return res.redirect(`${B}/${o.id}`);
    if (OB.truckKey(o) && OB.truckOf(await OB.all(db), o).length > 1) return res.redirect(truckUrl(o));
    if (!s.pallets) { flash(res, 'warn', T('Build the pallets first')); return res.redirect(`${B}/${o.id}`); }
    const ld = o.load || {};
    wpage(req, res, { title: 'Load truck', back: `${B}/${o.id}`, body: html`${head(o, T)}
      ${steps(T, 1)}
      ${plan(o, s, T, L.allowed(req))}
      ${o.spot || (o.load?.staged || []).length ? html`<div class="sh-ready">${o.spot ? html`<b>${T('Pallets are at')} <span>${o.spot}</span></b>` : ''}${stagedThumbs(o, T)}</div>` : ''}
      <div class="wr-check"><b>${T('Before the driver leaves')}</b><ul>
        ${o.trailer ? html`<li>${T('Trailer number is')} <b>${o.trailer}</b></li>` : ''}
        <li>${T('All {n} pallets are on the truck — tick each one', { n: s.pallets })}</li>
        <li>${T('The driver signed the BOL: {p} pallets, {c} cartons', { p: s.pallets, c: fmtN(s.got) })}</li></ul></div>
      <form method="post" action="${`${B}/${o.id}/ship`}" enctype="multipart/form-data" data-shrink class="wr-form" data-busy data-sh-load="${`${B}/${o.id}`}" data-snap-msg="${T('Add at least one photo of')}" data-snap-and="${T('and')}" data-sh-msg="${T('Tick every pallet on the truck')}">
        <h2 class="wr-sec">${T('Tick each pallet as it goes on')}</h2>
        <div class="wr-pals">${o.pallets.map((p) => html`<label class="sh-pal load ${p.loaded ? 'on' : ''}"><input type="checkbox" class="sh-tickin" name="loaded" value="${p.n}" ${p.loaded ? raw('checked') : ''} data-sh-tick="${p.n}"><span class="sh-tick" aria-hidden="true">✓</span><span class="wr-pn">#${p.n}</span><div><b>${fmtN(p.ctns)} ${T('ctns')}</b><div class="sub">${p.lb && !L.allowed(req) ? `${fmtN(p.lb)} lb` : ''}</div></div>${p.photo ? html`<img src="${`${purl(o, p.photo)}&w=thumb`}" alt="" loading="lazy">` : html`<span></span>`}</label>`)}</div>
        ${(ld.truck || []).length || (ld.papers || []).length ? html`<p class="sub">${T('Already saved')}: ${T.n((ld.truck || []).length + (ld.papers || []).length, 'photo')}</p>` : ''}
        ${snap('truck', 'Truck', 'Trailer number, then the pallets inside. At least 1.', true, !(ld.truck || []).length, T, '', { o, kind: 'truck', saved: savedOf([o], 'truck') })}
        ${snap('papers', "Driver's papers", 'Signed BOL — every page. At least 1.', true, !(ld.papers || []).length, T, '', { o, kind: 'papers', saved: savedOf([o], 'papers') })}
        <div class="wr-g2"><label class="wr-fld"><span class="wr-fl">${T('Trailer #')}</span><input name="trailer" autocomplete="off" value="${ld.trailer || o.trailer || ''}" placeholder="${T('e.g. {s}', { s: 'DFSU7357159' })}"></label>
          <label class="wr-fld"><span class="wr-fl">${T('Seal #')} <span class="sub">${T('optional')}</span></span><input name="seal" autocomplete="off" value="${ld.seal || ''}"></label></div>
        <label class="wr-fld">${T('Note')} <span class="sub">${T('optional')}</span><textarea name="note" rows="2" placeholder="${T('Anything the office should know')}">${ld.note || ''}</textarea></label>
        <p class="wr-need" data-snap-need data-sh-need role="status"></p>
        <button class="btn wr-big" data-snap-go>${T('Truck left — shipped')}</button></form>` });
  }));
  router.post(`${B}/:id/ship`, G(async (req, res) => {
    const T = Tq(req); const o = await load(req.params.id);
    const { fields: f, files } = await parseForm(req, { limitBytes: 80 * 1024 * 1024 });
    try { await OB.ship(db, o, { truck: flat(files?.truck), papers: flat(files?.papers), trailer: f.trailer, seal: f.seal, note: f.note, loaded: f.loaded || [], by: by(req), config }); flash(res, 'ok', T('Shipped — the office has been told')); }
    catch (e) { flash(res, 'warn', T.err(e.message)); return res.redirect(`${B}/${o.id}/load`); }
    res.redirect(`${B}/${o.id}`);
  }));

  // ── 3. done ───────────────────────────────────────────────────────────────
  function doneView(req, res, o, s, T) {
    const ld = o.load || {}; const office = !L.allowed(req);
    wpage(req, res, { title: 'Shipped', back: B, body: html`${head(o, T)}
      ${steps(T, 3)}
      <div class="wr-done ${s.diffs.length ? 'diff' : ''}"><b>${T('Shipped')} · ${T.day(laDay(o.shipped_at))} ${tm(o.shipped_at)}</b><span>${T.n(s.pallets, 'pallet')} · ${T.n(s.got, 'carton')}${s.lb ? ` · ${fmtN(s.lb)} lb` : ''}${ld.trailer ? ` · ${T('trailer')} ${ld.trailer}` : ''}</span>${s.diffs.length ? html`<span class="sh-warn">${T('Different from the routing')}: ${s.diffs.join(' · ')}</span>` : ''}</div>
      <div class="sh-sum">${o.started_at ? html`<div><span>${T('Loading time')}</span><b>${took(o.started_at, o.shipped_at)}</b></div><div><span>${T('First pallet → truck left')}</span><b>${tm(o.started_at)} – ${tm(o.shipped_at)}</b></div>` : ''}
        <div><span>${T('Routing plan')}</span><b>${s.plan.ctns || '—'} ${T('ctns')} · ${s.plan.plt || '—'} ${T('plt')}${s.plan.lb ? ` · ${fmtN(s.plan.lb)} lb` : ''} ${s.diffs.length ? '⚠' : '✓'}</b></div>${ld.seal ? html`<div><span>${T('Seal #')}</span><b>${ld.seal}</b></div>` : ''}<div><span>${T('Shipped by')}</span><b>${o.shipped_by || ''}</b></div></div>
      <a class="sh-rep" href="${`${B}/${o.id}/report.pdf`}" data-preview="${`${B}/${o.id}/report.pdf`}" data-type="pdf" target="_blank" rel="noopener"><b>${T('Review shipment')}</b><span>${T('Report with items and pallets (PDF)')}</span></a>
      ${ld.note ? html`<div class="sh-note">${ld.note}</div>` : ''}
      <section class="wr-arrd"><h2 class="wr-sec">${T('Pallets')}</h2><div class="sh-plist">${(o.pallets || []).map((p) => { const its = (p.items || []).map((x) => [(o.lines || []).find((y) => y.id === x.line) || {}, x.ctns]); const tag = html`<span class="sh-pl-t"><b>${T('Pallet')} ${p.n}</b><span class="sh-pl-c">${T.n(p.ctns, 'carton')}${!L.allowed(req) && p.lb ? ` · ${fmtN(p.lb)} lb` : ''}</span><span class="sh-pl-i">${its.length > 1 ? its.map(([l, c]) => `${l.sku || l.name || ''} × ${c}`).join(' · ') : its.map(([l]) => l.sku || l.name || '').join('')}</span></span>${p.loaded ? html`<span class="sh-pl-ok">✓ ${T('Loaded')} ${tm(p.loaded_at)}</span>` : ''}`;
        return p.photo ? html`<a class="sh-pl" href="${purl(o, p.photo)}" data-preview="${purl(o, p.photo)}" data-type="image" data-gallery="pals"${palCap(o, p, T)}><img src="${`${purl(o, p.photo)}&w=thumb`}" alt="" loading="lazy">${tag}</a>` : html`<div class="sh-pl"><span class="sh-pl-no" aria-hidden="true">□</span>${tag}</div>`; })}
        <div class="sh-pl-sum"><span>${T('Total')}</span><b>${T.n(s.pallets, 'pallet')} · ${T.n(s.got, 'carton')}</b></div></div></section>
      <section class="wr-arrd"><h2 class="wr-sec">${T('Truck and BOL')}</h2><div class="sh-docs">${[...(ld.truck || []).map((f) => [f, T('Truck'), ld.trailer || '']), ...(ld.papers || []).map((f) => [f, T('Signed BOL'), ld.seal ? `${T('Seal #')} ${ld.seal}` : ''])].map(([f, k, sub]) => html`<a class="sh-doc" href="${purl(o, f)}" data-preview="${purl(o, f)}" data-type="image" data-gallery="load" data-cap="${k}" data-cap-sub="${stamp(f.at)}"><img src="${`${purl(o, f)}&w=thumb`}" alt="" loading="lazy"><span><b>${k}</b>${sub ? html`<small>${sub}</small>` : ''}</span></a>`)}</div></section>
      ${office ? html`<a class="wr-alt" href="${`${O}/${o.id}`}">${T('Order details and history →')}</a>` : html`<a class="wr-alt" href="${B}">${T('Back to Shipping')}</a>`}` });
  }

  router.get(`${B}/:id/labels.pdf`, G(async (req, res) => {
    const o = await load(req.params.id); const q = req.query || {};
    const next = Object.fromEntries(Object.entries(q).filter(([k]) => /^c_[\w-]+$/.test(k)).map(([k, v]) => [k.slice(2), v]));
    const buf = OB.labelsPdf(o, { only: q.n || null, next: Object.keys(next).length ? next : null });
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="pallet-labels-${String(o.po_no || o.so_no || 'order').replace(/[^\w-]+/g, '_')}.pdf"` }); res.end(buf);
  }));
  router.get(`${B}/:id/report.pdf`, G(async (req, res) => {
    const o = await load(req.params.id); const buf = await OB.reportPdf(db, o);
    res.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'private, no-store', 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': "frame-ancestors 'self'", 'content-disposition': `inline; filename="shipment-report-${String(o.po_no || o.so_no || 'order').replace(/[^\w-]+/g, '_')}.pdf"` }); res.end(buf);
  }));
  router.get(`${B}/photo/:id`, G(async (req, res) => {
    const o = await load(req.params.id); const p = String(req.query.path || '');
    if (!p.startsWith(`outbound/${o.id}/`) && !OB.photoPaths(o).includes(p) && o.bol_file?.path !== p) throw new HttpError(404, 'Photo not found');
    let buf = await db.docs.download(p); if (!buf) throw new HttpError(404, 'Photo not found');
    if (req.query.w === 'thumb' && !/\.pdf$/i.test(p)) { try { buf = await require('sharp')(buf).rotate().resize(240, 240, { fit: 'inside' }).jpeg({ quality: 70 }).toBuffer(); res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' }); return res.end(buf); } catch (e) { /* not an image sharp can read: the original */ } }
    res.writeHead(200, { 'content-type': /\.pdf$/i.test(p) ? 'application/pdf' : /\.png$/i.test(p) ? 'image/png' : 'image/jpeg', 'cache-control': 'private, max-age=86400', 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': "frame-ancestors 'self'" }); res.end(buf);
  }));

  // ── office ────────────────────────────────────────────────────────────────
  const calcBox = (o) => { const c = OB.calc(o); const fl = OB.planCheck(o); if (!(o.lines || []).length) return '';
    const miss = [...new Set([...c.noSize, ...c.noKg])];
    return html`<div class="ob-calc ${fl.length ? 'warn' : c.complete ? 'ok' : ''}"><b>Calculated</b> <span>${c.ctns ? `${fmtN(c.ctns)} ctns` : 'pieces per carton unknown'}${c.cbm ? ` · ${c.cbm} m³ (${fmtN(c.cuft)} ft³)` : ''}${c.pallets ? ` · ${c.pallets} plt` : ''}${c.lb ? ` · ~${fmtN(c.lb)} lb` : ''}</span>
      ${fl.length ? html`<span class="ob-flag">⚠ ${fl.join(' · ')}</span>` : c.complete && (o.plan_lb || o.plan_plt) ? html`<span class="ob-okk">✓ matches the routing plan</span>` : ''}
      ${miss.length ? html`<span class="sub">No carton ${c.noSize.length && c.noKg.length ? 'size / weight' : c.noSize.length ? 'size' : 'weight'} for ${miss.join(', ')} — link the product or add it in the catalog</span>` : ''}</div>`; };
  const opage = (req, res, { title, body }) => res.html(page({ title, req, nav: adminNav('outbound'), flash: takeFlash(req, res), wide: true, body }));
  const stChip = (o) => { const s = OB.summary(o); const cls = { planned: 'plan', building: 'pick', ready: 'ready', loading: 'pick', shipped: 'ship' }[o.status] || 'plan';
    const bc = o.bol_check ? (OB.bolWarn(o) ? html` <span class="ob-st bolw" title="${o.bol_check.warnings.slice(0, -1).join(' · ')}">⚠ BOL ${OB.bolWarn(o)}</span>` : html` <span class="ob-st bolok">BOL ✓</span>`) : '';
    return html`<span class="ob-st ${cls}">${o.status === 'shipped' ? (o.bol_check ? `Shipped ${PL.short(o.bol_check.date)}` : `Shipped ${tm(o.shipped_at)}`) : o.status === 'ready' ? `Ready${OB.spotOf(o) ? ` · ${OB.spotOf(o)}` : ''}` : OB.STATUS[o.status] || o.status}</span>${bc}${OB.late(o, la()) ? html`<div class="sub ob-late">Pick-up today — not ready</div>` : ''}${o._readyErr ? html`<div class="ob-rshort">⚠ Couldn't set Ready: ${o._readyErr}</div>` : ''}${['planned', 'building'].includes(o.status) && s.pallets && s.left === 0 && OB.lineGaps(o).some((g) => g.d < 0) ? html`<div class="ob-rshort" title="The total is right but the cartons are on the wrong items — check the pallets">⚠ Wrong item on a pallet? ${OB.lineGaps(o).map((g) => `${g.sku} ${g.d > 0 ? '+' : ''}${g.d}`).join(' · ')}</div>` : ''}${o.short && ['open', 'ship_short'].includes(o.short.status) && ['ready', 'loading'].includes(o.status) ? html`<div class="ob-rshort"><a href="${`${O}/${o.id}#short`}">⚠ ${Object.values(o.short.lines || {}).reduce((a, x) => a + (x.need - x.have), 0)} ctns short</a> · ${OB.SHORT_WHY[o.short.reason]}${o.short.status === 'ship_short' ? ' · ships short' : ' · decide before loading'}</div>` : OB.shortOpen(o) ? html`<a class="ob-st bolw" href="${`${O}/${o.id}#short`}" title="${OB.shortText(o)}">⚠ Not enough stock</a>` : o.short?.status === 'ship_short' && o.status !== 'shipped' ? html` <span class="ob-st bolok">Ships short</span>` : o.short?.status === 'wait' && o.status !== 'shipped' ? html` <span class="ob-st bolw">Waiting for stock</span>` : ''}${o.status === 'shipped' && s.diffs.length ? html`<div class="sub ob-diff">${s.diffs.join(' · ')}</div>` : ''}`; };
  const dropBox = () => html`<form method="post" action="${`${O}/import`}" enctype="multipart/form-data" class="fw-drop" data-fwd-drop data-busy>
    <input type="file" name="file" hidden data-fwd-file accept=".pdf,.png,.jpg,.jpeg,.webp,.csv,.txt,image/*,application/pdf">
    <div class="fw-dz" data-fwd-zone tabindex="0"><span>✦</span><span><b>Add orders from the order system.</b> Paste a screenshot (⌘V), drop a PDF or <button type="button" class="link small" data-fwd-choose>choose a file</button>${AI.enabled() ? ' — AI reads SO, PO, customer, items, pick-up, routing and load #.' : '.'}</span>
      <button type="button" class="link small fw-txt-open" data-fwd-txtopen>Paste text</button></div>
    <div class="fw-txt" data-fwd-txt hidden><textarea name="text" rows="5" placeholder="Copy the order rows from the order system and paste them here…" aria-label="Order rows"></textarea><button class="btn small">Read</button></div>
  </form>`;
  router.get(O, G(async (req, res) => {
    let list; let missing = false;
    try { list = await OB.sweepReady(db, await db.list(OB.T_, { order: 'pickup_date.asc' }), config); } catch (e) { if (!OB.isMissing(e)) throw e; list = []; missing = true; }
    const nBolw = list.filter((o) => OB.bolWarn(o)).length; const bolw = req.query.bolw === '1';
    if (bolw) list = list.filter((o) => OB.bolWarn(o));
    const t = la();
    const open = list.filter((o) => o.status !== 'shipped');
    const shippedAll = list.filter((o) => o.status === 'shipped').sort((a, b) => String(b.shipped_at).localeCompare(String(a.shipped_at)));
    // the latest 40 shipped (a truck is never split between the two lists); older: only shown when searching
    const cut = shippedAll.slice(0, 40); const cutK = new Set(cut.map((o) => OB.truckKey(o)).filter(Boolean));
    const shipped = shippedAll.filter((o, i) => i < 40 || cutK.has(OB.truckKey(o))); const older = shippedAll.filter((o) => !shipped.includes(o)).slice(0, 360);
    const wk = open.filter((o) => o.pickup_date && o.pickup_date <= PL.addDays(t, 6));
    const sm = wk.map(OB.summary);
    // open PO: green when every carton is on pallets; amber when marked Ready but cartons are short (no stock / can't fill)
    const shortCt = (o) => (o.short && ['open', 'ship_short'].includes(o.short.status) ? Object.values(o.short.lines || {}).reduce((a, x) => a + (x.need - x.have), 0) : 0);
    const builtCls = (o, s) => { if (o.status === 'shipped' || !s.need) return '';
      if (['ready', 'loading'].includes(o.status) && shortCt(o)) return 'ob-bshort';
      // green only when every item has all its cartons on pallets — not when one item's extra cartons cover another's missing ones
      return s.pallets && !OB.lineGaps(o).some((g) => g.d < 0) ? 'ob-built' : ''; };
    const row = (o, i, grp) => { const s = OB.summary(o);
      return html`<tr data-sh-q="${sq(o)}" class="${[OB.truckKey(o) && grpN.get(`${o.status === 'shipped' ? 's' : 'o'}:${OB.truckKey(o)}`) > 0 ? `ob-intr${Array.isArray(grp) && i === grp.length - 1 ? ' ob-intr-end' : ''}` : '', builtCls(o, s)].filter(Boolean).join(' ')}"><td class="ob-cbc">${o.status === 'shipped' ? '' : html`<input type="checkbox" form="ob-truck" name="ids" value="${o.id}" class="ob-cb" aria-label="${`Select PO ${o.po_no || o.so_no || ''}`}" data-po="${o.po_no || o.so_no || ''}" data-sku="${(o.lines || []).length === 1 ? o.lines[0].sku || o.lines[0].name || '' : `${(o.lines || []).length} items`}" data-ctns="${s.plan.ctns || s.need}" data-plt="${Math.max(s.plan.plt || 0, s.pallets)}" data-lb="${s.lb || s.plan.lb || 0}" data-load="${o.load_no || ''}" data-day="${o.pickup_date || ''}" data-time="${o.pickup_time || ''}">`}</td><td><b class="ob-day">${o.pickup_date === t ? 'Today' : o.pickup_date ? `${PL.short(o.pickup_date)}` : 'No date'}</b>${o.pickup_time ? html`<div class="sub">${o.pickup_time}</div>` : ''}</td>
        <td>${o.customer || '—'}</td><td class="ob-poc"><a href="${`${O}/${o.id}`}"><b>${o.po_no ? `PO ${o.po_no}` : o.so_no || '—'}</b></a>${o.po_no && o.so_no ? html`<div class="sub">${o.so_no}</div>` : ''}</td>
        <td>${(o.lines || []).length === 1 ? `${o.lines[0].sku || o.lines[0].name}` : `${(o.lines || []).length} SKUs`}<div class="sub">${fmtN((o.lines || []).reduce((a, l) => a + (Number(l.qty) || 0), 0))} pcs</div></td>
        <td class="ob-plan">${fmtN(s.plan.ctns)} ctns${s.plan.plt ? ` · ${s.plan.plt} plt` : ''}${s.plan.lb ? ` · ${fmtN(s.plan.lb)} lb` : ''}${(() => { const c = OB.calc(o); const fl = OB.planCheck(o);
          return html`<div class="sub ${fl.length ? 'ob-diff' : ''}" title="${fl.join(' · ')}">${c.lb || c.cbm ? `calc ${c.cbm ? `${c.cbm} m³` : ''}${c.lb ? ` · ~${fmtN(c.lb)} lb` : ''}${c.pallets ? ` · ${c.pallets} plt` : ''}` : (o.lines || []).length ? 'no carton data' : ''}${fl.length ? ' ⚠' : c.complete && (o.plan_lb || o.plan_plt) ? ' ✓' : ''}</div>`; })()}</td>
        <td>${!s.pallets && o.result?.from_bol ? html`${o.result.ctns != null ? `${fmtN(o.result.ctns)} ctns` : ''}${o.result.plt != null ? ` · ${o.result.plt} plt` : ''} <span class="sub">from BOL</span>` : s.pallets ? html`${fmtN(s.got)} ctns · ${s.pallets} plt${s.lb ? ` · ${fmtN(s.lb)} lb` : ''}${o.status === 'loading' ? html`<div class="sub">${s.loaded} of ${s.pallets} loaded</div>` : ''}` : '—'}</td>
        <td>${o.load_no ? `Load ${o.load_no}` : '—'}${o.routing ? html`<div class="sub">${o.routing}</div>` : ''}</td>
        <td>${docChips(o, L.tr('en'))}</td><td class="ob-stc">${stChip(o)}</td></tr>`; };
    // POs per truck, counted separately for the open list and the shipped list: a row is tinted as "on a truck" only
    // when its own list shows that truck's header (an open PO whose truck-mates already shipped stands alone)
    const grpN = new Map(); list.forEach((o) => { const k = OB.truckKey(o); if (!k) return; const g = `${o.status === 'shipped' ? 's' : 'o'}:${k}`; grpN.set(g, (grpN.get(g) || 0) + 1); });
    const admin = ST.can(req.staff?.role || ST.current()?.role, 'delete');
    // open orders: POs on one truck (same carrier load #) together under a truck row
    // POs without a load # are not on a truck yet: one section of their own, first (they need a load #)
    const noLoad = (xs, label) => (xs.length ? html`<tr class="ob-trh ob-trn"><td colspan="10"><div class="ob-trh-in"><span>📋 <b>${label}</b> — ${xs.length} PO${xs.length === 1 ? '' : 's'}</span></div></td></tr>${xs.map(row)}` : '');
    const rowsOpen = () => [noLoad(open.filter((o) => !OB.truckKey(o)), 'Not on a truck yet · no load #'), ...OB.trucks(open.filter((o) => OB.truckKey(o))).map((g) => { const ts = OB.truckSum(g.orders); const o0 = g.orders.find((o) => o.pickup_date) || g.orders[0]; const bno = g.orders.map((o) => o.bol_no).find(Boolean);
      return html`<tr class="ob-trh" data-sh-q="${g.orders.map(sq).join(' ')}"><td colspan="10"><div class="ob-trh-in"><span>🚚 <a href="${`${O}/truck/${encodeURIComponent(g.key)}`}"><b>Truck · Load ${g.orders[0].load_no}</b></a> · ${[...new Set(g.orders.map((o) => o.customer).filter(Boolean))].join(', ')} · ${o0.pickup_date ? (o0.pickup_date === t ? 'Today' : PL.short(o0.pickup_date)) : 'No date'}${o0.pickup_time ? ` ${o0.pickup_time}` : ''} — ${g.orders.length} PO${g.orders.length === 1 ? '' : 's'} · ${fmtN(ts.ctns)} ctns · ${ts.plt} plt${ts.lb ? ` · ~${fmtN(ts.lb)} lb` : ''}${bno ? html` <span class="sub">· BOL ${bno}</span>` : ''}</span>
        ${admin && g.orders.some((o) => o.status !== 'planned') ? html`<form method="post" action="${`${O}/truck/reset`}" data-confirm="${`Reset this truck? Everything the warehouse did on its ${g.orders.length} POs is cleared (pallets, photos, ticks, truck photo and BOL). The orders stay on the truck. This cannot be undone.`}"><input type="hidden" name="key" value="${g.key}"><button class="btn ghost small">↺ Reset truck</button></form>` : ''}</div></td></tr>${g.orders.map(row)}`; })];
    // shipped: the POs that left on one truck together under a truck row (ship date, what left, BOL check)
    const rowsShipped = (xs) => [...OB.trucks(xs.filter((o) => OB.truckKey(o))).map((g) => {
      const ss = g.orders.map(OB.summary); const ctns = g.orders.reduce((a, o, i) => a + (o.result?.ctns ?? (ss[i].got || ss[i].plan.ctns || 0)), 0); const plt = g.orders.reduce((a, o, i) => a + (o.result?.plt ?? (ss[i].pallets || ss[i].plan.plt || 0)), 0);
      const days = [...new Set(g.orders.map((o) => (o.bol_check?.date || String(o.shipped_at || '').slice(0, 10))).filter(Boolean))].sort(); const bno = g.orders.map((o) => o.bol_no).find(Boolean); const car = g.orders.map((o) => o.carrier).find(Boolean);
      const w = g.orders.reduce((a, o) => a + OB.bolWarn(o), 0); const ck = g.orders.some((o) => o.bol_check);
      return html`<tr class="ob-trh ob-trs" data-sh-q="${g.orders.map(sq).join(' ')}"><td colspan="10"><div class="ob-trh-in"><span>🚚 <a href="${`${O}/truck/${encodeURIComponent(g.key)}`}"><b>Truck · Load ${g.orders[0].load_no}</b></a> · ${[...new Set(g.orders.map((o) => o.customer).filter(Boolean))].join(', ')} · <b>Shipped ${days.map((d) => PL.short(d)).join(', ') || '—'}</b> — ${g.orders.length} PO${g.orders.length === 1 ? '' : 's'} · ${fmtN(ctns)} ctns · ${plt} plt${car ? html` <span class="sub">· ${car}</span>` : ''}${bno ? html` <span class="sub">· BOL ${bno}</span>` : ''}</span>
        ${ck ? (w ? html`<a class="ob-st bolw" href="${`${O}/truck/${encodeURIComponent(g.key)}`}">⚠ BOL ${w}</a>` : html`<span class="ob-st bolok">BOL ✓</span>`) : ''}</div></td></tr>${g.orders.map(row)}`; }), noLoad(xs.filter((o) => !OB.truckKey(o)), 'No load #')];
    const tbl = (rows) => html`<table class="ob-tbl"><thead><tr><th class="ob-cbc"></th><th>Pick-up</th><th>Customer</th><th>PO / SO</th><th>Items</th><th>Routing plan</th><th>Built / shipped</th><th>Carrier</th><th>Documents</th><th class="ob-stc">Status</th></tr></thead><tbody>${rows === 'open' ? rowsOpen() : rowsShipped(rows)}</tbody></table>`;
    opage(req, res, { title: 'Outbound shipments', body: html`
      <div class="page-heading"><div><h1>Outbound shipments</h1><p class="sub">Retail orders picked up from our warehouse. The warehouse builds the pallets, loads the truck and photographs the signed BOL under <a href="${B}">Shipping</a>.</p></div>
        <div class="ob-acts"><a class="btn ghost" href="${`${B}/bol`}">📷 Scan a BOL</a><form method="post" action="${`${O}/new`}"><button class="btn ghost">+ Type an order</button></form></div></div>
      ${missing ? html`<div class="flash warn">Run <code>supabase/outbound.sql</code> in Supabase first.</div>` : ''}
      <div class="ob-add">${dropBox()}<div class="ob-box"><h3>Next 7 days</h3>${wk.length} pick-up${wk.length === 1 ? '' : 's'} · ${fmtN(sm.reduce((a, s) => a + (s.plan.ctns || 0), 0))} cartons · ${sm.reduce((a, s) => a + (s.plan.plt || 0), 0)} pallets<br><span class="sub">${open.filter((o) => o.status !== 'planned').length} in progress · ${open.filter((o) => !o.load_no).length} without a load #</span></div></div>
      ${list.length ? html`<div class="ob-findbar">${searchBox((x) => x)}<div class="ob-view-seg" role="tablist" aria-label="Show">${[['open', 'Open', open.length], ['shipped', 'Shipped', shipped.length + older.length], ['all', 'All', list.length]].map(([v, t, n]) => html`<button type="button" role="tab" data-ob-view="${v}" aria-selected="${v === 'open' ? 'true' : 'false'}">${t} <span>${fmtN(n)}</span></button>`)}</div></div>` : ''}${nBolw || bolw ? html`<p class="ob-bolf">${bolw ? html`Showing <b>BOL warnings</b> only · <a href="${O}">Show all</a>` : html`<a href="${`${O}?bolw=1`}">⚠ ${nBolw} order${nBolw === 1 ? '' : 's'} closed with a BOL warning</a>`}</p>` : ''}
      <div class="ob-views" data-ob-v="${bolw ? 'all' : 'open'}">
      <section data-sh-grp class="ob-sec-open">${open.length ? tbl('open') : html`<p class="empty" data-sh-hide>No open orders. Paste the next orders from the order system above.</p>`}</section>
      ${shipped.length ? html`<section data-sh-grp class="ob-sec-shp"><h2 class="sec-h">Shipped</h2>${tbl(shipped)}</section>` : ''}
      ${older.length ? html`<section data-sh-grp data-sh-old hidden class="ob-sec-shp"><h2 class="sec-h">Older shipped</h2>${tbl(older)}</section>` : ''}
      </div>
      ${open.length ? html`<div class="ob-tbar" data-ob-tbar hidden><span data-ob-tcnt></span><button type="button" class="btn" data-open-dialog="ob-truckd">🚚 Put on one truck</button></div>
      <dialog id="ob-truckd" class="rp-modal ob-trd" aria-labelledby="ob-truckd-t"><form id="ob-truck" method="post" action="${`${O}/truck`}" enctype="multipart/form-data" data-busy>
        <div class="rp-top"><h2 id="ob-truckd-t">🚚 Put on one truck</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
        <p class="sub">These orders leave together: one truck, one BOL. The warehouse loads and ships them as one.</p>
        <div class="ob-tl" data-ob-tlist></div>
        <div class="ob-g2"><label class="fld">Carrier load # <input name="load_no" required maxlength="40" autocomplete="off" data-ob-tload></label><label class="fld">BOL # <span class="sub">optional</span><input name="bol_no" maxlength="40" autocomplete="off" placeholder="from the BOL"></label></div>
        <div class="ob-g2"><label class="fld">Pick-up date <input type="date" name="pickup_date" data-ob-tday></label><label class="fld">Pick-up time <input name="pickup_time" maxlength="20" placeholder="e.g. 2:00pm" data-ob-ttime></label></div>
        <label class="fld">BOL from the office <span class="sub">optional — PDF or photo, the warehouse sees it</span><input type="file" name="bol" accept="application/pdf,image/*"></label>
        <div class="ob-tbtns"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">🚚 Put on one truck</button></div></form></dialog>` : ''}` });
  }));
  router.post(`${O}/import`, G(async (req, res) => {
    const { fields: f, files } = await parseForm(req, { limitBytes: 20 * 1024 * 1024 });
    const file = flat(files?.file)[0] || null; let text = String(f.text || '');
    if (file && /^text\/|csv/.test(file.type || '') ) { text = `${text}\n${file.buffer.toString('utf8')}`; }
    if (!file && !text.trim()) { flash(res, 'warn', 'Paste a screenshot or the order rows first'); return res.redirect(O); }
    let orders;
    try { orders = await OB.extract({ text, file: file && !/^text\/|csv/.test(file.type || '') ? file : null }); }
    catch (e) { flash(res, 'warn', `Couldn't read it: ${e.message}`); return res.redirect(O); }
    if (!orders.length) { flash(res, 'warn', 'No orders found in that.'); return res.redirect(O); }
    const made = []; const upd = []; const skip = []; const bad = [];
    for (const x of orders) {
      try { const r = await OB.create(db, x, x.lines || [], by(req)); (r.dup ? skip : r.updated ? upd : made).push(r.order); }
      catch (e) { if (OB.isMissing(e)) throw new HttpError(400, 'Run supabase/outbound.sql in Supabase first'); console.error('Outbound import failed:', x.so_no, x.po_no, e.message); bad.push(`${x.so_no || x.po_no || 'order'}: ${e.message}`); }
    }
    // say which order and why — never a vague "skipped"
    const who = (o) => o.so_no || (o.po_no ? `PO ${o.po_no}` : o.customer || 'order');
    flash(res, bad.length || (!made.length && !upd.length) ? 'warn' : 'ok', [
      made.length ? `Added ${made.map(who).join(', ')}` : '', upd.length ? `Updated ${upd.map(who).join(', ')}` : '',
      skip.length ? `Not changed — the warehouse already started: ${skip.map(who).join(', ')}` : '', bad.length ? `Couldn't add ${bad.join('; ')}` : '',
    ].filter(Boolean).join(' · ') + (made.length || upd.length ? ' — check the pick-up and routing plan.' : ''));
    res.redirect(made.length + upd.length === 1 ? `${O}/${(made[0] || upd[0]).id}` : O);
  }));
  router.post(`${O}/truck`, G(async (req, res) => {
    const { fields: f, files } = await parseForm(req, { limitBytes: 30 * 1024 * 1024 });
    const ids = [].concat(f.ids || []).filter(Boolean); const os = [];
    for (const id of ids) os.push(await load(id));
    try { await OB.putOnTruck(db, os, { load_no: f.load_no, bol_no: f.bol_no, pickup_date: f.pickup_date, pickup_time: f.pickup_time, bol: flat(files?.bol), by: by(req) }); flash(res, 'ok', `On one truck: PO ${os.map((o) => o.po_no || o.so_no).join(', ')} — Load ${String(f.load_no || '').trim()}`); }
    catch (e) { flash(res, 'warn', /bol_no|bol_file|column/i.test(e.message) ? 'Run supabase/outbound-truck.sql in Supabase first' : e.message); }
    res.redirect(O);
  }));
  // the truck page (office): its POs, the BOL, edit, add / take off a PO
  router.get(`${O}/truck/:key`, G(async (req, res) => {
    const k = String(req.params.key || '').toUpperCase().replace(/\s+/g, ''); const list = await OB.all(db); const os = list.filter((o) => k && OB.truckKey(o) === k).sort((a, b) => String(a.po_no || '').localeCompare(String(b.po_no || '')));
    if (!os.length) throw new HttpError(404, 'Truck not found — no order has this carrier load # any more');
    const t = la(); const o0 = os.find((o) => o.pickup_date) || os[0]; const ss = os.map(OB.summary); const bol = os.find((o) => o.bol_file); const bno = os.map((o) => o.bol_no).find(Boolean); const car = os.map((o) => o.carrier).find(Boolean) || '';
    const plan = { c: ss.reduce((a, s) => a + (s.plan.ctns || s.need), 0), p: ss.reduce((a, s) => a + (s.plan.plt || 0), 0) }; const got = ss.reduce((a, s) => a + s.got, 0); const built = ss.reduce((a, s) => a + s.pallets, 0);
    const rdy = os.filter((o) => ['ready', 'loading', 'shipped'].includes(o.status)).length; const admin = ST.can(req.staff?.role || ST.current()?.role, 'delete');
    const free = list.filter((o) => o.status !== 'shipped' && OB.truckKey(o) !== k);
    const hist = os.flatMap((o) => (o.log || []).filter((x) => /truck|BOL/i.test(x.text)).map((x) => ({ ...x, po: o.po_no }))).sort((a, b) => String(b.at).localeCompare(String(a.at))).filter((x, i, a) => a.findIndex((y) => y.text.replace(/PO \S+/g, '') === x.text.replace(/PO \S+/g, '') && String(y.at).slice(0, 16) === String(x.at).slice(0, 16)) === i).slice(0, 10);
    const sid = canBol(req) && /^[a-z0-9]{6,24}$/.test(String(req.query?.scan || '')) ? String(req.query.scan) : '';
    const scanDlg = sid ? await scanView(req, sid, `${O}/truck/${encodeURIComponent(k)}`).then((v) => html`<dialog class="rp-modal ob-scandlg" data-autoopen aria-label="Check the BOL"><div class="ob-scanhd"><b>📄 Check the BOL against the orders — nothing changes until you confirm</b><a class="ob-scanx" href="${`${O}/truck/${encodeURIComponent(k)}`}" aria-label="Close">×</a></div>${v}</dialog>`).catch(() => '') : '';
    const bUrl = bol ? purl(bol, bol.bol_file) : ''; const bPdf = bol && /pdf/i.test(bol.bol_file.type || bol.bol_file.path);
    const st = (o, s) => (o.status === 'shipped' ? html`<span class="chip c-ok">Shipped${o.bol_check ? ` ${PL.short(o.bol_check.date)}` : ''}</span>${o.bol_check ? (OB.bolWarn(o) ? html` <a class="ob-st bolw" href="${`${O}/${o.id}`}" title="${o.bol_check.warnings.slice(0, -1).join(' · ')}">⚠ BOL ${OB.bolWarn(o)}</a>` : html` <span class="ob-st bolok">BOL ✓</span>`) : ''}` : o.status === 'ready' ? html`<span class="chip c-ok">Ready${o.spot ? ` · ${o.spot}` : ''}</span>` : o.status === 'loading' ? html`<span class="chip c-ok">Loading · ${s.loaded}/${s.pallets}</span>` : o.status === 'building' ? html`<span class="chip c-amb">Building</span>` : html`<span class="chip c-gr">Planned</span>`);
    opage(req, res, { title: `Truck ${os[0].load_no}`, body: html`
      <div class="page-heading"><div><a class="small" href="${O}">← Outbound shipments</a><div class="ob-trk-k">🚚 Truck · ${[...new Set(os.map((o) => o.customer).filter(Boolean))].join(', ')}</div><h1>Load ${os[0].load_no}</h1>
        <p class="sub">${[bno ? `BOL ${bno}` : '', car, o0.pickup_date ? `pick-up ${o0.pickup_date === t ? 'Today' : PL.short(o0.pickup_date)}${o0.pickup_time ? ` ${o0.pickup_time}` : ''}` : ''].filter(Boolean).join(' · ')}</p></div>
        <div class="ob-acts"><a class="btn ghost" href="${`${B}/truck/${encodeURIComponent(k)}`}">Warehouse view</a><a class="btn ghost" href="${`${B}/bol`}">📷 Scan a BOL</a></div></div>
      <div class="ob-tk"><div><span>POs</span><b>${os.length}</b></div><div><span>Cartons</span><b>${fmtN(got)}</b> <em>of ${fmtN(plan.c)} on pallets</em></div><div><span>Pallets</span><b>${built}</b> <em>of ${plan.p || '—'} built</em></div><div><span>Ready</span><b>${rdy} of ${os.length}</b></div></div>
      ${os.some(OB.needsRestore) ? html`<form method="post" action="${`${O}/truck/${encodeURIComponent(k)}/restore`}" class="ob-rest"><span>⚠ An earlier BOL scan wrote the BOL numbers over the routing plan of ${os.filter(OB.needsRestore).length} order${os.filter(OB.needsRestore).length === 1 ? '' : 's'} (${os.filter(OB.needsRestore).map((o) => `PO ${o.po_no}`).join(', ')}).</span><button class="btn small">Restore the orders</button></form>` : ''}
      <div class="ob-tgrid"><div>
        <table class="ob-tbl"><thead><tr><th>PO</th><th>SO</th><th>Items</th><th class="n">Order plan</th><th class="n">BOL</th><th>Built</th><th>Status</th><th></th></tr></thead><tbody>
        ${os.map((o, i) => { const s = ss[i]; const noItems = !(o.lines || []).some((l) => l.sku || l.product_id); return html`<tr><td><a href="${`${O}/${o.id}`}"><b>${o.po_no || '—'}</b></a></td><td>${o.so_no || html`<span class="sub">—</span>`}</td>
          <td>${noItems ? html`<a class="chip c-amb" href="${`${O}/${o.id}?edit=items#items`}">⚠ Add items</a>` : (o.lines || []).length === 1 ? o.lines[0].sku || o.lines[0].name : `${o.lines[0].sku || o.lines[0].name} +${o.lines.length - 1}`}</td>
          <td class="n">${fmtN(s.plan.ctns || s.need)} ctns · ${s.plan.plt || '—'} plt</td>
          <td class="n">${o.bol_plan ? (() => { const bd = OB.bolDiff(o); const cl = (f) => (bd.some((d) => d.field === f) ? 'ob-bdif' : ''); return html`<span class="${cl('ctns')}">${o.bol_plan.ctns != null ? fmtN(o.bol_plan.ctns) : '—'} ctns</span> · <span class="${cl('plt')}">${o.bol_plan.plt ?? '—'} plt</span>`; })() : html`<span class="sub">—</span>`}</td>
          <td><span class="ob-bar"><span style="${`width:${s.plan.plt ? Math.min(100, Math.round((s.pallets / s.plan.plt) * 100)) : s.pallets ? 100 : 0}%`}"></span></span>${s.pallets}/${s.plan.plt || '—'}</td><td>${st(o, s)}</td>
          <td>${o.status === 'shipped' ? '' : html`<form method="post" action="${`${O}/${o.id}/offtruck`}" data-confirm="${`Take PO ${o.po_no || o.so_no} off this truck? It will ship on its own.`}"><input type="hidden" name="back" value="truck"><button class="linkbtn">Take off</button></form>`}</td></tr>`; })}
        </tbody></table>
        ${os.some((o) => o.bol_plan && OB.bolDiff(o).length) ? html`<p class="sub"><span class="ob-bdif">Orange</span> = the BOL says something else than the order. The order is not changed — check with the customer or the carrier which one is right.</p>` : ''}
        ${os.some((o) => !(o.lines || []).some((l) => l.sku || l.product_id)) ? html`<p class="sub">Orders added from the BOL have no items yet — the warehouse counts cartons only. Add the items (paste the order screenshot under Outbound shipments) to get the volume check.</p>` : ''}
        ${free.length ? html`<form method="post" action="${`${O}/truck/${encodeURIComponent(k)}/add`}" class="ob-tadd">${ddSel('id', '', [['', '+ Add a PO to this truck…'], ...free.map((o) => [o.id, `PO ${o.po_no || '—'} · ${o.customer || ''} · ${o.so_no || ''}${o.load_no ? ` · load ${o.load_no}` : ''}`])], { cls: 'ob-dd' })}<button class="btn ghost">Add</button></form>` : ''}
      </div><aside class="ob-side">
        ${canBol(req) && os.some((o) => o.status !== 'shipped') ? html`<div class="card ob-closec" id="close"><b>Truck left without the warehouse steps?</b>${o0.pickup_date && o0.pickup_date < t && os.some((o) => o.status !== 'shipped' && !(o.pallets || []).length) ? html`<p class="ob-cbw">⚠ The pick-up date has passed and ${os.filter((o) => o.status !== 'shipped' && !(o.pallets || []).length).length} PO${os.filter((o) => o.status !== 'shipped' && !(o.pallets || []).length).length === 1 ? ' was' : 's were'} not built or loaded in the portal.</p>` : ''}
          <p class="sub">Close all ${os.filter((o) => o.status !== 'shipped').length} open PO${os.filter((o) => o.status !== 'shipped').length === 1 ? '' : 's'} at once with one signed BOL and the actual ship date. The AI checks each PO against the BOL.</p>
          <button type="button" class="btn" data-open-dialog="ob-closebol" data-autoopen-hash="close">✓ Close the truck with signed BOL…</button></div>
          ${closeDlg(`${O}/truck/${encodeURIComponent(k)}/close-bol`, { load: os[0].load_no, customer: [...new Set(os.map((o) => o.customer).filter(Boolean))].join(', '), pos: os.filter((o) => o.status !== 'shipped').map((o) => o.po_no || o.so_no) }, o0.pickup_date)}` : ''}
        <div class="card"><b>📄 BOL</b>${bol ? html`${bPdf ? html`<a class="ob-tbolp" href="${bUrl}" data-preview="${bUrl}" data-type="pdf" target="_blank" rel="noopener">📄 ${bol.bol_file.name || 'BOL.pdf'}</a>` : html`<a href="${bUrl}" data-preview="${bUrl}" data-type="image" data-cap="${`BOL ${bno || ''}`}"><img class="ob-tbolimg" src="${bUrl}" alt="The BOL"></a>`}` : html`<p class="sub">No BOL yet.</p>`}
          ${canBol(req) ? html`<form method="post" action="${`${B}/bol`}" enctype="multipart/form-data" class="fw-drop ob-bdrop" data-fwd-drop data-fwd-busy="AI is reading the BOL" data-busy><input type="hidden" name="truck" value="${k}">` : html`<form method="post" action="${`${O}/truck/${encodeURIComponent(k)}/bol`}" enctype="multipart/form-data" class="fw-drop ob-bdrop" data-fwd-drop data-fwd-busy="Saving" data-busy>`}
            <input type="file" name="bol" hidden data-fwd-file accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,image/*,application/pdf">
            <div class="fw-dz" data-fwd-zone tabindex="0"><span aria-hidden="true">📄</span><span><b>${bol ? 'Replace the BOL' : 'Add the BOL'}</b> — drop the PDF or photo here, paste it (⌘V) or <button type="button" class="link small" data-fwd-choose>choose a file</button></span></div></form>
          <div class="ob-trc-a"><a class="btn ghost small" href="${`${B}/bol`}">📷 ${bol ? 'Scan again' : 'Scan a BOL'}</a><span class="sub">AI reads the BOL — you check it before anything changes</span></div></div>
        <div class="card"><b>Truck</b><form method="post" action="${`${O}/truck/${encodeURIComponent(k)}/edit`}" class="ob-tedit">
          <label>Carrier load #<input name="load_no" value="${os[0].load_no}" required maxlength="40"></label><label>BOL #<input name="bol_no" value="${bno || ''}" maxlength="40"></label>
          <label>Carrier<input name="carrier" value="${car}" maxlength="80"></label><div class="ob-g2"><label>Pick-up date<input type="date" name="pickup_date" value="${o0.pickup_date || ''}"></label><label>Time<input name="pickup_time" value="${o0.pickup_time || ''}" maxlength="20"></label></div>
          <button class="btn ghost small">Save for all ${os.length} POs</button></form></div>
        ${hist.length ? html`<div class="card"><b>History</b><ul class="ob-thist">${hist.map((x) => html`<li><span class="sub">${stamp(x.at)} · ${x.by || ''}</span> ${x.text}</li>`)}</ul></div>` : ''}
        ${admin && os.some((o) => o.status !== 'planned') ? html`<form method="post" action="${`${O}/truck/reset`}" data-confirm="${`Reset this truck? Everything the warehouse did on its ${os.length} POs is cleared (pallets, photos, ticks, truck photo and BOL photo). The orders stay on the truck. This cannot be undone.`}" style="text-align:right"><input type="hidden" name="key" value="${k}"><input type="hidden" name="back" value="truck"><button class="btn ghost">↺ Reset truck</button></form>` : ''}
      </aside></div>
      ${scanDlg}${await closeCheckDlg(req, req.query?.close)}` });
  }));
  router.post(`${O}/truck/:key/restore`, G(async (req, res) => {
    const k = String(req.params.key || ''); const os = (await OB.all(db)).filter((o) => OB.truckKey(o) === k && OB.needsRestore(o)); let n = 0;
    for (const o of os) { if (await OB.restorePlan(db, o, by(req))) n++; }
    flash(res, 'ok', n ? `Routing plan restored on ${n} order${n === 1 ? '' : 's'} — the BOL numbers are kept only to compare` : 'Nothing to restore'); res.redirect(`${O}/truck/${encodeURIComponent(k)}`);
  }));
  router.post(`${O}/truck/:key/edit`, G(async (req, res) => {
    const k = String(req.params.key || ''); const { fields: f } = await parseForm(req); const os = (await OB.all(db)).filter((o) => OB.truckKey(o) === k && o.status !== 'shipped');
    if (!os.length) throw new HttpError(404, 'Truck not found');
    try { const done = await OB.putOnTruck(db, os, { load_no: f.load_no, bol_no: f.bol_no, pickup_date: f.pickup_date, pickup_time: f.pickup_time, by: by(req) });
      if (String(f.carrier || '').trim()) for (const o of done) await db.update(OB.T_, { id: o.id }, { carrier: String(f.carrier).trim().slice(0, 80) });
      flash(res, 'ok', 'Saved for every PO on the truck'); return res.redirect(`${O}/truck/${encodeURIComponent(OB.truckKey(done[0]))}`); }
    catch (e) { flash(res, 'warn', e.message); return res.redirect(`${O}/truck/${encodeURIComponent(k)}`); }
  }));
  router.post(`${O}/truck/:key/add`, G(async (req, res) => {
    const k = String(req.params.key || ''); const { fields: f } = await parseForm(req); const list = await OB.all(db); const os = list.filter((o) => OB.truckKey(o) === k);
    const o = list.find((x) => x.id === f.id); if (!os.length || !o) { flash(res, 'warn', 'Pick a PO to add'); return res.redirect(`${O}/truck/${encodeURIComponent(k)}`); }
    const ref = os.find((x) => x.bol_file) || os[0];
    try { await OB.putOnTruck(db, [o], { load_no: os[0].load_no, bol_no: ref.bol_no, pickup_date: ref.pickup_date, pickup_time: ref.pickup_time, bolRef: ref.bol_file || null, by: by(req) }); flash(res, 'ok', `PO ${o.po_no || o.so_no} is on the truck`); } catch (e) { flash(res, 'warn', e.message); }
    res.redirect(`${O}/truck/${encodeURIComponent(k)}`);
  }));
  router.post(`${O}/truck/:key/bol`, G(async (req, res) => {
    const k = String(req.params.key || ''); const { files } = await parseForm(req, { limitBytes: 30 * 1024 * 1024 }); const os = (await OB.all(db)).filter((o) => OB.truckKey(o) === k);
    const file = flat(files?.bol)[0]; if (!os.length || !file) { flash(res, 'warn', 'Choose the BOL file'); return res.redirect(`${O}/truck/${encodeURIComponent(k)}`); }
    try { await OB.putOnTruck(db, os.filter((o) => o.status !== 'shipped'), { load_no: os[0].load_no, bol_no: os.map((o) => o.bol_no).find(Boolean) || '', bol: [file], by: by(req) }); flash(res, 'ok', 'BOL saved for every PO on the truck'); }
    catch (e) { flash(res, 'warn', /bol_no|bol_file|column/i.test(e.message) ? 'Run supabase/outbound-truck.sql in Supabase first' : e.message); }
    res.redirect(`${O}/truck/${encodeURIComponent(k)}`);
  }));
  router.post(`${O}/truck/reset`, G(async (req, res) => {
    if (!ST.can(req.staff?.role || ST.current()?.role, 'delete')) throw new HttpError(403, 'Only an Admin can reset a truck');
    const { fields: f } = await parseForm(req); const k = String(f.key || ''); const os = k ? (await OB.all(db)).filter((o) => OB.truckKey(o) === k) : [];
    if (!os.length) throw new HttpError(404, 'Truck not found');
    for (const o of os) await OB.resetShipment(db, await OB.get(db, o.id), by(req));
    flash(res, 'ok', `Truck reset — ${os.length} POs back to Planned`); res.redirect(f.back === 'truck' ? `${O}/truck/${encodeURIComponent(k)}` : O);
  }));
  router.post(`${O}/:id/offtruck`, G(async (req, res) => {
    const o = await load(req.params.id); const { fields: f } = await parseForm(req); const k = OB.truckKey(o);
    try { await OB.offTruck(db, o, by(req)); flash(res, 'ok', `PO ${o.po_no || o.so_no || ''} taken off the truck — it ships on its own now`); } catch (e) { flash(res, 'warn', e.message); }
    const left = k ? (await OB.all(db)).filter((x) => OB.truckKey(x) === k).length : 0;
    res.redirect(f.back === 'truck' && left ? `${O}/truck/${encodeURIComponent(k)}` : `${O}/${o.id}`);
  }));
  router.post(`${O}/new`, G(async (req, res) => {
    try { const o = await db.insert(OB.T_, { customer: null, status: 'planned', lines: [], pallets: [], load: {}, log: [{ at: new Date().toISOString(), by: by(req), text: 'Added' }], created_by: by(req), created_at: new Date().toISOString(), updated_at: new Date().toISOString() }); res.redirect(`${O}/${o.id}`); }
    catch (e) { if (OB.isMissing(e)) throw new HttpError(400, 'Run supabase/outbound.sql in Supabase first'); throw e; }
  }));
  // popup: close with the signed BOL (one order, or a whole truck)
  const closeDlg = (action, { load = '', customer = '', pos = [] }, pickup) => html`<dialog id="ob-closebol" class="rp-modal" aria-labelledby="ob-closebol-t"><form method="post" action="${action}" enctype="multipart/form-data" data-busy>
    <div class="rp-top"><h2 id="ob-closebol-t">Close with signed BOL</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
    <div class="ob-cdh">${load ? html`<div class="ob-cdl"><span>🚚 Load</span><b>${load}</b></div>` : ''}<div class="ob-cdc">${customer ? html`<b>${customer}</b>` : ''}<span>${pos.length} PO${pos.length === 1 ? '' : 's'}</span></div>
      <div class="ob-cdp">${pos.map((p) => html`<span>PO ${p}</span>`)}</div></div>
    <div class="fld"><span>Signed BOL <span class="sub">required — PDF or photos, every page</span></span>
      <div class="mdrop small" data-filebox data-max="10"><div class="mdrop-box"><input type="file" name="bol" multiple required accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,application/pdf,image/*" title="" aria-label="Signed BOL"><span class="dz-main" data-main>Drop the signed BOL here, paste it (⌘V) or <u>choose</u></span><span class="dz-hint">PDF or photos · several pages at once</span></div><ul class="dz-list" data-list></ul><p class="dz-note" data-note role="status"></p></div></div>
    <label class="fld">Actual ship date <span class="sub">required</span><input type="date" name="date" required value="${pickup && pickup <= la() ? pickup : la()}" max="${la()}"></label>
    <label class="fld">What happened <span class="sub">optional</span><textarea name="note" rows="2" maxlength="500" placeholder="e.g. loaded by the day shift, scanner was down"></textarea></label>
    <p class="sub">Next: the AI reads the BOL and you see how it compares with each order — nothing is shipped until you confirm.</p>
    <div class="ob-tbtns"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">Read the BOL →</button></div></form></dialog>`;
  // BOL check of an order closed with the signed BOL
  function shortCard(o, req) {
    const sh = o.short; const op = sh.status === 'open';
    return html`<div class="${`card ob-short ${op ? 'open' : ''}`}" id="short"><h2 class="sec-h">${op ? '⚠ Not enough stock' : sh.status === 'wait' ? '⏳ Waiting for stock' : '✓ Ships short'}</h2>
      <table class="ob-bct"><thead><tr><th>Item</th><th class="n">Order</th><th class="n">There are</th><th class="n">Short</th></tr></thead><tbody>${Object.values(sh.lines || {}).map((x) => html`<tr><td><b>${x.sku}</b></td><td class="n">${fmtN(x.need)}</td><td class="n">${fmtN(x.have)}</td><td class="n bad">−${fmtN(x.need - x.have)}</td></tr>`)}</tbody></table>
      <p class="sub">${OB.SHORT_WHY[sh.reason]}${sh.note ? ` · “${sh.note}”` : ''} · reported by ${sh.by || '—'} · ${stamp(sh.at)}${!op ? ` · decided by ${sh.decided_by || '—'} ${stamp(sh.decided_at)}` : ''}</p>
      ${(sh.photos || []).length ? html`<div class="ob-trc-a">${sh.photos.map((f) => html`<a href="${purl(o, f)}" data-preview="${purl(o, f)}" data-type="image" target="_blank" rel="noopener"><img class="ob-shimg" src="${purl(o, f)}" alt="Photo"></a>`)}</div>` : ''}
      ${op && canBol(req) ? html`<form method="post" action="${`${O}/${o.id}/short/decide`}" class="ob-shdec">
        <label class="fld">Note <span class="sub">optional</span><input name="note" maxlength="300" placeholder="e.g. customer agreed / told the buyer"></label>
        <button class="btn" name="action" value="ship" data-confirm="${`Ship short? The order is lowered to the cartons there are (${OB.shortText(o)}).`}">Ship short</button>
        <div class="ob-shw"><input type="date" name="date" min="${la()}" value="${o.pickup_date && o.pickup_date > la() ? o.pickup_date : ''}" aria-label="New pick-up date"><button class="btn ghost" name="action" value="wait">Wait for stock — new pick-up date</button></div>
        <button class="btn ghost small" name="action" value="found">Found — ships in full</button></form>`
        : op ? html`<p class="sub">The warehouse manager or lead decides. The truck can't be loaded until then.</p>` : ''}</div>`;
  }
  function bolCard(o, req) {
    const c = o.bol_check; const n = c.real || 0; const v = (x) => (x == null ? '—' : typeof x === 'number' ? fmtN(x) : x);
    const br = c.bol_row;
    return html`<div class="${`card ob-bc ${n && !c.checked ? 'warn' : 'ok'}`}"><h2 class="sec-h">${n ? (c.checked ? `✓ BOL check — ${n} warning${n === 1 ? '' : 's'}, checked` : `⚠ BOL check — ${n} warning${n === 1 ? '' : 's'}`) : '✓ BOL check — matches'}</h2>
      ${br ? html`<div class="ob-bcrow"><span>On the BOL</span><b>PO ${br.po}</b> · ${br.ctns != null ? `${fmtN(br.ctns)} ctns` : '— ctns'} · ${br.plt != null ? `${br.plt} plt` : '— plt'}${br.plt0 != null && br.plt0 !== br.plt ? html` <s class="sub">${br.plt0}</s>` : ''} · ${br.lb != null ? `${fmtN(br.lb)} lb` : '— lb'}${br.by_hand ? html` <em>handwritten</em>` : ''}${br.note ? html` <span class="sub">“${br.note}”</span>` : ''}</div>` : c.read === false ? '' : html`<div class="ob-bcrow none">This PO's row was not found on the BOL</div>`}
      ${c.rows.length ? html`<table class="ob-bct"><thead><tr><th></th><th class="n">Order / plan</th><th class="n">Signed BOL</th><th></th></tr></thead><tbody>${c.rows.map((r) => html`<tr><td>${r.label}</td><td class="n">${r.k === 'date' ? PL.short(r.plan) : v(r.plan)}</td><td class="n">${r.k === 'date' ? PL.short(r.got) : v(r.got)}</td><td class="${r.ok === false ? 'bad' : r.ok ? 'ok' : ''}">${r.ok === false ? (r.d != null ? `${r.d > 0 ? '+' : ''}${fmtN(r.d)}` : '✕') : r.ok ? '✓' : r.filled ? html`<span class="ob-fill">saved</span>` : ''}</td></tr>`)}</tbody></table>` : ''}
      <ul class="ob-bcw">${c.warnings.map((w) => html`<li>${w}</li>`)}</ul>
      <p class="sub">Closed by ${c.by || '—'} · ${stamp(c.at)} · ship date ${PL.short(c.date)}${c.bol_no ? ` · BOL ${c.bol_no}` : ''}${c.carrier ? ` · ${c.carrier}` : ''}${c.note ? ` · “${c.note}”` : ''}${c.checked ? ` · checked by ${c.checked_by || ''}` : ''}</p>
      <div class="ob-trc-a">${(o.load?.papers || []).slice(-3).map((f) => html`<a class="btn ghost small" href="${purl(o, f)}" data-preview="${purl(o, f)}" data-type="${/pdf/i.test(f.type || f.path) ? 'pdf' : 'image'}" target="_blank" rel="noopener">📄 Signed BOL</a>`)}
        ${n && !c.checked && canBol(req) ? html`<form method="post" action="${`${O}/${o.id}/bol-checked`}"><button class="btn ghost small">Mark checked</button></form>` : ''}</div></div>`;
  }
  router.get(`${O}/:id`, G(async (req, res) => {
    const o = await load(req.params.id); const s = OB.summary(o); const ld = o.load || {}; const shipped = o.status === 'shipped';
    const mates = OB.truckKey(o) ? OB.truckOf(await OB.all(db), o) : [o];
    const inp = (n, l, v, extra = '') => html`<label>${l}<input name="${n}" value="${v ?? ''}" ${raw(extra)}></label>`;
    const lines = [...(o.lines || []), {}, ...(o.lines || []).length ? [] : [{}]];
    const prods = (await db.list('products', { select: 'id,product_name,supplier_sku,units_per_carton', order: 'product_name.asc' }).catch(() => [])).filter((p) => p.product_name);
    // a SKU with no product: the likely ones first (SKU looks alike / name matches the description) — the office confirms with one click
    const sug = Object.fromEntries((o.lines || []).filter((l) => !l.product_id).map((l) => [l.id, OB.suggest(prods, l)]));
    const pLabel = (p) => `${p.supplier_sku ? `${p.supplier_sku} · ` : ''}${p.product_name}`;
    const pOpts = (l) => { const top = (sug[l.id] || []).map((x) => x.product.id);
      return [['', l.pack_from === 'po' ? 'Packing from our PO — link a product' : '⚠ Link product…'], ...(sug[l.id] || []).map((x) => [x.product.id, `★ ${pLabel(x.product)}`]), ...prods.filter((p) => !top.includes(p.id)).map((p) => [p.id, pLabel(p)])]; };
    const th = await thumbs(db, [...(o.lines || []).map((l) => l.product_id), ...Object.values(sug).flat().map((x) => x.product.id)]);
    const pname = Object.fromEntries(prods.map((p) => [p.id, p.product_name]));
    // items: a clean read-only table once the lines are set; "Edit items" unlocks the inputs (numbers rarely change by hand)
    const editing = !shipped && (req.query.edit === 'items' || !(o.lines || []).length);
    const same = (a2, b2) => String(a2 || '').toLowerCase().replace(/[^a-z0-9]+/g, '') === String(b2 || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    const itemsView = () => { const rows = o.lines || []; const tot = OB.calc(o);
      const cell = (l) => { const c = OB.calc({ lines: [l] }); return { c, kg: c.kg ? Math.round(c.kg * 2.20462) : null }; };
      return html`<div class="ob-ih" id="items"><h2 class="sec-h">Items</h2>${shipped ? '' : html`<a class="btn ghost small" href="${`${O}/${o.id}?edit=items#items`}">✎ Edit items</a>`}</div>
        <table class="ob-view"><thead><tr><th>Item</th><th class="n">Qty</th><th class="n">Pcs / ctn</th><th class="n">Cartons</th><th>Carton</th><th class="n">m³</th><th class="n">lb</th></tr></thead><tbody>
        ${rows.map((l) => { const { c, kg } = cell(l); const p = l.product_id ? prods.find((x) => x.id === l.product_id) : null; const hasSug = !l.product_id && (sug[l.id] || []).length;
          return html`<tr class="${l.product_id ? '' : 'ob-unl'}"><td><div class="ob-itm">${l.product_id && th[l.product_id] ? html`<img src="${th[l.product_id]}" alt="">` : html`<span class="ob-nopic sm" aria-hidden="true">${l.product_id ? '□' : '?'}</span>`}
              <div><b>${l.sku || '—'}</b> <span>${l.name || ''}</span>
                ${p ? html`<div class="sub">${same(p.product_name, l.name) && same(p.supplier_sku, l.sku) ? '' : same(p.product_name, l.name) ? html`Catalog SKU ${p.supplier_sku || '—'} · ` : html`Catalog: ${pLabel(p)} · `}<a href="${`/admin/products/${p.id}`}" target="_blank" rel="noopener">Open product ↗</a></div>`
                  : html`<div class="sub ob-diff">${l.pack_from === 'po' ? 'Packing from our PO — not linked to a product' : '⚠ Not linked to a product'}</div>`}</div></div>
              <input type="hidden" name="l_id" value="${l.id}"><input type="hidden" name="l_sku" value="${l.sku || ''}"><input type="hidden" name="l_name" value="${l.name || ''}"><input type="hidden" name="l_qty" value="${l.qty || ''}"><input type="hidden" name="l_upc" value="${l.upc || ''}">${l.product_id ? html`<input type="hidden" name="l_pid" value="${l.product_id}">` : ''}</td>
            <td class="n">${fmtN(l.qty)}</td><td class="n">${l.upc || '—'}</td><td class="n"><b>${fmtN(OB.ctnsOf(l)) || '—'}</b></td>
            <td class="sub">${l.l && l.w && l.h ? `${cm(l.l)}×${cm(l.w)}×${cm(l.h)} cm` : '—'}${l.kg ? html`<br>${l.kg} kg` : ''}</td><td class="n">${c.cbm ?? '—'}</td><td class="n">${kg ? fmtN(kg) : '—'}</td></tr>
          ${!l.product_id ? html`<tr class="ob-unlr"><td colspan="7">${hasSug ? html`<div class="ob-sug" role="group" aria-label="${`Suggested product for ${l.sku || l.name}`}"><span class="ob-sugq">Is this the product for <b>${l.sku || l.name}</b>?</span>
              ${sug[l.id].map((x, k) => html`<div class="ob-sugi ${k ? 'alt' : ''}">${th[x.product.id] ? html`<img src="${th[x.product.id]}" alt="">` : html`<span class="ob-nopic sm" aria-hidden="true">□</span>`}<span class="ob-sugt"><b>${pLabel(x.product)}</b><span class="sub">${x.why}${x.product.units_per_carton ? ` · ${x.product.units_per_carton}/ctn` : ''}</span></span>
                <a class="small" href="${`/admin/products/${x.product.id}`}" target="_blank" rel="noopener">View ↗</a><button class="${`btn small ${k ? 'ghost' : ''}`}" name="confirm_link" value="${`${l.id}:${x.product.id}`}">${k ? 'This one' : 'Yes, link it'}</button></div>`)}</div>` : ''}
              <div class="ob-prodrow">${ddSel('l_pid', '', pOpts(l), { cls: 'ob-dd need' })}<span class="sub">Pick the product and Save — the next orders with this SKU link by themselves.</span></div></td></tr>` : ''}`; })}
        </tbody><tfoot><tr><td>Total</td><td class="n">${fmtN(rows.reduce((a2, l) => a2 + (Number(l.qty) || 0), 0))}</td><td></td><td class="n"><b>${fmtN(tot.ctns)}</b></td><td></td><td class="n">${tot.cbm ?? '—'}</td><td class="n">${tot.kg ? fmtN(Math.round(tot.kg * 2.20462)) : '—'}</td></tr></tfoot></table>
        <p class="sub">Weights are cartons only (gross); the Calculated line above adds ~45 lb per pallet.</p>`; };
    opage(req, res, { title: `${o.customer || 'Order'} ${o.po_no || ''}`, body: html`${await closeCheckDlg(req, req.query?.close)}
      <div class="page-heading"><div><a class="small" href="${O}">← Outbound shipments</a><h1>${o.customer || 'New order'} ${o.po_no ? `· PO ${o.po_no}` : ''}</h1><p class="sub">${[o.so_no, OB.STATUS[o.status], o.pickup_date ? `pick-up ${PL.short(o.pickup_date)}${o.pickup_time ? ` ${o.pickup_time}` : ''}` : ''].filter(Boolean).join(' · ')}</p></div>
        <div class="ob-acts">${o.status === 'shipped' ? html`<a class="btn" href="${`${B}/${o.id}/report.pdf`}" data-preview="${`${B}/${o.id}/report.pdf`}" data-type="pdf" target="_blank" rel="noopener">Review shipment</a>` : ''}<a class="btn ghost" href="${`${B}/${o.id}/labels.pdf`}" target="_blank" rel="noopener">Pallet labels (4×6)</a><a class="btn ghost" href="${`${B}/${o.id}`}">Warehouse view</a></div></div>
      <div class="ob-grid"><form method="post" action="${`${O}/${o.id}`}" class="card ob-form"><button class="sr-only" tabindex="-1" aria-hidden="true">Save</button>
        <h2 class="sec-h">Order</h2>
        <div class="ob-f3">${inp('customer', 'Customer', o.customer, 'required')}${inp('so_no', 'SO #', o.so_no)}${inp('po_no', 'PO #', o.po_no)}</div>
        <div class="ob-f3">${inp('pickup_date', 'Pick-up date', o.pickup_date, 'type="date"')}${inp('pickup_time', 'Pick-up time', o.pickup_time, 'placeholder="e.g. 2:00pm"')}${inp('ship_date', 'Requested ship date', o.ship_date, 'type="date"')}</div>
        <div class="ob-f3">${inp('routing', 'Routing #', o.routing, 'placeholder="RTS ID: 42640977"')}${inp('load_no', 'Carrier load #', o.load_no)}${inp('carrier', 'Carrier', o.carrier)}</div>
        <h2 class="sec-h">Routing plan <span class="sub">what the customer approved — the warehouse sees built vs plan</span></h2>
        <div class="ob-f4">${inp('plan_ctns', 'Cartons', o.plan_ctns, 'type="number" min="0"')}${inp('plan_plt', 'Pallets', o.plan_plt, 'type="number" min="0"')}${inp('plan_lb', 'Weight (lb)', o.plan_lb, 'type="number" min="0"')}${inp('trailer', 'Trailer #', o.trailer)}</div>
        <label>Notes <textarea name="notes" rows="2" placeholder="e.g. 50b, 3p, 900lbs DFSU7357159">${o.notes || ''}</textarea></label>
        ${calcBox(o)}
        ${editing ? html`<div class="ob-ih" id="items"><h2 class="sec-h">Items <span class="sub">editing</span></h2><a class="btn ghost small" href="${`${O}/${o.id}#items`}">Cancel</a></div>
        <table class="ob-lines"><thead><tr><th></th><th>SKU</th><th>Description</th><th>Qty (pcs)</th><th>Pcs / carton</th><th>Cartons</th><th></th></tr></thead><tbody>
          ${lines.map((l) => { const c = l.id ? OB.calc({ lines: [l] }) : null; const dis = shipped ? raw('disabled') : '';
            const hasSug = !shipped && l.id && !l.product_id && (sug[l.id] || []).length;
            return html`<tr class="ob-lr"><td rowspan="${hasSug ? 3 : 2}" class="ob-pic">${l.product_id && th[l.product_id] ? html`<img src="${th[l.product_id]}" alt="">` : html`<span class="ob-nopic" aria-hidden="true">${l.id ? (l.product_id ? '□' : '?') : ''}</span>`}</td>
              <td><input type="hidden" name="l_id" value="${l.id || ''}"><input name="l_sku" value="${l.sku || ''}" ${dis}></td><td><input name="l_name" value="${l.name || ''}" ${dis}></td><td><input name="l_qty" type="number" min="0" value="${l.qty || ''}" ${dis}></td><td><input name="l_upc" type="number" min="0" value="${l.upc || ''}" placeholder="from catalog" ${dis}></td><td class="ob-ct">${l.id ? fmtN(OB.ctnsOf(l)) || '—' : ''}</td><td class="ob-del">${l.id && !shipped ? html`<button class="ob-x" name="del_line" value="${l.id}" data-confirm="${`Delete the line ${l.sku || l.name || ''}?`}" title="Delete line" aria-label="${`Delete line ${l.sku || l.name || ''}`}">×</button>` : ''}</td></tr>
            ${hasSug ? html`<tr class="ob-sugr"><td colspan="6"><div class="ob-sug" role="group" aria-label="${`Suggested product for ${l.sku || l.name}`}"><span class="ob-sugq">Is this the product for <b>${l.sku || l.name}</b>?</span>
              ${sug[l.id].map((x, k) => html`<div class="ob-sugi ${k ? 'alt' : ''}">${th[x.product.id] ? html`<img src="${th[x.product.id]}" alt="">` : html`<span class="ob-nopic sm" aria-hidden="true">□</span>`}<span class="ob-sugt"><b>${pLabel(x.product)}</b><span class="sub">${x.why}${x.product.units_per_carton ? ` · ${x.product.units_per_carton}/ctn` : ''}</span></span>
                <a class="small" href="${`/admin/products/${x.product.id}`}" target="_blank" rel="noopener">View ↗</a><button class="${`btn small ${k ? 'ghost' : ''}`}" name="confirm_link" value="${`${l.id}:${x.product.id}`}">${k ? 'This one' : 'Yes, link it'}</button></div>`)}
              <span class="sub">Not it? Pick another product below — the link is remembered for the next orders with this SKU.</span></div></td></tr>` : ''}
            <tr class="ob-lp"><td colspan="6"><div class="ob-prodrow">${ddSel('l_pid', l.product_id || '', pOpts(l), { cls: `ob-dd ${l.id && !l.product_id ? 'need' : ''}` })}
              ${l.product_id ? html`<a class="small" href="${`/admin/products/${l.product_id}`}" target="_blank" rel="noopener">Open product ↗</a>` : ''}
              ${l.id && (l.upc || l.kg || l.l) ? html`<span class="sub">${packTxt(l)}${l.pack_from ? ` · from ${FROM[l.pack_from]}` : ''}${c?.cbm ? ` → ${c.cbm} m³` : ''}${c?.kg ? ` · ${fmtN(Math.round(c.kg * 2.20462))} lb` : ''}</span>` : ''}</div></td></tr>`; })}
        </tbody></table>
        <p class="sub">Each SKU is matched to the catalog product with the same SKU; packing comes from it (or from our latest PO). Pick a product to link a SKU — the next orders with that SKU link by themselves. × deletes a line.</p>` : itemsView()}
        <div class="ob-save"><button class="btn">Save</button></div></form>
      <aside class="ob-side">
        ${o.load_no && (mates.length > 1 || o.bol_no || o.bol_file) ? html`<div class="card ob-trc"><a href="${`${O}/truck/${encodeURIComponent(OB.truckKey(o))}`}"><b>🚚 ${mates.length > 1 ? `One truck · ${mates.length} POs` : 'Truck'} · Load ${o.load_no}</b></a>
          ${mates.length > 1 ? html`<ul>${mates.map((x) => html`<li>${x.id === o.id ? html`<b>PO ${x.po_no || x.so_no}</b> <span class="sub">this order</span>` : html`<a href="${`${O}/${x.id}`}">PO ${x.po_no || x.so_no}</a>`} <span class="sub">· ${OB.STATUS[x.status] || x.status}</span></li>`)}</ul>` : ''}
          <div class="sub">${[o.bol_no ? `BOL ${o.bol_no}` : '', o.pickup_date ? `pick-up ${PL.short(o.pickup_date)}${o.pickup_time ? ` ${o.pickup_time}` : ''}` : ''].filter(Boolean).join(' · ')}</div>
          ${o.bol_plan ? html`<div class="ob-bolp">BOL says <b>${[o.bol_plan.ctns != null ? `${fmtN(o.bol_plan.ctns)} ctns` : '', o.bol_plan.plt != null ? `${o.bol_plan.plt} plt` : '', o.bol_plan.lb != null ? `${fmtN(o.bol_plan.lb)} lb` : ''].filter(Boolean).join(' · ')}</b>${OB.bolDiff(o).length ? html`<span class="ob-bdif"> — order: ${OB.bolDiff(o).map((d) => `${fmtN(d.order)} ${d.unit}`).join(' · ')}</span>` : html` <span class="bol-same">✓ same as the order</span>`}</div>` : ''}
          <div class="ob-trc-a">${o.bol_file ? html`<a class="btn ghost small" href="${purl(o, o.bol_file)}" data-preview="${purl(o, o.bol_file)}" data-type="${/pdf/i.test(o.bol_file.type || o.bol_file.path) ? 'pdf' : 'image'}" target="_blank" rel="noopener">📄 Office BOL</a>` : ''}${mates.length > 1 && o.status !== 'shipped' ? html`<form method="post" action="${`${O}/${o.id}/offtruck`}" data-confirm="Take this PO off the truck? It will ship on its own; its carrier load # is cleared."><button class="btn ghost small">Take off this truck</button></form>` : ''}</div></div>` : ''}
        <div class="card ob-labs ${o.labels_at ? 'ok' : ''}"><div><b>${o.labels_at ? '✓ Labels printed' : 'Labels not printed yet'}</b><span class="sub">${o.labels_at ? `${o.labels_by || ''} · ${stamp(o.labels_at)}` : 'The warehouse sees this before they start building pallets.'}</span></div>
          <form method="post" action="${`${O}/${o.id}/labels`}"><input type="hidden" name="on" value="${o.labels_at ? '' : '1'}"><button class="${`btn small ${o.labels_at ? 'ghost' : ''}`}">${o.labels_at ? 'Undo' : 'Mark labels printed'}</button></form></div>
        ${o.ready_at ? html`<div class="card ob-rdyc"><div class="ob-labs ok"><div><b>✓ ${o.status === 'ready' ? 'Ready' : 'Was ready'}${o.spot ? ` · ${o.spot}` : ''}</b><span class="sub">${o.ready_by || ''} · ${stamp(o.ready_at)}</span></div></div>${stagedThumbs(o, L.tr('en'))}</div>` : ''}
        ${o.short && o.short.status !== 'found' ? shortCard(o, req) : ''}
        ${o.bol_check ? bolCard(o, req) : ''}
        ${!shipped && canBol(req) && !(o.pallets || []).length ? (mates.filter((x) => x.status !== 'shipped').length > 1
          ? html`<div class="card ob-closec"><b>Truck left without the warehouse steps?</b>${OB.late(o, la()) ? html`<p class="ob-cbw">⚠ The pick-up date has passed and nothing was built or loaded in the portal.</p>` : ''}
            <p class="sub">This PO is on a truck with ${mates.filter((x) => x.status !== 'shipped').length - 1} other open PO${mates.filter((x) => x.status !== 'shipped').length === 2 ? '' : 's'} — close them all at once with one signed BOL.</p>
            <a class="btn" href="${`${O}/truck/${encodeURIComponent(OB.truckKey(o))}#close`}">🚚 Close the truck with the signed BOL →</a></div>`
          : html`<div class="card ob-closec"><b>Left without the warehouse steps?</b>${OB.late(o, la()) ? html`<p class="ob-cbw">⚠ The pick-up date has passed and nothing was built or loaded in the portal.</p>` : ''}
            <p class="sub">Close it with the signed BOL and the actual ship date. The AI checks the BOL against the order; differences become warnings.</p>
            <button type="button" class="btn" data-open-dialog="ob-closebol">✓ Close with signed BOL…</button></div>
            ${closeDlg(`${O}/${o.id}/close-bol`, { load: o.load_no || '', customer: o.customer || '', pos: [o.po_no || o.so_no || '—'] }, o.pickup_date)}`) : ''}
        <div class="card"><div class="ob-wh-h"><h2 class="sec-h">Warehouse</h2>${ST.can(req.staff?.role || ST.current()?.role, 'delete') && o.status !== 'planned' ? html`<form method="post" action="${`${O}/${o.id}/reset`}" data-confirm="Reset this shipment? Everything the warehouse did is cleared: pallets, photos, ready spot, ticks, truck and BOL. The order goes back to Planned; order lines and labels stay. This cannot be undone."><button class="btn ghost small">↺ Reset shipment</button></form>` : ''}</div>
          <div class="sh-cmp"><div class="${s.got && s.got === s.plan.ctns ? 'ok' : s.got ? 'warn' : ''}"><b>${fmtN(s.got)}</b><span>of ${fmtN(s.plan.ctns)} cartons</span></div><div class="${s.pallets && s.plan.plt ? (s.pallets === s.plan.plt ? 'ok' : 'warn') : ''}"><b>${s.pallets}</b><span>${s.plan.plt ? `of ${s.plan.plt} pallets` : 'pallets'}</span></div><div><b>${s.lb ? fmtN(s.lb) : '—'}</b><span>${s.plan.lb ? `of ${fmtN(s.plan.lb)} lb` : 'lb'}</span></div></div>
          ${s.diffs.length && s.pallets ? html`<p class="sh-warn">${s.diffs.join(' · ')}</p>` : ''}
          ${(o.pallets || []).length ? html`<div class="sh-thumbs">${o.pallets.map((p) => p.photo ? html`<a class="sh-th" href="${purl(o, p.photo)}" data-preview="${purl(o, p.photo)}" data-type="image" data-gallery="pals"${palCap(o, p, L.tr('en'))}><img src="${`${purl(o, p.photo)}&w=thumb`}" alt="" loading="lazy"><span>#${p.n} · ${p.ctns}</span></a>` : '')}</div>` : html`<p class="sub">No pallets yet.</p>`}
          ${(ld.truck || []).length || (ld.papers || []).length ? html`<h3 class="ob-h3">Truck and signed BOL</h3><div class="sh-thumbs">${[...(ld.truck || []).map((f) => [f, 'Truck']), ...(ld.papers || []).map((f) => [f, 'BOL'])].map(([f, k]) => html`<a class="sh-th" href="${purl(o, f)}" data-preview="${purl(o, f)}" data-type="image" data-gallery="load" data-cap="${k}" data-cap-sub="${stamp(f.at)}"><img src="${`${purl(o, f)}&w=thumb`}" alt="" loading="lazy"><span>${k}</span></a>`)}</div>` : ''}
          ${shipped ? html`<p class="sub">Shipped ${stamp(o.shipped_at)} by ${o.shipped_by || ''}${ld.trailer ? ` · trailer ${ld.trailer}` : ''}${ld.seal ? ` · seal ${ld.seal}` : ''}${o.started_at ? ` · ${took(o.started_at, o.shipped_at)} from the first pallet` : ''}</p>${ld.note ? html`<p class="sh-note">${ld.note}</p>` : ''}` : ''}
          ${shipped && ST.can(req.staff?.role || ST.current()?.role, 'delete') ? html`<form method="post" action="${`${O}/${o.id}/reopen`}" data-confirm="Undo “shipped”? The warehouse can load and ship it again."><button class="link small">Undo shipped</button></form>` : ''}</div>
        <div class="card"><h2 class="sec-h">History</h2><ul class="ob-log">${[...(o.log || [])].reverse().slice(0, 20).map((x) => html`<li><span class="sub">${stamp(x.at)}</span> ${x.text}${x.by ? html` <span class="sub">· ${x.by}</span>` : ''}</li>`)}</ul></div>
        ${ST.can(req.staff?.role || ST.current()?.role, 'delete') ? html`<form method="post" action="${`${O}/${o.id}/delete`}" data-confirm="Delete this order and its photos? This cannot be undone."><button class="btn danger ghost small">Delete order</button></form>` : ''}
      </aside></div>` });
  }));
  router.post(`${O}/:id`, G(async (req, res) => {
    const o = await load(req.params.id); const { fields: f } = await parseForm(req);
    const arr = (k) => [].concat(f[k] ?? []);
    const ids = arr('l_id'); const pids = arr('l_pid'); const old = Object.fromEntries((o.lines || []).map((l) => [l.id, l]));
    // pieces per carton: blank = from the product; a product picked by hand counts as a link (remembered for next orders)
    // "Yes, link it" on a suggestion: that line gets that product
    const [cl, cp] = String(f.confirm_link || '').split(':');
    const lines = arr('l_sku').map((sku, i) => { const pid = (cl && ids[i] === cl && cp) || pids[i] || ''; const was = old[ids[i]] || {}; const changed = pid !== (was.product_id || '');
      return { id: ids[i] || '', sku, name: arr('l_name')[i], qty: arr('l_qty')[i], upc: changed && String(arr('l_upc')[i]) === String(was.upc || '') ? '' : arr('l_upc')[i], product_id: changed ? pid || null : was.pack_from === 'link' ? was.product_id : null }; });
    // × on a line: drop it (the rest of the form is saved too)
    const del = String(f.del_line || ''); const keep = del ? lines.filter((l) => l.id !== del) : lines;
    if (del && o.status === 'shipped') { flash(res, 'warn', 'This order is shipped — Undo shipped first to change its items'); return res.redirect(`${O}/${o.id}`); }
    try { await OB.save(db, o, f, keep, by(req)); flash(res, 'ok', del ? 'Line deleted' : cl && cp ? 'Linked — packing, volume and weight are filled in' : 'Saved'); } catch (e) { flash(res, 'warn', e.message); }
    res.redirect(del ? `${O}/${o.id}?edit=items#items` : `${O}/${o.id}`);
  }));
  router.post(`${O}/:id/labels`, G(async (req, res) => {
    const o = await load(req.params.id); const { fields: f } = await parseForm(req);
    await OB.setLabels(db, o, f.on === '1', by(req)); flash(res, 'ok', f.on === '1' ? 'Labels marked printed' : 'Labels: not printed'); res.redirect(`${O}/${o.id}`);
  }));
  // a truck that left without the warehouse steps in the portal: the signed BOL + the actual ship date close it (every open PO of its truck)
  // a truck that left without the warehouse steps in the portal: the signed BOL + the actual ship date close it (every open PO of its truck)
  // step 1 — the BOL is kept and read by the AI, then a popup shows the check; step 2 — confirm closes the orders
  const closePath = (sid) => `outbound/close-${sid}.json`;
  const loadClose = async (sid) => { if (!/^[a-z0-9]{6,24}$/.test(String(sid))) throw new HttpError(404, 'Not found'); const b = await db.docs.download(closePath(sid)).catch(() => null); if (!b) throw new HttpError(404, 'The BOL check expired — add the BOL again'); return JSON.parse(Buffer.from(b).toString('utf8')); };
  const startClose = async (req, res, orders, back) => {
    const { fields: f, files } = await parseForm(req, { limitBytes: 40 * 1024 * 1024 });
    if (!orders.length) { flash(res, 'warn', 'Every PO on this truck is shipped already'); return res.redirect(back); }
    try {
      const r = await OB.readClose(db, orders, { files: flat(files?.bol) });
      const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      await db.docs.upload(closePath(sid), Buffer.from(JSON.stringify({ ...r, ids: orders.map((o) => o.id), date: /^\d{4}-\d{2}-\d{2}$/.test(f.date || '') ? f.date : '', note: String(f.note || '').slice(0, 500), back, by: by(req), at: new Date().toISOString() })), 'application/json');
      return res.redirect(`${back}?close=${sid}`);
    } catch (e) { flash(res, 'warn', e.message); return res.redirect(back); }
  };
  router.post(`${O}/:id/close-bol`, G(async (req, res) => {
    if (!canBol(req)) throw new HttpError(403, 'Only an Admin or the Warehouse manager can close an order with the BOL');
    const o = await load(req.params.id); const orders = OB.truckKey(o) ? OB.truckOf(await OB.all(db), o).filter((x) => x.status !== 'shipped') : [o];
    return startClose(req, res, orders.length ? orders : [o].filter((x) => x.status !== 'shipped'), `${O}/${o.id}`);
  }));
  router.post(`${O}/truck/:key/close-bol`, G(async (req, res) => {
    if (!canBol(req)) throw new HttpError(403, 'Only an Admin or the Warehouse manager can close a truck with the BOL');
    const k = String(req.params.key || '').toUpperCase().replace(/\s+/g, '');
    return startClose(req, res, (await OB.all(db)).filter((o) => k && OB.truckKey(o) === k && o.status !== 'shipped'), `${O}/truck/${encodeURIComponent(k)}`);
  }));
  router.post(`${O}/close-bol/:sid`, G(async (req, res) => {
    if (!canBol(req)) throw new HttpError(403, 'Only an Admin or the Warehouse manager can close with the BOL');
    const pc = await loadClose(req.params.sid); const { fields: f } = await parseForm(req);
    const all = await OB.all(db); const orders = all.filter((o) => pc.ids.includes(o.id) && o.status !== 'shipped');
    if (pc.done || !orders.length) { flash(res, 'ok', 'Already closed'); return res.redirect(pc.back); }
    try { const done = await OB.closeWithBol(db, orders, { prepared: pc, date: f.date, note: f.note, by: by(req), config });
      await db.docs.upload(closePath(req.params.sid), Buffer.from(JSON.stringify({ ...pc, done: true })), 'application/json').catch(() => null);
      const w = done.filter((x) => x.bol_check.real);
      flash(res, w.length ? 'warn' : 'ok', `Shipped ${PL.short(f.date)} — ${done.map((x) => `PO ${x.po_no || x.so_no || ''}`).join(', ')} closed with the signed BOL${w.length ? ` · BOL warnings on ${w.map((x) => `PO ${x.po_no || x.so_no}`).join(', ')}` : ' · BOL matches every PO'}`);
      return res.redirect(pc.back); }
    catch (e) { flash(res, 'warn', /bol_check|bol_file/.test(e.message) ? 'Run supabase/outbound-bol-check.sql in Supabase first — nothing was closed' : e.message); return res.redirect(`${pc.back}?close=${req.params.sid}`); }
  }));
  // the check popup (step 2)
  const closeCheckDlg = async (req, sid) => {
    if (!canBol(req) || !/^[a-z0-9]{6,24}$/.test(String(sid || ''))) return '';
    const pc = await loadClose(sid).catch(() => null); if (!pc || pc.done) return '';
    const orders = (await OB.all(db)).filter((o) => pc.ids.includes(o.id)); const pv = OB.previewClose(orders, { scan: pc.scan, readErr: pc.readErr, date: pc.date || la() });
    if (!pv.length) return '';
    const f0 = pc.papers[0]; const url = f0 ? `${B}/photo/${pc.owner}?path=${encodeURIComponent(f0.path)}` : ''; const isPdf = f0 && /pdf/i.test(f0.type || f0.path);
    const sc = pc.scan; const v = (x) => (x == null || x === '' ? '—' : typeof x === 'number' ? fmtN(x) : x); const nW = pv.reduce((a, x) => a + x.real, 0);
    const cell = (r) => (r.ok === false ? html`<b class="bad">${r.d != null ? `${r.d > 0 ? '+' : ''}${fmtN(r.d)}` : '✕'}</b>` : r.ok ? html`<span class="ok">✓</span>` : r.filled ? html`<span class="ob-fill">will be saved</span>` : '');
    const back = pc.back;
    return html`<dialog class="rp-modal ob-scandlg" data-autoopen aria-label="Check the signed BOL"><div class="ob-scanhd"><b>📄 Check the signed BOL — nothing is shipped until you confirm</b><a class="ob-scanx" href="${back}" aria-label="Close">×</a></div>
      <form method="post" action="${`${O}/close-bol/${sid}`}" class="ob-ccf" data-busy>
      <div class="bol-grid"><div class="bol-img">${url ? (isPdf ? html`<iframe src="${url}" title="Signed BOL"></iframe>` : html`<img src="${url}" alt="Signed BOL">`) : ''}
        <div class="ob-ccfiles">${pc.papers.map((f) => html`<a href="${`${B}/photo/${pc.owner}?path=${encodeURIComponent(f.path)}`}" target="_blank" rel="noopener">📎 ${f.name}</a>`)}</div><span class="sub">Saved as the BOL attachment of every PO</span></div>
      <div class="bol-main">
        ${sc ? html`<div class="ob-ccid"><div><span>BOL #</span><b>${v(sc.bol_no)}</b></div><div><span>Load #</span><b>${v(sc.load_no)}</b></div><div><span>Carrier</span><b>${v(sc.carrier)}</b></div><div><span>Trailer / seal</span><b>${v([sc.trailer, sc.seal].filter(Boolean).join(' / '))}</b></div><div><span>BOL date</span><b>${sc.date ? PL.short(sc.date) : '—'}</b></div><div><span>Signed</span><b class="${sc.signed === false ? 'bad' : ''}">${sc.signed == null ? '—' : sc.signed ? '✓ yes' : '✕ no'}</b></div></div>`
          : html`<p class="ob-cbw">⚠ The AI couldn't read this BOL (${pc.readErr || 'no AI'}). You can still close — check the numbers by hand.</p>`}
        <div class="${`ob-ccsum ${nW ? 'warn' : 'ok'}`}">${nW ? `⚠ ${nW} difference${nW === 1 ? '' : 's'} — the POs are still marked shipped, the differences are kept as warnings` : '✓ The BOL matches every PO'}</div>
        ${pv.map((x) => html`<div class="${`ob-ccpo ${x.real ? 'warn' : 'ok'}`}"><div class="ob-ccpoh"><b>PO ${x.o.po_no || x.o.so_no || '—'}</b><span class="sub">${x.o.customer || ''}</span><span class="${`ob-st ${x.real ? 'bolw' : 'bolok'}`}">${x.real ? `⚠ ${x.real}` : 'BOL ✓'}</span></div>
          <table class="ob-bct"><thead><tr><th></th><th class="n">Order</th><th class="n">Signed BOL</th><th></th></tr></thead><tbody>${x.rows.filter((r) => r.k !== 'date').map((r) => html`<tr><td>${r.label}</td><td class="n">${v(r.plan)}</td><td class="n">${v(r.got)}</td><td>${cell(r)}</td></tr>`)}</tbody></table>
          ${x.real ? html`<ul class="ob-bcw">${x.warn.slice(0, -1).filter((w) => !/^BOL date/.test(w)).map((w) => html`<li>${w}</li>`)}</ul>` : ''}</div>`)}
        <div class="ob-ccin"><label class="fld">Actual ship date <span class="sub">required</span><input type="date" name="date" required value="${pc.date || sc?.date || la()}" max="${la()}"></label>
          <label class="fld">What happened <span class="sub">optional</span><textarea name="note" rows="2" maxlength="500">${pc.note || ''}</textarea></label></div>
        <div class="ob-tbtns"><a class="btn ghost" href="${back}">Cancel</a><button class="btn">✓ Confirm — mark ${pv.length} PO${pv.length === 1 ? '' : 's'} shipped</button></div>
      </div></div></form></dialog>`;
  };
  router.post(`${O}/:id/bol-checked`, G(async (req, res) => {
    if (!canBol(req)) throw new HttpError(403, 'Not allowed');
    const o = await load(req.params.id); try { await OB.bolChecked(db, o, by(req)); flash(res, 'ok', 'BOL check marked checked'); } catch (e) { flash(res, 'warn', e.message); }
    res.redirect(`${O}/${o.id}`);
  }));
  router.post(`${O}/:id/reopen`, G(async (req, res) => {
    if (!ST.can(req.staff?.role || ST.current()?.role, 'delete')) throw new HttpError(403, 'Only an Admin can undo shipped');
    const o = await load(req.params.id); await OB.reopen(db, o, by(req)); flash(res, 'ok', 'Reopened — not shipped'); res.redirect(`${O}/${o.id}`);
  }));
  router.post(`${O}/:id/reset`, G(async (req, res) => {
    if (!ST.can(req.staff?.role || ST.current()?.role, 'delete')) throw new HttpError(403, 'Only an Admin can reset a shipment');
    const o = await load(req.params.id); await OB.resetShipment(db, o, by(req)); flash(res, 'ok', 'Shipment reset — back to Planned'); res.redirect(`${O}/${o.id}`);
  }));
  router.post(`${O}/:id/delete`, G(async (req, res) => {
    if (!ST.can(req.staff?.role || ST.current()?.role, 'delete')) throw new HttpError(403, 'Only an Admin can delete');
    const o = await load(req.params.id);
    const keep = await OB.sharedPaths(db, o); const paths = [...OB.photoPaths(o), o.bol_file?.path].filter((x) => x && !keep.has(x));
    await db.remove(OB.T_, { id: o.id }); await Promise.resolve(db.docs.remove(paths)).catch(() => null);
    flash(res, 'ok', `Deleted ${o.customer || ''} ${o.po_no || ''}`.trim()); res.redirect(O);
  }));
};
