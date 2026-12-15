'use strict';
// Warehouse receiving — phone / tablet screens for the warehouse team (role "warehouse"), and the admin review.
//   GET  /admin/wh                               deliveries: today, coming up, being unloaded
//   GET  /admin/wh/:cid                          one container: Arrival photos → Unload (items) → Check & submit
//   GET  /admin/wh/history?q=&f=diff|wait        past receivings — search by container, PO or SKU
//   GET  /admin/wh/history/:rid                  one past receiving, read-only (counts, pallets, notes, photos, papers)
//   GET  /admin/wh/history/:rid/doc/:i           a paper of that container (POD, receiving report, DO)
//   GET  /admin/wh/:cid/inside                   what's inside — items, cartons, pieces, papers — without starting to receive
//   GET  /admin/wh/:cid/doc/:i                   a delivery paper of this container (DO, POD, receipt)
//   POST /admin/wh/:cid/start                    arrival photos (container, driver's papers), seal no.
//   GET  /admin/wh/:cid/item/:line               one packing-list line: pallets + "+ Pallet"
//   POST /admin/wh/:cid/item/:line/pallet        add a pallet (cartons, optional photo) or loose cartons
//   POST /admin/wh/:cid/item/:line/pallet/:i/remove
//   GET  /admin/wh/:cid/check                    counted vs packing list
//   POST /admin/wh/:cid/submit                   send the count (notes + photos on the lines that are different)
//   GET  /admin/wh/photo/:rid?path=              a photo of this receipt
//   GET  /admin/warehouse/receipts/:rid          admin: review → mark delivered / send back for a recount
//   POST /admin/warehouse/receipts/:rid/delivered | /reopen
const { html, raw } = require('../lib/html');
const { parseForm, flash, takeFlash, HttpError } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const PL = require('../planning');
const WH = require('../warehouse');
const RV = require('../receiving');
const ST = require('../staff');
const L = require('../whlang');
const IV = require('../investigate');

const B = '/admin/wh';
const sh = (d) => (d ? PL.short(String(d).slice(0, 10)) : '—');
const wk = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }) : '');
const fmtN = (n) => Number(n || 0).toLocaleString('en-US');
const by = (req) => req.staff?.name || 'Warehouse';
const flat = (v) => [].concat(v || []).flat().filter((f) => f && f.buffer && f.buffer.length);

// warehouse staff on a phone don't need the PO (hidden by CSS: .wr-wh .po-m on small screens) — unless the same item comes on two POs
const poHide = (lines, l) => ((lines || []).filter((y) => (y.sku || y.name) === (l.sku || l.name)).length > 1 ? '' : 'po-m');
module.exports = function receivingRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const EN = L.tr('en');
  const Tq = (req) => L.tr(L.langOf(req));
  // EN | ES on every warehouse screen (and the user's default in My profile)
  const langSw = (req, T) => { const here = String(req.url || B).replace(/[?&]_lang=\w+/, '');
    return html`<div class="wr-lang" role="group" aria-label="Language / Idioma">${L.LANGS.map((l) => html`<a href="${`${B}/lang?l=${l}&back=${encodeURIComponent(here)}`}" class="${T.lang === l ? 'on' : ''}" lang="${l}" ${T.lang === l ? raw('aria-current="true"') : ''}>${l.toUpperCase()}</a>`)}</div>`; };
  const wpage = (req, res, { title, body, back = '', wide = false }) => { const T = Tq(req);
    res.html(page({ title: T(title), req, nav: adminNav('wh'), flash: takeFlash(req, res), wide, uiLang: T.lang,
      body: html`<div class="wr ${wide ? 'wr-wide' : ''} ${L.allowed(req) ? 'wr-wh' : ''}">${back || L.allowed(req) ? html`<div class="wr-top">${back ? html`<a class="wr-back" href="${back}"><span aria-hidden="true">‹</span> ${T('Back')}</a>` : html`<span></span>`}${L.allowed(req) ? langSw(req, T) : ''}</div>` : ''}${body}</div>` })); };
  const tm = (v) => (v ? new Date(v).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }) : '');
  const stamp = (v) => (v ? new Date(v).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/, (\d{4}),/, ', $1 ·') : '');
  const palCap = (p, T = EN, l = null) => raw(` data-cap="${html`${p.loose ? T('Loose') : `${T.lang === 'es' ? 'Tarima' : 'Pallet'} #${p.n}`} · ${T.n(p.ctns, 'carton')}`}" data-cap-sub="${html`${stamp(p.at)}`}"${l ? html` data-cap-mid="${l.sku || l.name}"` : ''}`);
  const expSeal = (c) => String(c.fwd?.seal_no || c.seal_no || '').trim();

  router.get(`${B}/lang`, G(async (req, res) => {
    const l = L.LANGS.includes(req.query.l) ? req.query.l : 'en';
    res.setHeader('Set-Cookie', `wh_lang=${l}; Path=/; Max-Age=31536000; SameSite=Lax${config.publicUrl?.startsWith('https') ? '; Secure' : ''}`);
    const back = String(req.query.back || ''); res.redirect(/^\/admin\/(wh|profile)(\/[\w\-/]*)?(\?[\w=&%-]*)?$/.test(back) ? back : B);
  }));

  async function rowOf(cid) {
    const rows = await WH.board(db); const x = rows.find((y) => y.r.c.id === cid);
    if (!x) throw new HttpError(404, 'Container not found');
    return x;
  }
  const docChips = (x, T = EN) => html`<span class="wr-docs">${WH.DOCS.map(([k, s]) => html`<span class="wr-doc ${x.docs[k].length ? 'ok' : ''}" title="${`${T(k)}: ${WH.DOC_INFO[k]}`}">${x.docs[k].length ? '✓ ' : ''}${T(s)}</span>`)}</span>`;
  const snap = (name, label, sub, multiple = true, req = false, T = EN) => html`<label class="wr-snap" data-snap ${req ? raw('data-snap-req') : ''}><input type="file" name="${name}" accept="image/*" capture="environment" ${multiple ? raw('multiple') : ''} ${name === 'papers' ? raw('data-doc') : ''}><span class="wr-cam" aria-hidden="true">📷</span><b>${T(label)}</b><span class="sub">${T(sub)}</span><span class="wr-thumbs" data-snap-thumbs></span>${multiple ? html`<span class="wr-more" data-snap-more hidden>${T('+ Tap to add more')}</span>` : ''}</label>`;
  const photo = (rid, f, cls = '', gal = 'rc', cap = '') => (f ? html`<a class="wr-ph ${cls}" href="${`${B}/photo/${rid}?path=${encodeURIComponent(f.path)}`}" data-preview="${`${B}/photo/${rid}?path=${encodeURIComponent(f.path)}`}" data-type="image" data-gallery="${gal}"${cap} aria-label="${`View ${f.name || 'photo'}`}"><img src="${`${B}/photo/${rid}?path=${encodeURIComponent(f.path)}`}" alt="${f.name}" loading="lazy"></a>` : '');

  // Arrival photos stay editable after unloading starts: "+" tile per kind (tap = camera, or drop / paste), × for an Admin
  const ARRK = [['container', 'Container', 'number, seal, doors'], ['papers', "Driver's papers", 'filed as POD']];
  function arrPhotos(rc, req, { size = '', back = '' } = {}) {
    const T = Tq(req); const open = rc.status !== 'reviewed'; const admin = ST.can(req.staff?.role || ST.current()?.role, 'delete');
    return html`<div class="ap">${ARRK.map(([k, label, sub]) => { const list = rc.arrival?.[k] || [];
      return html`<div class="ap-k"><div class="ap-h">${T(label)} <span class="sub">${T(sub)}</span>${list.length ? html`<span class="ap-n">${list.length}</span>` : ''}</div><div class="ap-row">
        ${list.map((f) => html`<span class="ap-ph ${size}">${photo(rc.id, f, size, `arr-${k}`)}${admin && open && list.length > 1 ? html`<form method="post" action="${`${B}/${rc.container_id}/arrival/remove`}" data-confirm="${T('Delete this photo? This cannot be undone.')}"><input type="hidden" name="path" value="${f.path}"><input type="hidden" name="back" value="${back}"><button class="ap-x" aria-label="${T('Delete photo')}" title="${T('Delete photo')}">×</button></form>` : ''}${f.late ? html`<i class="ap-late" title="${`${T('Added later')}${f.by ? ` ${T('by {s}', { s: f.by })}` : ''}`}">+</i>` : ''}</span>`)}
        ${open ? html`<form method="post" action="${`${B}/${rc.container_id}/arrival`}" enctype="multipart/form-data" data-shrink class="ap-addf"><input type="hidden" name="kind" value="${k}"><input type="hidden" name="back" value="${back}">
          <label class="ap-add ${size}" data-ap-drop tabindex="0" title="${`${T(label)} — ${T('Add photos — tap for the camera, or drop / paste')}`}"><input type="file" name="photos" accept="image/*" capture="environment" multiple><span aria-hidden="true">+</span><em>${T('Add')}</em></label></form>` : ''}
      </div></div>`; })}</div>`;
  }

  // ── list ───────────────────────────────────────────────────────────────────
  router.get(B, G(async (req, res) => {
    const T = Tq(req);
    const today = WH.laNow().day; const rows = await WH.board(db, today); const rcs = await RV.all(db);
    const rcOf = (x) => rcs.find((r) => r.container_id === x.r.c.id) || null;
    const open = rows.filter((x) => !x.r.delivered);
    const busy = open.filter((x) => rcOf(x)?.status === 'unloading');
    const sched = open.filter((x) => !busy.includes(x) && x.d.date && rcOf(x)?.status !== 'submitted').sort((a, b) => `${a.d.date}${a.d.time || ''}`.localeCompare(`${b.d.date}${b.d.time || ''}`));
    // waiting for the office only — once it's marked delivered (reviewed) it leaves the warehouse list
    const sent = rows.filter((x) => !x.r.delivered && rcOf(x)?.status === 'submitted').slice(0, 8);
    // on the way, no delivery day yet — to look ahead (What's inside only)
    const later = open.filter((x) => !x.d.date && !rcOf(x)).sort((a, b) => String(a.r.eta || '').localeCompare(String(b.r.eta || '')));
    const card = (x) => { const rc = rcOf(x); const s = rc ? RV.summary(rc) : null; const isToday = x.d.date === today;
      if (!rc) return prevCard(x, T, today);
      return html`<a class="wr-card ${isToday ? 'today' : ''} ${rc?.status || ''}" href="${`${B}/${x.r.c.id}`}">
        <div class="wr-when"><b>${isToday ? T('Today') : x.d.date === PL.addDays(today, 1) ? T('Tomorrow') : T.wk(x.d.date)}</b>${!isToday && x.d.date !== PL.addDays(today, 1) ? html`<span>${T.day(x.d.date)}</span>` : ''}${x.d.time ? html`<span>${x.d.time}</span>` : ''}</div>
        <div class="wr-main"><div class="wr-ttl"><b>${x.r.c.container_no || x.r.c.name || x.r.title}</b><span class="sub">${[x.r.c.box, x.r.c.container_no ? x.r.c.name : ''].filter(Boolean).join(' · ')}</span></div>
          <div class="wr-meta"><span><b>${fmtN(x.r.cartons)}</b> ${T('ctns')}</span><span>${T.n(x.r.lines.length, 'item')}</span>${docChips(x, T)}</div>
          ${s ? html`<div class="wr-prog"><span style="${`width:${Math.min(100, s.expected ? Math.round((s.got / s.expected) * 100) : 0)}%`}"></span></div><div class="wr-pt">${rc.status === 'unloading' ? T('Unloading · {got} of {exp} cartons · {pal}', { got: fmtN(s.got), exp: fmtN(s.expected), pal: T.n(s.pallets, 'pallet') }) : rc.status === 'submitted' ? T('Submitted — waiting for review') : T('Done')}</div>${rc.status !== 'unloading' ? (() => { const sl = s.lines.filter((l) => l.expected > l.got); const m = sl.reduce((a, l) => a + l.expected - l.got, 0);
            return m ? html`<span class="wr-misslbl">⚠ ${m === 1 ? T('1 carton missing') : T('{n} cartons missing', { n: fmtN(m) })} · ${T.n(sl.length, 'item')}</span>` : ''; })() : ''}` : ''}</div>
        <span class="wr-go">${rc?.status === 'unloading' ? T('Continue') : rc ? T('View') : T('Receive')}</span></a>`; };
    const wkEnd = PL.addDays(today, 6); const inWk = sched.filter((x) => x.d.date <= wkEnd);
    const kpi = (n, l, sub, cls = '') => html`<div class="wr-k ${cls}"><b>${n}</b><span>${l}</span>${sub ? html`<em>${sub}</em>` : ''}</div>`;
    const tdy = sched.filter((x) => x.d.date === today); const tmr = sched.filter((x) => x.d.date === PL.addDays(today, 1));
    const look = IV.openTeam(rcs); const lookImg = await db.storage.signedUrls(look.map((y) => y.r.img).filter(Boolean)).catch(() => ({}));
    wpage(req, res, { title: 'Receiving', wide: true, body: html`
      <div class="wr-head"><h1>${T('Receiving')}</h1><span class="sub">${T.wk(today)} ${T.day(today)}</span></div>
      ${tabs(T, 'now')}
      ${look.length ? html`<h2 class="wr-sec">🔍 ${T('Look for missing cartons')}</h2><div class="iv-looks">${look.map(({ rc, l, r, i }) => { const got = RV.counted(l); const exp = Number(l.expected) || 0;
        return html`<form method="post" action="${`${B}/inv/${rc.id}/${l.id}/${i}`}" class="iv-look" data-busy>
        <div class="iv-lh">${r.img && lookImg[r.img] ? html`<img src="${lookImg[r.img]}" alt="">` : html`<span class="iv-noimg" aria-hidden="true">📦</span>`}<div><b>${r.sku}</b><span class="iv-miss">${r.missing === 1 ? T('1 carton missing') : T('{n} cartons missing', { n: fmtN(r.missing) })}</span></div></div>
        <div class="iv-facts"><div class="iv-fc"><span>${T('Container')}</span><b>${r.cont || '—'}</b></div><div><span>${T('Delivered')}</span><b>${r.delivered ? T.day(r.delivered) : '—'}</b></div><div><span>${T('Counted')}</span><b>${T('{a} of {b}', { a: fmtN(got), b: fmtN(exp) })}</b></div></div>
        ${r.custom ? html`<div class="iv-onote"><span>${T('Note from the office')}</span>${r.text}</div>` : ''}
        <input name="note" maxlength="300" autocomplete="off" placeholder="${T('Where were they? (optional)')}">
        <div class="iv-ans"><button class="btn" name="ans" value="found">✓ ${T('Found them')}</button><button class="btn ghost" name="ans" value="notfound">${T('Not found')}</button></div></form>`; })}</div>` : ''}
      <div class="wr-kpis">${kpi(busy.length, T('Unloading now'), busy.length ? T('{n} ctns counted', { n: fmtN(busy.reduce((a, x) => a + RV.summary(rcOf(x)).got, 0)) }) : '', busy.length ? 'amb' : '')}${kpi(tdy.length, T('Today'), tdy.map((x) => x.d.time).filter(Boolean).join(' · ') || (tdy.length ? '' : T('no delivery')), tdy.length ? 'red' : '')}${kpi(tmr.length, T('Tomorrow'), tmr.map((x) => x.d.time).filter(Boolean).join(' · '))}${kpi(inWk.length, T('Next 7 days'), T('{n} cartons', { n: fmtN(inWk.reduce((a, x) => a + x.r.cartons, 0)) }))}</div>
      ${busy.length ? html`<h2 class="wr-sec">${T('Unloading now')}</h2><div class="wr-cards">${busy.map(card)}</div>` : ''}
      <h2 class="wr-sec">${T('Deliveries')}</h2>
      ${sched.length ? html`<div class="wr-cards">${sched.map(card)}</div>` : html`<p class="wr-empty">${T('No deliveries booked yet.')}</p>`}
      ${later.length ? html`<h2 class="wr-sec">${T('Coming — delivery not booked yet')}</h2><div class="wr-cards">${later.map((x) => prevCard(x, T, today, true))}</div>` : ''}
      ${sent.length ? html`<h2 class="wr-sec">${T('Sent for review')}</h2><div class="wr-cards">${sent.map(card)}</div>` : ''}` });
  }));

  // a container not started yet: the card opens "What's inside"; Receive starts it
  function prevCard(x, T, today, later = false) {
    const isToday = x.d.date === today; const eta = String(x.r.eta || x.r.c.fwd?.eta || '').slice(0, 10);
    const when = later ? html`<b>${eta ? (eta <= today ? T('Arrived') : 'ETA') : '—'}</b>${eta ? html`<span>${T.day(eta)}</span>` : ''}`
      : html`<b>${isToday ? T('Today') : x.d.date === PL.addDays(today, 1) ? T('Tomorrow') : T.wk(x.d.date)}</b>${!isToday && x.d.date !== PL.addDays(today, 1) ? html`<span>${T.day(x.d.date)}</span>` : ''}${x.d.time ? html`<span>${x.d.time}</span>` : ''}`;
    return html`<div class="${`wr-card wr-pv ${isToday ? 'today' : ''} ${later ? 'later' : ''}`}">
      <div class="wr-when">${when}</div>
      <div class="wr-main"><div class="wr-ttl"><b>${x.r.c.container_no || x.r.c.name || x.r.title}</b><span class="sub">${[x.r.c.box, x.r.c.container_no ? x.r.c.name : ''].filter(Boolean).join(' · ')}</span></div>
        <div class="wr-meta"><span><b>${fmtN(x.r.cartons)}</b> ${T('ctns')}</span><span>${T.n(itemsOf(x).length, 'item')}</span>${later ? '' : docChips(x, T)}</div></div>
      <div class="wr-acts"><a class="wr-in" href="${`${B}/${x.r.c.id}/inside`}">👁 ${T("What's inside")}</a>${later ? '' : html`<a class="wr-go" href="${`${B}/${x.r.c.id}`}">${T('Receive')}</a>`}</div></div>`;
  }

  // ── What's inside: read-only, starts nothing ──
  // same item on several POs → one row; PO shown only then. No suppliers, no prices.
  const itemsOf = (x) => { const m = new Map();
    for (const l of x.r.lines) { const k = String(l.sku || l.product || l.id); const g = m.get(k) || { sku: l.sku || '', name: l.product || '', ctns: 0, pcs: 0, cbm: 0, pos: [] };
      g.ctns += Number(l.cartons) || 0; g.pcs += Number(l.qty) || 0; g.cbm += Number(l.cbm) || 0; if (l.po && !g.pos.includes(l.po)) g.pos.push(l.po); m.set(k, g); }
    return [...m.values()].map((g) => ({ ...g, per: g.ctns && g.pcs ? Math.round(g.pcs / g.ctns) : null })).sort((a, b) => b.ctns - a.ctns || a.sku.localeCompare(b.sku)); };
  router.get(`${B}/:cid/inside`, G(async (req, res) => {
    const T = Tq(req); const x = await rowOf(req.params.cid); const rc = await RV.forContainer(db, x.r.c.id);
    const today = WH.laNow().day; const its = itemsOf(x); const pcs = its.reduce((a, g) => a + g.pcs, 0);
    const cbm = Number(x.r.cbm) || its.reduce((a, g) => a + g.cbm, 0); const pos = new Set(x.r.lines.map((l) => l.po).filter(Boolean));
    const eta = String(x.r.eta || x.r.c.fwd?.eta || '').slice(0, 10);
    const pal = require('../pallets').forLines(x.r.lines, await db.list('products').catch(() => []), x.r.c.box);
    const when = x.d.date ? `${x.d.date === today ? T('Today') : x.d.date === PL.addDays(today, 1) ? T('Tomorrow') : ''} ${T.wk(x.d.date)} ${T.day(x.d.date)}${x.d.time ? ` · ${x.d.time}` : ''}`.trim()
      : `${T('Delivery not booked yet')}${eta ? ` · ETA ${T.day(eta)}` : ''}`;
    const papers = [...WH.DOCS.map(([k]) => k), 'other'].flatMap((k) => (x.docs[k] || []).map((f, i) => ({ k, i, f })));
    const kp = (n, l) => html`<div><b>${n}</b><span>${l}</span></div>`;
    const go = rc ? html`<a class="btn wr-big" href="${`${B}/${x.r.c.id}`}">${rc.status === 'unloading' ? T('Continue') : T('View')} →</a>` : html`<a class="btn wr-big" href="${`${B}/${x.r.c.id}`}">${T('Start receiving')} →</a>`;
    wpage(req, res, { title: "What's inside", back: B, wide: true, body: html`
      <div class="wr-ins">
        <div class="wr-ins-h"><div><h1>${x.r.c.container_no || x.r.c.name || x.r.title}</h1><div class="sub">${[x.r.c.box, x.r.c.container_no ? x.r.c.name : ''].filter(Boolean).join(' · ')}</div>
          <span class="${`wr-ins-when ${x.d.date ? '' : 'nb'}`}">🚚 ${when}</span></div><div class="wr-ins-go">${go}</div></div>
        <div class="wr-ins-k">${kp(fmtN(x.r.cartons || its.reduce((a, g) => a + g.ctns, 0)), T('cartons'))}${kp(its.length, T.n(its.length, 'item').replace(/^[\d,]+ /, ''))}${cbm ? kp(cbm.toFixed(1), 'm³') : ''}${pcs ? kp(fmtN(pcs), T('pieces')) : ''}${pal.pallets ? kp(`≈ ${pal.pallets}`, T('pallets')) : ''}</div>
        ${pal.pallets && (pal.def || pal.missing) ? html`<p class="sub wr-pfx">${pal.def ? T('≈ {n} pallets: usual for a {b} — no carton data yet', { n: pal.pallets, b: x.r.c.box || T('container') }) : T('≈ {n} pallets: {k} items from carton data, {m} estimated', { n: pal.pallets, k: pal.known, m: pal.missing })}</p>` : ''}
        <h2 class="wr-sec">${T('Items — biggest first')}</h2>
        <div class="wr-ins-l">${its.map((g) => html`<div class="wr-ins-r"><div class="wr-ins-t"><b>${g.sku || g.name}</b>${g.sku ? html`<span>${g.name}</span>` : ''}${g.pos.length > 1 ? html`<span class="sub">PO ${g.pos.join(' · ')}</span>` : ''}${g.per ? html`<span class="sub">${T('{n} pcs/ctn', { n: fmtN(g.per) })}</span>` : ''}</div>
          <div class="wr-ins-n"><b>${fmtN(g.ctns)}</b><span>${T('ctns')}</span>${g.pcs ? html`<em>${T('{n} pcs', { n: fmtN(g.pcs) })}</em>` : ''}</div></div>`)}
          <div class="wr-ins-r tot"><div class="wr-ins-t"><b>${T('Total')}</b></div><div class="wr-ins-n"><b>${fmtN(its.reduce((a, g) => a + g.ctns, 0))}</b><span>${T('ctns')}</span>${pcs ? html`<em>${T('{n} pcs', { n: fmtN(pcs) })}</em>` : ''}</div></div></div>
        ${papers.length ? html`<h2 class="wr-sec">${T('Papers')}</h2><div class="wr-ins-docs">${papers.map(({ k, i, f }) => html`<a class="wr-ins-doc" href="${`${B}/${x.r.c.id}/doc/${f.i}`}" target="_blank" rel="noopener">📄 ${k === 'other' ? f.name : T(k)}</a>`)}</div>` : ''}
        <div class="wr-ins-bar"><button type="button" class="btn ghost wr-print" data-print>🖨 ${T('Print the list')}</button><span class="wr-ins-go2">${go}</span><p class="sub">${rc ? '' : T("Looking doesn't start anything.")}</p></div>
      </div>` });
  }));
  // a delivery paper (DO, POD, receipt) of this container
  router.get(`${B}/:cid/doc/:i`, G(async (req, res) => {
    const x = await rowOf(req.params.cid); const f = (x.r.c.delivery_files || [])[Number(req.params.i)];
    if (!f?.path) throw new HttpError(404, 'File not found');
    const buf = await db.docs.download(f.path); const type = f.type || (/\.pdf$/i.test(f.name || '') ? 'application/pdf' : 'application/octet-stream');
    const inline = /^(image\/(png|jpeg|webp|gif)|application\/pdf)$/.test(type);
    res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name || 'file')}`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(buf);
  }));

  // ── History: past receivings (submitted / reviewed), read-only ──
  const tabs = (T, on) => html`<nav class="wr-tabs" aria-label="${T('Receiving')}"><a href="${B}" class="${on === 'now' ? 'on' : ''}">${T('Deliveries')}</a><a href="${`${B}/history`}" class="${on === 'hist' ? 'on' : ''}">${T('History')}</a></nav>`;
  const contOf = (c, rc) => ({ no: c?.container_no || c?.fwd?.container_no || rc.title || c?.name || '—', box: c?.box || '', name: c?.container_no || c?.fwd?.container_no ? c?.name || '' : '' });
  const whoOf = (rc) => [...new Set([rc.started_by, ...(rc.lines || []).flatMap((l) => (l.pallets || []).map((p) => p.by)), rc.submitted_by].filter(Boolean))];
  const resTag = (rc, s, T) => (rc.status === 'submitted' ? html`<span class="wr-st wait">${T('Waiting review')}</span>` : s.diffs.length ? html`<span class="wr-st diff">${T('{n} different', { n: s.diffs.length })}</span>` : html`<span class="wr-st ok">✓ ${T('All match')}</span>`);
  const pastOf = async () => { const rcs = (await RV.all(db)).filter((r) => ['submitted', 'reviewed'].includes(r.status));
    const cs = Object.fromEntries((await db.list('plan_containers').catch(() => [])).map((c) => [c.id, c]));
    return rcs.map((rc) => ({ rc, c: cs[rc.container_id] || null, s: RV.summary(rc), at: String(rc.submitted_at || rc.started_at || rc.created_at || '').slice(0, 10) })).sort((a, b) => b.at.localeCompare(a.at)); };
  const laDay = (v) => (v ? new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }) : '');
  router.get(`${B}/history`, G(async (req, res) => {
    const T = Tq(req); const q = String(req.query.q || '').trim(); const f = ['diff', 'wait'].includes(req.query.f) ? req.query.f : '';
    const Q = q.toUpperCase().replace(/\s+/g, '');
    let list = (await pastOf()).map((x) => ({ ...x, day: laDay(x.rc.submitted_at || x.rc.started_at) || x.at }));
    if (f === 'diff') list = list.filter((x) => x.s.diffs.length); if (f === 'wait') list = list.filter((x) => x.rc.status === 'submitted');
    if (Q) list = list.map((x) => { const k = contOf(x.c, x.rc); const inCont = [k.no, k.name, x.c?.name].filter(Boolean).join(' ').toUpperCase().replace(/\s+/g, '').includes(Q);
      const hits = x.s.lines.filter((l) => [l.sku, l.name, l.po].filter(Boolean).join(' ').toUpperCase().replace(/\s+/g, '').includes(Q)); return inCont || hits.length ? { ...x, hits: inCont ? [] : hits } : null; }).filter(Boolean);
    const link = (o) => { const u = new URLSearchParams(Object.entries({ q, f, ...o }).filter(([, v]) => v)).toString(); return `${B}/history${u ? `?${u}` : ''}`; };
    const months = []; for (const x of list) { const m = x.day.slice(0, 7); let g = months.find((y) => y.m === m); if (!g) months.push(g = { m, xs: [] }); g.xs.push(x); }
    const mName = (m) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString(T.lang === 'es' ? 'es-MX' : 'en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const row = (x) => { const k = contOf(x.c, x.rc); const pal = (l) => (l.pallets || []).filter((p) => !p.loose).length;
      return html`<a class="wr-hc" href="${`${B}/history/${x.rc.id}`}"><div class="wr-hd"><b>${Number(x.day.slice(8))}</b><span>${T.wk(x.day)}</span></div>
        <div class="wr-hm"><b>${k.no}</b><span class="sub">${[k.box, `${fmtN(x.s.got)} / ${fmtN(x.s.expected)} ${T('ctns')}`, T.n(x.s.pallets, 'pallet')].filter(Boolean).join(' · ')}</span>
          ${(x.hits || []).map((l) => html`<span class="wr-hit">${l.sku || l.name} · ${fmtN(l.got)} ${T('ctns')} · ${T.n(pal(l), 'pallet')}${l.diff ? ` · ${l.diff > 0 ? '+' : ''}${l.diff}` : ''}</span>`)}</div>
        <div class="wr-hr">${resTag(x.rc, x.s, T)}<span class="sub wr-hby">${whoOf(x.rc).join(', ')}</span></div></a>`; };
    wpage(req, res, { title: 'History', wide: true, body: html`
      <div class="wr-head"><h1>${T('Receiving')}</h1></div>${tabs(T, 'hist')}
      <form method="get" action="${`${B}/history`}" class="wr-hs"><input type="search" name="q" value="${q}" placeholder="${T('Container, PO or SKU…')}" aria-label="${T('Search')}">${f ? html`<input type="hidden" name="f" value="${f}">` : ''}<button class="btn ghost">${T('Search')}</button></form>
      <div class="wr-hf">${[['', 'All'], ['diff', 'With differences'], ['wait', 'Waiting review']].map(([k, l]) => html`<a href="${link({ f: k })}" class="${f === k ? 'on' : ''}">${T(l)}</a>`)}${q ? html`<a href="${link({ q: '' })}" class="clr">× ${q}</a>` : ''}</div>
      ${list.length ? months.map((g) => html`<h2 class="wr-sec">${mName(g.m)}</h2><div class="wr-hl">${g.xs.map(row)}</div>`) : html`<p class="wr-empty">${q || f ? T('Nothing found.') : T('No receivings yet.')}</p>`}` });
  }));
  router.get(`${B}/history/:rid`, G(async (req, res) => {
    const T = Tq(req); const rc = await db.get('wh_receipts', req.params.rid).catch(() => null);
    if (!rc || !['submitted', 'reviewed'].includes(rc.status)) throw new HttpError(404, 'Not found');
    const c = await db.get('plan_containers', rc.container_id).catch(() => null); const k = contOf(c, rc); const s = RV.summary(rc);
    const day = laDay(rc.submitted_at || rc.started_at); const who = whoOf(rc);
    // the receiving report, and the trucker's papers (not the arrival photos filed as POD — those are shown above)
    const papers = (c?.delivery_files || []).map((f, i) => ({ f, i })).filter(({ f }) => f.kind === 'Warehouse receipt' || (['Proof of delivery', 'Delivery order'].includes(f.kind || 'Proof of delivery') && !/^receiving\//.test(f.path || ''))).sort((a, b) => (b.f.kind === 'Warehouse receipt') - (a.f.kind === 'Warehouse receipt'));
    const kp = (n, l) => html`<div><b>${n}</b><span>${l}</span></div>`;
    wpage(req, res, { title: 'History', back: `${B}/history`, wide: true, body: html`
      <div class="wr-chead"><div><h1>${k.no}</h1><div class="sub">${[k.box, k.name, day ? `${T('received')} ${T.wk(day)} ${T.day(day)}${rc.started_at && rc.submitted_at ? `, ${tm(rc.started_at)}–${tm(rc.submitted_at)}` : ''}` : '', who.join(', ')].filter(Boolean).join(' · ')}</div></div>${resTag(rc, s, T)}</div>
      ${papers.length ? html`<div class="wr-ins-docs wr-hpapers">${papers.map(({ f, i }) => html`<a class="wr-ins-doc" href="${`${B}/history/${rc.id}/doc/${i}`}" target="_blank" rel="noopener">📄 ${f.kind === 'Warehouse receipt' ? T('Receiving report') : T(f.kind || 'Proof of delivery')}</a>`)}</div>` : ''}
      <div class="wr-ins-k">${kp(fmtN(s.got), T('of {n} ctns', { n: fmtN(s.expected) }))}${kp(s.pallets, T.n(s.pallets, 'pallet').replace(/^[\d,]+ /, ''))}</div>
      ${rc.report?.note ? html`<p class="wr-hnote">📝 ${rc.report.note}${rc.submitted_by ? ` — ${rc.submitted_by}` : ''}</p>` : ''}
      <h2 class="wr-sec">${T('Items')}</h2>${lineList(rc, s, rc.container_id, false, T)}
      ${s.lines.some((l) => l.note) ? html`<div class="wr-hnotes">${s.lines.filter((l) => l.note).map((l) => html`<p class="wr-hnote"><b>${l.sku || l.name}</b> ${l.got} / ${l.expected} — ${l.note}</p>`)}</div>` : ''}
      ${ARRK.some(([kk]) => (rc.arrival?.[kk] || []).length) ? html`<h2 class="wr-sec">${T('Arrival photos')}</h2>` : ''}${html`<div class="ap">${ARRK.map(([kk, label]) => { const xs = rc.arrival?.[kk] || []; return xs.length ? html`<div class="ap-k"><div class="ap-h">${T(label)} <span class="ap-n">${xs.length}</span></div><div class="ap-row">${xs.map((f) => html`<span class="ap-ph">${photo(rc.id, f, '', `arr-${kk}`)}</span>`)}</div></div>` : ''; })}</div>`}
` });
  }));
  router.get(`${B}/history/:rid/doc/:i`, G(async (req, res) => {
    const rc = await db.get('wh_receipts', req.params.rid).catch(() => null); if (!rc) throw new HttpError(404, 'Not found');
    const c = await db.get('plan_containers', rc.container_id).catch(() => null); const f = (c?.delivery_files || [])[Number(req.params.i)];
    if (!f?.path || !['Proof of delivery', 'Warehouse receipt', 'Delivery order'].includes(f.kind || 'Proof of delivery')) throw new HttpError(404, 'File not found');
    const buf = await db.docs.download(f.path); const type = f.type || (/\.pdf$/i.test(f.name || '') ? 'application/pdf' : 'application/octet-stream');
    const inline = /^(image\/(png|jpeg|webp|gif)|application\/pdf)$/.test(type);
    res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name || 'file')}`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(buf);
  }));

  // ── one container ─────────────────────────────────────────────────────────
  const steps = (T, at) => html`<ol class="wr-steps">${['Arrival photos', 'Unload & count', 'Check & submit'].map((s, i) => html`<li class="${i < at ? 'ok' : i === at ? 'on' : ''}">${T(s)}</li>`)}</ol>`;
  router.get(`${B}/:cid`, G(async (req, res) => {
    const T = Tq(req);
    const x = await rowOf(req.params.cid); const rc = await RV.forContainer(db, x.r.c.id);
    const head = html`<div class="wr-chead"><div><h1>${x.r.c.container_no || x.r.c.name || x.r.title}</h1><div class="sub">${[x.r.c.box, x.r.c.container_no ? x.r.c.name : '', x.d.date ? `${T.wk(x.d.date)} ${T.day(x.d.date)}${x.d.time ? ` ${x.d.time}` : ''}` : ''].filter(Boolean).join(' · ')}</div></div>${docChips(x, T)}</div>`;
    if (!rc) {
      const es = expSeal(x.r.c); const nowT = new Date().toLocaleTimeString('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' });
      return wpage(req, res, { title: 'Receive', back: B, wide: true, body: html`${head}
        ${steps(T, 0)}
        <form method="post" action="${`${B}/${x.r.c.id}/start`}" enctype="multipart/form-data" data-shrink class="wr-form wr-arr" data-busy data-snap-msg="${T('Add at least one photo of')}" data-snap-and="${T('and')}">
          <div class="wr-arr-ph">${snap('container', 'Container', 'Doors closed: number + seal. Then doors open. At least 1.', true, true, T)}
          ${snap('papers', "Driver's papers", 'Delivery receipt / DO — every page. At least 1.', true, true, T)}</div>
          <div class="wr-arr-side">
            <div class="wr-check"><b>${T("Before you sign the driver's receipt")}</b><ul>
              <li>${T('Container number is')} <b>${x.r.c.container_no || '—'}</b></li>
              <li>${T('Seal is intact')}${es ? html` ${T('and reads')} <b>${es}</b>` : ''}</li>
              <li>${T('No damage to the doors or cargo you can see — photograph anything')}</li>
              <li>${T('Write the arrival time on their receipt')}</li></ul></div>
            <div class="wr-g2"><label class="wr-fld"><span class="wr-fl">${T('Seal number')} <span class="sub">${es ? T('should be {s}', { s: es }) : T('optional')}</span></span><input name="seal" autocomplete="off" placeholder="${es || T('e.g. {s}', { s: 'HLK5526695' })}"></label>
            <label class="wr-fld"><span class="wr-fl">${T('Arrived at')}</span><input name="arrived" type="time" value="${nowT}"></label></div>
            <div class="wr-expect"><b>${T('{n} cartons', { n: fmtN(x.r.cartons) })}</b> ${T('on the packing list')} · ${T.n(x.r.lines.length, 'item')}</div>
            <p class="wr-need" data-snap-need role="status"></p><button class="btn wr-big" data-snap-go>${T('Start unloading')}</button></div></form>` });
    }
    const s = RV.summary(rc);
    if (rc.status !== 'unloading') {
      return wpage(req, res, { title: 'Received', back: B, body: html`${head}
        <div class="wr-done ${s.diffs.length ? 'diff' : ''}"><b>${rc.status === 'reviewed' ? T('Done — reviewed') : T('Submitted')}</b><span>${T('{got} of {exp} cartons', { got: fmtN(s.got), exp: fmtN(s.expected) })} · ${T.n(s.pallets, 'pallet')} · ${s.diffs.length ? T('{n} different', { n: T.n(s.diffs.length, 'item') }) : T('all match')}</span><span class="sub">${T.day(rc.submitted_at)} · ${rc.submitted_by || ''}</span></div>
        ${lineList(rc, s, x.r.c.id, false, T)}
        <section class="wr-arrd"><h2 class="wr-sec">${T('Arrival photos')}</h2>${arrPhotos(rc, req, { back: `${B}/${x.r.c.id}` })}</section>
        ${L.allowed(req) ? '' : html`<a class="wr-alt" href="${`/admin/warehouse/receipts/${rc.id}`}">Full receiving count — history, report →</a>`}` });
    }
    wpage(req, res, { title: 'Unloading', back: B, wide: true, body: html`${head}
      ${steps(T, 1)}
      <div class="wr-mob">
        <div class="wr-tot"><div><b>${fmtN(s.got)}</b><span>${T('of {n} cartons', { n: fmtN(s.expected) })}</span></div><div><b>${s.pallets}</b><span>${T('pallets')}</span></div><div><b>${s.started}/${s.lines.length}</b><span>${T('items started')}</span></div></div>
        ${lineList(rc, s, x.r.c.id, true, T)}
        <details class="wr-arrm"><summary>${T('Arrival photos')} <span class="sub">${T('{n} · add more', { n: (rc.arrival?.container || []).length + (rc.arrival?.papers || []).length })}</span></summary>${arrPhotos(rc, req, { back: `${B}/${x.r.c.id}` })}</details>
        <div class="wr-sticky"><a class="btn wr-big" href="${`${B}/${x.r.c.id}/check`}">${T('Finished unloading — check')}</a></div></div>
      ${board(rc, s, x, req)}` });
  }));
  function lineList(rc, s, cid, live, T = EN) {
    return html`<div class="wr-items">${s.lines.map((l) => {
      const pct = l.expected ? Math.min(100, Math.round((l.got / l.expected) * 100)) : 0; const st = !l.got ? '' : l.diff === 0 ? 'ok' : l.diff > 0 ? 'over' : 'part';
      const np = (l.pallets || []).filter((p) => !p.loose).length;
      const inner = html`<div class="wr-it-t"><b>${l.sku || l.name}</b>${l.sku ? html`<span>${l.name}</span>` : ''}<span class="${`sub ${poHide(rc.lines, l)}`}">PO ${l.po}</span></div>
        <div class="wr-it-n"><b>${fmtN(l.got)}</b><span>/ ${fmtN(l.expected)}</span></div>
        <div class="wr-it-p"><span class="wr-prog sm ${st}"><span style="${`width:${pct}%`}"></span></span><span class="sub">${T.n(np, 'pallet')}${(l.pallets || []).some((p) => p.loose) ? ` + ${T('loose')}` : ''}${!live && l.diff ? html` · <b class="${l.diff > 0 ? 'wr-over' : 'wr-short'}">${l.diff > 0 ? '+' : ''}${l.diff}</b>` : ''}</span></div>`;
      // done: the pallets with their photos (tap a photo → popup with pallet no., cartons and time)
      const pals = !live && (l.pallets || []).length ? html`<div class="wr-pchips">${(l.pallets || []).map((p) => p.photo ? html`<a class="wr-pc" href="${`${B}/photo/${rc.id}?path=${encodeURIComponent(p.photo.path)}`}" data-preview="${`${B}/photo/${rc.id}?path=${encodeURIComponent(p.photo.path)}`}" data-type="image" data-gallery="${`pal-${l.id}`}"${palCap(p, T, l)}><span>${p.loose ? 'L' : `#${p.n}`}</span><b>${fmtN(p.ctns)}</b> 📷</a>` : html`<span class="wr-pc"><span>${p.loose ? 'L' : `#${p.n}`}</span><b>${fmtN(p.ctns)}</b></span>`)}</div>` : '';
      return live ? html`<a class="wr-it ${st}" href="${`${B}/${cid}/item/${l.id}`}">${inner}<span class="wr-chev" aria-hidden="true">›</span></a>` : html`<div class="wr-it ${st}">${inner}${pals}</div>`;
    })}</div>`;
  }

  // Desktop / tablet: the tally sheet — one row per item, a box per pallet, total; type a number + Enter to add a pallet
  function board(rc, s, x, req) {
    const T = Tq(req); const P = T.lang === 'es' ? 'Tarima' : 'Pallet';
    const cid = x.r.c.id; const pct = s.expected ? Math.min(100, Math.round((s.got / s.expected) * 100)) : 0;
    return html`<div class="wr-desk"><div class="wb-main"><div class="wb-t" role="table" aria-label="Tally sheet">
      <div class="wb-r wb-hd" role="row"><span>${T('Item')}</span><span>${T('Pallets')} <span class="sub">${T('— type the cartons, Enter')}</span></span><span class="r">${T('Counted')}</span><span class="r">${T('List')}</span><span class="r">${T('Diff')}</span></div>
      ${s.lines.map((l, k) => { const st = !l.got ? '' : l.diff === 0 ? 'ok' : l.diff > 0 ? 'over' : 'part'; const lp = l.expected ? Math.min(100, Math.round((l.got / l.expected) * 100)) : 0;
        const last = [...(l.pallets || [])].reverse().find((p) => !p.loose)?.ctns || ''; const nx = (l.pallets || []).filter((p) => !p.loose).length + 1;
        return html`<div class="wb-r ${st}" role="row" id="${`l-${l.id}`}">
        <a class="wb-it" href="${`${B}/${cid}/item/${l.id}`}"><b>${l.sku || l.name}</b>${l.sku ? html`<span>${l.name}</span>` : ''}<span class="${`sub ${poHide(rc.lines, l)}`}">PO ${l.po}</span></a>
        <div class="wb-ps">${(l.pallets || []).map((p, i) => html`<form method="post" action="${`${B}/${cid}/item/${l.id}/pallet/${i}/remove?back=board`}" class="wb-p ${p.loose ? 'loose' : ''}" data-confirm="${T('Remove {what} ({n})?', { what: p.loose ? T('the loose cartons') : T('pallet {n}', { n: p.n }), n: p.ctns })}"><span class="wb-pn">${p.loose ? 'L' : `#${p.n}`}</span><b>${p.ctns}</b>${p.photo ? html`<span class="wb-cam" title="${T('photo')}">●</span>` : ''}<button aria-label="${`${T('Remove')} ${p.loose ? T('loose') : T('pallet {n}', { n: p.n })}`}" title="${T('Remove')}">×</button></form>`)}
          <form method="post" action="${`${B}/${cid}/item/${l.id}/pallet?back=board`}" class="wb-add" enctype="multipart/form-data" data-shrink><input name="ctns" type="number" inputmode="numeric" min="1" max="9999" placeholder="${last ? String(last) : T('ctns')}" aria-label="${T('Cartons on pallet #{n} of {s}', { n: nx, s: l.sku || l.name })}" data-wb-in="${k}" ${k === 0 && !s.got ? raw('autofocus') : ''}><label class="wb-loose" title="${T('Loose cartons, not on a pallet')}"><input type="checkbox" name="loose" value="1">${T('loose')}</label><button class="btn small">+ ${P} #${nx}</button></form></div>
        <span class="r wb-n"><b>${fmtN(l.got)}</b><span class="wr-prog sm ${st}"><span style="${`width:${lp}%`}"></span></span></span><span class="r wb-l">${fmtN(l.expected)}</span><span class="r wb-d ${l.diff > 0 ? 'wr-over' : l.diff < 0 && l.got ? 'wr-short' : ''}">${!l.got ? '—' : l.diff === 0 ? '✓' : `${l.diff > 0 ? '+' : ''}${l.diff}`}</span></div>`; })}
      <div class="wb-r wb-ft" role="row"><span>${T('Total')}</span><span class="sub">${T.n(s.pallets, 'pallet')}</span><span class="r"><b>${fmtN(s.got)}</b></span><span class="r">${fmtN(s.expected)}</span><span class="r ${s.got - s.expected ? 'wr-short' : ''}">${s.got - s.expected ? `${s.got - s.expected > 0 ? '+' : ''}${s.got - s.expected}` : '✓'}</span></div>
      </div><p class="sub wb-tip">${T('Tip: type the cartons on a full pallet and press Enter. Click an item to add a pallet photo. Click × on a box to remove a wrong entry.')}</p></div>
      <aside class="wb-side">
        <div class="wb-ring" style="${`--p:${pct}`}"><div><b>${pct}%</b><span>${T('{got} of {exp} cartons', { got: fmtN(s.got), exp: fmtN(s.expected) }).replace(/ (cartons|cajas)$/, '')}</span></div></div>
        <div class="wb-stats"><div><b>${s.pallets}</b><span>${T('pallets')}</span></div><div><b>${s.started}/${s.lines.length}</b><span>${T('items started')}</span></div><div><b>${s.lines.filter((l) => l.got && !l.diff).length}</b><span>${T('match')}</span></div></div>
        <a class="btn wr-big" href="${`${B}/${cid}/check`}">${T('Finished — check & submit')}</a>
        <div class="wb-box"><div class="wb-bh">${T('Arrival')} <span class="sub">${tm(rc.arrival?.at)}${rc.arrival?.time ? ` (${T('arrived {s}', { s: rc.arrival.time })})` : ''}</span></div>
          ${arrPhotos(rc, req, { size: 'sm', back: `${B}/${cid}` })}
          <dl><dt>${T('Seal')}</dt><dd>${rc.seal_no || '—'}${expSeal(x.r.c) && rc.seal_no && expSeal(x.r.c).replace(/\W/g, '').toUpperCase() !== String(rc.seal_no).replace(/\W/g, '').toUpperCase() ? html` <span class="cp-tag bad">${T('should be {s}', { s: expSeal(x.r.c) })}</span>` : ''}</dd><dt>${T('Started')}</dt><dd>${tm(rc.started_at)} · ${rc.started_by || ''}</dd></dl></div>
      </aside></div>`;
  }

  router.post(`${B}/:cid/start`, G(async (req, res) => {
    const T = Tq(req); const x = await rowOf(req.params.cid);
    const { fields: f, files } = await parseForm(req, { limitBytes: 80 * 1024 * 1024 });
    try { await RV.start(db, { r: x.r, container: flat(files?.container), papers: flat(files?.papers), seal: f.seal, arrived: f.arrived, expectedSeal: expSeal(x.r.c), by: by(req) }); }
    catch (e) { if (RV.isMissing(e)) throw new HttpError(400, 'Run supabase/warehouse-receiving.sql in Supabase first'); flash(res, 'warn', T.err(e.message)); return res.redirect(`${B}/${x.r.c.id}`); }
    flash(res, 'ok', T('Photos saved — start unloading')); res.redirect(`${B}/${x.r.c.id}`);
  }));

  const backTo = (v, cid) => (/^\/admin\/(wh|warehouse\/receipts)\/[\w-]+(\?[\w=&-]*)?$/.test(String(v || '')) ? String(v) : `${B}/${cid}`);
  router.post(`${B}/:cid/arrival`, G(async (req, res) => {
    const T = Tq(req); const rc = await openRc(req.params.cid);
    const { fields: f, files } = await parseForm(req, { limitBytes: 80 * 1024 * 1024 });
    try { const got = await RV.addArrival(db, rc, { kind: f.kind, files: flat(files?.photos), by: by(req) }); flash(res, 'ok', T('{n} added', { n: T.n(got.length, 'photo') })); }
    catch (e) { flash(res, 'warn', T.err(e.message)); }
    res.redirect(backTo(f.back, rc.container_id));
  }));
  router.post(`${B}/:cid/arrival/remove`, G(async (req, res) => {
    if (!ST.can(req.staff?.role || ST.current()?.role, 'delete')) throw new HttpError(403, 'Only an Admin can delete photos');
    const T = Tq(req); const rc = await openRc(req.params.cid); const { fields: f } = await parseForm(req);
    try { await RV.removeArrival(db, rc, { path: String(f.path || ''), by: by(req) }); flash(res, 'ok', T('Photo deleted')); } catch (e) { flash(res, 'warn', T.err(e.message)); }
    res.redirect(backTo(f.back, rc.container_id));
  }));

  // ── one item: pallets ─────────────────────────────────────────────────────
  async function openRc(cid) { const rc = await RV.forContainer(db, cid); if (!rc) throw new HttpError(404, 'Receiving not started'); return rc; }
  router.get(`${B}/:cid/item/:line`, G(async (req, res) => {
    const T = Tq(req); const P = T.lang === 'es' ? 'Tarima' : 'Pallet';
    const x = await rowOf(req.params.cid); const rc = await openRc(x.r.c.id);
    const l = RV.summary(rc).lines.find((y) => String(y.id) === req.params.line); if (!l) throw new HttpError(404, 'Item not found');
    const last = [...(l.pallets || [])].reverse().find((p) => !p.loose)?.ctns || null;
    const left = Math.max(0, l.expected - l.got);
    const nextN = (l.pallets || []).filter((p) => !p.loose).length + 1;
    const live = rc.status === 'unloading';
    wpage(req, res, { title: l.sku || l.name, back: `${B}/${x.r.c.id}`, body: html`
      <div class="wr-ihead"><span class="sub">${x.r.c.container_no || x.r.title}<span class="${poHide(rc.lines, l)}"> · PO ${l.po}</span></span><h1>${l.sku || l.name}</h1>${l.sku ? html`<div class="wr-sub">${l.name}</div>` : ''}</div>
      <div class="wr-tot"><div class="${l.got === l.expected && l.got ? 'ok' : ''}"><b>${fmtN(l.got)}</b><span>${T('counted')}</span></div><div><b>${fmtN(l.expected)}</b><span>${T('packing list')}</span></div><div class="${l.got > l.expected ? 'over' : ''}"><b>${l.got > l.expected ? `+${fmtN(l.got - l.expected)}` : fmtN(left)}</b><span>${l.got > l.expected ? T('over') : T('to go')}</span></div></div>
      <div class="wr-pals">${(l.pallets || []).length ? (l.pallets || []).map((p, i) => html`<div class="wr-pal"><span class="wr-pn">${p.loose ? T('Loose') : `#${p.n}`}</span><b>${fmtN(p.ctns)} ${T('ctns')}</b>${photo(rc.id, p.photo, 'sm', 'rc', palCap(p, T, l))}<span class="sub">${p.at ? tm(p.at) : ''}</span>
        ${live ? html`<form method="post" action="${`${B}/${x.r.c.id}/item/${l.id}/pallet/${i}/remove`}" data-confirm="${T('Remove {what} ({n})?', { what: p.loose ? T('these loose cartons') : T('pallet {n}', { n: p.n }), n: `${p.ctns} ${T('ctns')}` })}"><button class="icon-btn" aria-label="${T('Remove')}">×</button></form>` : ''}</div>`) : html`<p class="wr-empty">${T('No pallets yet. Tap + Pallet when the first pallet is full.')}</p>`}</div>
      ${live ? html`<div class="wr-sticky wr-two"><button type="button" class="btn ghost wr-big" data-open-dialog="wr-loose">${T('+ Loose cartons')}</button><button type="button" class="btn wr-big" data-open-dialog="wr-pal">+ ${P} #${nextN}</button></div>
        ${[['wr-pal', `${P} #${nextN}`, false], ['wr-loose', T('Loose cartons'), true]].map(([id, t, loose]) => html`<dialog id="${id}" class="rp-modal wr-sheet" aria-labelledby="${`${id}-t`}"><form method="post" action="${`${B}/${x.r.c.id}/item/${l.id}/pallet`}" enctype="multipart/form-data" data-shrink data-busy>
          <div class="rp-top"><h2 id="${`${id}-t`}">${t}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="${T('Close')}">×</button></div>
          <label class="wr-fld">${loose ? T('Cartons not on a pallet') : T('Cartons on this pallet')}<input name="ctns" type="number" inputmode="numeric" min="1" max="9999" required class="wr-num" value="${loose ? '' : last || ''}" data-wr-num></label>
          ${!loose && last ? html`<div class="wr-quick">${[...new Set([last, left].filter((v) => v > 0))].map((v) => html`<button type="button" class="wr-chip" data-wr-set="${v}">${v}${v === left && v !== last ? ` ${T('(all left)')}` : ''}</button>`)}</div>` : ''}
          ${loose ? html`<input type="hidden" name="loose" value="1">${snap('photo', 'Photo of the loose cartons', 'optional', false, false, T)}` : snap('photo', 'Photo of the pallet', 'optional', false, false, T)}
          <button class="btn wr-big">${T('Save')}</button></form></dialog>`)}` : ''}` });
  }));
  router.post(`${B}/:cid/item/:line/pallet`, G(async (req, res) => {
    const T = Tq(req); const x = await rowOf(req.params.cid); const rc = await openRc(x.r.c.id);
    const { fields: f, files } = await parseForm(req, { limitBytes: 30 * 1024 * 1024 });
    try { await RV.addPallet(db, rc, req.params.line, { ctns: f.ctns, loose: f.loose === '1', photo: flat(files?.photo), by: by(req) }); if (req.query?.back !== 'board') flash(res, 'ok', f.loose === '1' ? T('{n} loose cartons added', { n: f.ctns }) : T('Pallet saved — {n} cartons', { n: f.ctns })); }
    catch (e) { flash(res, 'warn', T.err(e.message)); }
    res.redirect(req.query?.back === 'board' ? `${B}/${x.r.c.id}?l=${req.params.line}#l-${req.params.line}` : `${B}/${x.r.c.id}/item/${req.params.line}`);
  }));
  router.post(`${B}/:cid/item/:line/pallet/:i/remove`, G(async (req, res) => {
    const T = Tq(req); const x = await rowOf(req.params.cid); const rc = await openRc(x.r.c.id);
    try { await RV.removePallet(db, rc, req.params.line, req.params.i, by(req)); flash(res, 'ok', T('Removed')); } catch (e) { flash(res, 'warn', T.err(e.message)); }
    res.redirect(req.query?.back === 'board' ? `${B}/${x.r.c.id}?l=${req.params.line}#l-${req.params.line}` : `${B}/${x.r.c.id}/item/${req.params.line}`);
  }));

  // ── check & submit ────────────────────────────────────────────────────────
  router.get(`${B}/:cid/check`, G(async (req, res) => {
    const T = Tq(req);
    const x = await rowOf(req.params.cid); const rc = await openRc(x.r.c.id); const s = RV.summary(rc);
    if (rc.status !== 'unloading') return res.redirect(`${B}/${x.r.c.id}`);
    wpage(req, res, { title: 'Check', back: `${B}/${x.r.c.id}`, body: html`
      <div class="wr-ihead"><span class="sub">${x.r.c.container_no || x.r.title}</span><h1>${T('Check the count')}</h1></div>
      ${steps(T, 2)}
      <div class="wr-done ${s.diffs.length ? 'diff' : 'match'}"><b>${s.diffs.length ? T('{n} different from the packing list', { n: T.n(s.diffs.length, 'item') }) : T('Everything matches the packing list')}</b><span>${T('{got} of {exp} cartons', { got: fmtN(s.got), exp: fmtN(s.expected) })} · ${T.n(s.pallets, 'pallet')}</span></div>
      <form method="post" action="${`${B}/${x.r.c.id}/submit`}" enctype="multipart/form-data" data-shrink class="wr-form" data-busy>
        <div class="wr-cmp">${s.lines.map((l) => html`<div class="wr-cr ${l.diff ? (l.diff > 0 ? 'over' : 'short') : 'ok'}">
          <div class="wr-cr-h"><div class="wr-it-t"><b>${l.sku || l.name}</b>${l.sku ? html`<span>${l.name}</span>` : ''}<span class="${`sub ${poHide(rc.lines, l)}`}">PO ${l.po}</span></div>
            <div class="wr-cr-n"><span><span class="sub">${T('list')}</span>${fmtN(l.expected)}</span><span><span class="sub">${T('counted')}</span><b>${fmtN(l.got)}</b></span><span class="wr-d">${l.diff ? `${l.diff > 0 ? '+' : ''}${l.diff}` : '✓'}</span></div></div>
          ${l.diff ? html`<div class="wr-cr-b"><label class="wr-fld">${T('What happened?')} <span class="sub">${T('required')}</span><textarea name="${`note_${l.id}`}" rows="2" required placeholder="${l.diff < 0 ? T('e.g. 4 cartons missing, 2 crushed (counted)') : T('e.g. 6 extra cartons, not on the packing list')}"></textarea></label>${snap(`photo_${l.id}`, 'Photos', 'labels, damage, the pallet', true, false, T)}</div>` : ''}</div>`)}</div>
        <label class="wr-fld">${T('Note')} <span class="sub">${T('optional')}</span><textarea name="note" rows="2" placeholder="${T('Anything else about this container')}"></textarea></label>
        <button class="btn wr-big">${s.diffs.length ? T('Submit with differences') : T('Submit — all match')}</button>
        <a class="wr-alt" href="${`${B}/${x.r.c.id}`}">${T('Keep counting')}</a></form>` });
  }));
  router.post(`${B}/:cid/submit`, G(async (req, res) => {
    const T = Tq(req); const x = await rowOf(req.params.cid); const rc = await openRc(x.r.c.id);
    const { fields: f, files } = await parseForm(req, { limitBytes: 80 * 1024 * 1024 });
    const notes = {}; const photos = {};
    for (const l of rc.lines) { notes[l.id] = f[`note_${l.id}`] || ''; photos[l.id] = flat(files?.[`photo_${l.id}`]); }
    try { await RV.submit(db, { rc, notes, photos, note: f.note, by: by(req), config }); } catch (e) { flash(res, 'warn', T.err(e.message)); return res.redirect(`${B}/${x.r.c.id}/check`); }
    flash(res, 'ok', T('Submitted — the office will review it')); res.redirect(B);
  }));

  router.get(`${B}/photo/:rid`, G(async (req, res) => {
    const rc = await db.get('wh_receipts', req.params.rid).catch(() => null); const p = String(req.query.path || '');
    if (!rc || !p.startsWith(`receiving/${rc.container_id}/`)) throw new HttpError(404, 'Photo not found');
    const buf = await db.docs.download(p); res.writeHead(200, { 'content-type': /\.pdf$/i.test(p) ? 'application/pdf' : 'image/jpeg', 'cache-control': 'private, max-age=86400' }); res.end(buf);
  }));

  // ── admin review ──────────────────────────────────────────────────────────
  const A = '/admin/warehouse/receipts';
  router.get(`${A}/:rid`, G(async (req, res) => {
    const rc = await db.get('wh_receipts', req.params.rid).catch(() => null); if (!rc) throw new HttpError(404, 'Receiving not found');
    await RV.ensureReport(db, rc).catch(() => false);
    const x = await rowOf(rc.container_id); const s = RV.summary(rc); const r = x.r;
    const live = rc.status === 'unloading'; const wm = require('../staff').isWhMgr(req.staff?.role);
    const pct = s.expected ? Math.min(100, Math.round((s.got / s.expected) * 100)) : 0;
    const match = s.lines.filter((l) => l.got && !l.diff).length;
    const short = s.diffs.filter((l) => l.diff < 0).reduce((a, l) => a + l.diff, 0); const over = s.diffs.filter((l) => l.diff > 0).reduce((a, l) => a + l.diff, 0);
    const st = live ? ['Unloading', 'amb'] : rc.status === 'reviewed' ? ['Delivered', 'ok'] : ['Submitted — to review', 'info'];
    const ph = (list) => (list || []).map((f) => photo(rc.id, f, 'rv'));
    const sign = (n) => `${n > 0 ? '+' : ''}${fmtN(n)}`;
    const es = expSeal(r.c);
    const kpi = (big, label, sub, cls = '') => html`<div class="rv-kp ${cls}"><b>${big}</b><span>${label}</span>${sub ? html`<em>${sub}</em>` : ''}</div>`;
    // 🔍 Investigate: missing cartons → ask the supplier / the warehouse manager + lead / the warehouse team
    const ivs = {};
    if (!live && !L.allowed(req)) {
      const shortL = s.lines.filter((l) => l.expected > l.got);
      if (shortL.length) {
        const pre = { docs: await require('../podocs').check(db, r.c).catch(() => ({ pos: [] })), products: await db.list('products').catch(() => []), staff: await db.list('staff_users').catch(() => []) };
        for (const l of shortL) { const k = await IV.context(db, rc, x, l.id, pre).catch(() => null); if (k) ivs[l.id] = { k, d: IV.drafts(k, req.staff?.name || 'Marsel') }; }
      }
    }
    const ivDlg = (l) => { const v = ivs[l.id]; if (!v) return ''; const { k, d } = v; const id = `iv-${l.id}`; const act = `${A}/${rc.id}/inv/${l.id}`;
      const opts = [...(wm ? [] : [['sup', 'Supplier', 'email']]), ['mgr', 'WH manager + lead', 'email'], ['team', 'Warehouse team', 'message']];
      const att = (a) => html`<div class="iv-att">${a}</div>`;
      return html`<dialog id="${id}" class="rp-modal iv-dlg" ${String(req.query.iv || '') === String(l.id) ? raw('data-autoopen') : ''} aria-labelledby="${`${id}-t`}"><div class="iv-in">
        <div class="rp-top"><h2 id="${`${id}-t`}">Investigate · ${l.sku || l.name} · ${k.missing} carton${k.missing === 1 ? '' : 's'} missing</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
        <div class="iv-seg" role="radiogroup" aria-label="Who to ask">${opts.map(([v, t, s2], i) => html`<label><input type="radio" name="${`${id}-who`}" value="${v}" ${i ? '' : raw('checked')}><span>${t}<small>${s2}</small></span></label>`)}</div>
        ${wm ? '' : html`<form method="post" action="${act}" class="iv-p iv-sup" data-busy><input type="hidden" name="to" value="sup">
          <label>To <input name="mail_to" value="${d.sup.to}" required placeholder="supplier@…"></label><label>CC <input name="cc" value="${d.sup.cc}"></label>
          <label>Subject <input name="subject" value="${d.sup.subject}" required></label><label>Message <textarea name="body" rows="10" data-grow required>${d.sup.body}</textarea></label>
          ${att(k.pl.length ? k.pl.slice(0, 2).map((f) => html`<span>📎 Packing list · ${f.name}</span>`) : html`<span class="iv-none">No packing list on file for PO ${k.po}</span>`)}
          <div class="rp-acts"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">Send email</button></div></form>`}
        <form method="post" action="${act}" class="iv-p iv-mgr" data-busy><input type="hidden" name="to" value="mgr">
          <label>To <input name="mail_to" value="${d.mgr.to}" required placeholder="No warehouse manager or lead with an email"></label><label>CC <input name="cc" value="${d.mgr.cc}"></label>
          <label>Subject <input name="subject" value="${d.mgr.subject}" required></label><label>Message <textarea name="body" rows="9" data-grow required>${d.mgr.body}</textarea></label>
          ${att(k.img ? html`<span><img src="${imgs[k.img.thumb] || ''}" alt=""> Item photo · ${l.sku || l.name}</span>` : html`<span class="iv-none">No item photo on file</span>`)}
          <div class="rp-acts"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">Send email</button></div></form>
        <form method="post" action="${act}" class="iv-p iv-team" data-busy><input type="hidden" name="to" value="team">
          <label>To <span class="iv-to">Warehouse team${k.team.length ? ` — ${k.team.map((u) => u.name || u.username).join(', ')}` : ''}</span></label>
          <label>Message <textarea name="body" rows="4" data-grow required>${d.team.body}</textarea></label>
          <span class="sub">The team sees it in the Receiving app with the item photo — the first who answers (Found them / Not found) closes it.</span>
          <div class="rp-acts"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">Send message</button></div></form>
      </div></dialog>`; };
    const imgs = await db.storage.signedUrls(Object.values(ivs).map((v) => v.k.img?.thumb).filter(Boolean)).catch(() => ({}));
    res.html(page({ title: `Receiving · ${rc.title || ''}`, req, nav: adminNav('warehouse'), flash: takeFlash(req, res), wide: true, body: html`
      <p class="crumbs"><a href="/admin/warehouse">Warehouse</a> · <a href="${wm ? `/admin/whm/${r.c.id}` : `/admin/orders/shipments/${r.c.id}`}">${r.title}</a></p>
      <div class="rv-head"><div><div class="rv-ttl"><h1>${r.c.container_no || r.title}</h1><span class="rv-st ${st[1]}">${st[0]}</span></div>
        <p class="muted">${[r.c.name, r.c.box, live ? `unloading since ${tm(rc.started_at)} (${dur(rc.started_at)})` : `unloaded ${sh(rc.started_at)} ${tm(rc.started_at)} – ${tm(rc.submitted_at)} · ${dur(rc.started_at, rc.submitted_at)}`, `by ${rc.submitted_by || rc.started_by || ''}`].filter(Boolean).join(' · ')}</p></div>
        <div class="rv-acts">${rc.status !== 'reviewed' && ST.can(req.staff?.role || ST.current()?.role, 'delete') ? html`<form method="post" action="${`${A}/${rc.id}/reset`}" data-confirm="${`Reset unloading of ${r.c.container_no || r.title}? All counts (${s.pallets} pallets, ${fmtN(s.got)} cartons), the arrival photos and the receiving report are deleted, and the warehouse starts again from the arrival photos. This can't be undone.`}"><button class="btn ghost danger-btn">Reset unloading</button></form>` : ''}${rc.status === 'submitted' ? html`<form method="post" action="${`${A}/${rc.id}/reopen`}" data-confirm="Send it back to the warehouse for a recount?"><button class="btn ghost">Send back for recount</button></form>
          ${wm ? '' : html`<form method="post" action="${`${A}/${rc.id}/delivered`}" data-confirm="${`Mark ${r.c.container_no || r.title} delivered with these counts? ${s.diffs.length ? `${s.diffs.length} item(s) different — shortages are noted on the supplier.` : 'All items match.'}`}"><button class="btn">Mark delivered</button></form>`}` : rc.status === 'reviewed' ? html`<span class="cp-tag ok">Delivered ${sh(rc.reviewed_at)} · ${rc.reviewed_by || ''}</span>` : html`<span class="sub">Updates as the warehouse adds pallets</span>`}</div></div>
      <div class="rv-kpis">
        <div class="rv-kp rv-main"><div class="rv-ring" style="${`--p:${pct}`}"><span>${pct}%</span></div><div><b>${fmtN(s.got)}</b><span>of ${fmtN(s.expected)} cartons counted</span><em>${s.pallets} pallet${s.pallets === 1 ? '' : 's'}${s.lines.some((l) => (l.pallets || []).some((p) => p.loose)) ? ' + loose' : ''}</em></div></div>
        ${kpi(`${match}/${s.lines.length}`, 'items match', live ? `${s.started} started` : '', match === s.lines.length ? 'ok' : '')}
        ${live ? kpi(fmtN(s.lines.reduce((a, l) => a + Math.max(0, l.expected - l.got), 0)), 'cartons to go', `${s.lines.length - s.started} item${s.lines.length - s.started === 1 ? '' : 's'} not started`) : kpi(short ? sign(short) : '0', 'short', short ? `${s.diffs.filter((l) => l.diff < 0).length} item(s)` : 'nothing missing', short ? 'bad' : 'ok')}
        ${live ? kpi(rc.arrival?.time || tm(rc.started_at), 'arrived', rc.seal_no ? `seal ${rc.seal_no}` : '') : kpi(over ? sign(over) : '0', 'over', over ? `${s.diffs.filter((l) => l.diff > 0).length} item(s)` : 'no extras', over ? 'warn' : 'ok')}
      </div>
      ${!live && s.diffs.length ? (() => { const sl = s.lines.filter((l) => l.expected > l.got); const miss = sl.reduce((a, l) => a + (l.expected - l.got), 0); const nd = s.diffs.length;
        return html`<section class="rv-warn" id="iv"><div class="rv-wh"><span class="rv-wi" aria-hidden="true">⚠</span><div><b>${miss ? `${fmtN(miss)} carton${miss === 1 ? '' : 's'} missing` : `${nd} item${nd > 1 ? 's' : ''} different from the packing list`}</b>
          <span>${miss ? `${nd} item${nd > 1 ? 's' : ''} different from the packing list · ` : ''}check the notes and photos${Object.keys(ivs).length ? ' and investigate' : ''} before you mark it delivered — shortages are noted on the supplier's record.</span></div></div>
        ${sl.length ? html`<ul class="rv-wl">${sl.map((l) => { const v = ivs[l.id]; const last = ['sup', 'mgr', 'team'].map((w) => (l.inv || []).filter((g) => g.to === w).pop()).filter(Boolean).sort((a, b) => String(b.answer_at || b.at).localeCompare(String(a.answer_at || a.at)))[0];
          return html`<li>${v?.k.img && imgs[v.k.img.thumb] ? html`<img src="${imgs[v.k.img.thumb]}" alt="">` : html`<span class="rv-wimg" aria-hidden="true">📦</span>`}
            <div class="rv-wt"><b>${l.sku || l.name}</b><span>${l.sku ? l.name : ''}</span>${l.po ? html`<em>PO ${l.po}</em>` : ''}</div>
            <div class="rv-wn"><span class="rv-wc">${fmtN(l.got)} <i>/ ${fmtN(l.expected)}</i></span><span class="rv-wm">−${fmtN(l.expected - l.got)}</span></div>
            <div class="rv-wa">${last ? html`<span class="${`iv-tag ${last.status}`}">${IV.tag(last)}</span>` : ''}${v ? html`<button type="button" class="iv-btn" data-open-dialog="${`iv-${l.id}`}">🔍 Investigate</button>` : ''}</div></li>`; })}</ul>` : ''}</section>`; })() : ''}
      ${rc.seal_off ? html`<div class="rv-alert bad"><b>Seal number doesn't match.</b> The warehouse read ${rc.seal_no}, the shipping documents say ${es}. Check the container photos.</div>` : ''}
      <div class="rv-grid"><div class="rv-maincol">
        <section class="card rv-items"><div class="rv-sh"><h2 class="sec">Count by item</h2><span class="sub">${s.lines.length} item${s.lines.length === 1 ? '' : 's'} · ${fmtN(s.expected)} cartons on the packing list</span></div>
          ${s.lines.map((l) => { const lp = l.expected ? Math.min(100, Math.round((l.got / l.expected) * 100)) : 0; const state = !l.got ? (live ? 'todo' : 'short') : !l.diff ? 'ok' : l.diff > 0 ? 'over' : live ? 'part' : 'short';
            return html`<div class="rv-it ${state}"><div class="rv-it-h">
              <div class="rv-it-t"><b>${l.sku || l.name}</b><span>${l.sku ? l.name : ''}</span><span class="sub">PO ${l.po}</span></div>
              <div class="rv-it-bar"><span class="wr-prog ${state === 'ok' ? 'ok' : state === 'over' || state === 'short' ? 'over' : ''}"><span style="${`width:${lp}%`}"></span></span><span class="sub">${fmtN(l.got)} / ${fmtN(l.expected)}</span></div>
              <div class="rv-it-d">${state === 'ok' ? html`<span class="rv-pill ok">✓ match</span>` : state === 'todo' ? html`<span class="rv-pill">not started</span>` : live && l.diff < 0 ? html`<span class="rv-pill">${fmtN(-l.diff)} to go</span>` : html`<span class="rv-pill ${l.diff > 0 ? 'warn' : 'bad'}">${sign(l.diff)}</span>`}</div></div>
              ${(l.pallets || []).length ? html`<div class="rv-pals">${(l.pallets || []).map((p) => html`<span class="rv-pal ${p.loose ? 'loose' : ''}" title="${`${tm(p.at)}${p.by ? ` · ${p.by}` : ''}`}"><i>${p.loose ? 'L' : `#${p.n}`}</i>${p.ctns}${p.photo ? html`<a href="${`${B}/photo/${rc.id}?path=${encodeURIComponent(p.photo.path)}`}" data-preview="${`${B}/photo/${rc.id}?path=${encodeURIComponent(p.photo.path)}`}" data-type="image" data-gallery="${`pal-${l.id}`}"${palCap(p, EN, l)} aria-label="${`Photo of ${p.loose ? 'loose cartons' : `pallet ${p.n}`}`}">📷</a>` : ''}</span>`)}</div>` : ''}
              ${l.note || (l.photos || []).length || (l.inv || []).length || ivs[l.id] ? html`<div class="rv-why">${l.note || ivs[l.id] ? html`<div class="iv-row"><p>${l.note || ''}</p>${ivs[l.id] ? html`<button type="button" class="iv-btn" data-open-dialog="${`iv-${l.id}`}">🔍 Investigate</button>` : ''}</div>` : ''}${(l.photos || []).length ? html`<div class="rv-phs">${ph(l.photos)}</div>` : ''}${(l.inv || []).length ? html`<div class="iv-tags">${['sup', 'mgr', 'team'].map((w) => l.inv.filter((g) => g.to === w).pop()).filter(Boolean).map((g) => html`<span class="${`iv-tag ${g.status}`}" title="${g.mail ? (wm && g.to === 'sup' ? '' : `${g.mail.to} · ${g.mail.subject}`) : g.text || ''}">${IV.tag(g)}</span>`)}</div>` : ''}</div>` : ''}${ivDlg(l)}</div>`; })}
          ${rc.report?.note ? html`<p class="rv-note"><b>Note from the warehouse:</b> ${rc.report.note}</p>` : ''}
        </section>
        ${history(rc)}
      </div>
      <aside class="rv-side">
        <section class="card"><h2 class="sec">Arrival</h2>
          <dl class="rv-dl"><dt>Arrived</dt><dd>${rc.arrival?.time || tm(rc.arrival?.at || rc.started_at)} · ${sh(rc.started_at)}</dd><dt>Seal</dt><dd>${rc.seal_no || '—'}${es ? html` ${rc.seal_off ? html`<span class="cp-tag bad">≠ ${es}</span>` : rc.seal_no ? html`<span class="cp-tag ok">matches</span>` : html`<span class="sub">expected ${es}</span>`}` : ''}</dd><dt>Received by</dt><dd>${rc.started_by || '—'}</dd></dl>
          ${arrPhotos(rc, req, { size: 'rv', back: `${A}/${rc.id}` })}</section>
        <section class="card"><h2 class="sec">Documents</h2><div class="rv-docs">${WH.DOCS.map(([k, sh2]) => html`<span class="wr-doc ${x.docs[k].length ? 'ok' : ''}" title="${`${k}: ${WH.DOC_INFO[k]}`}">${x.docs[k].length ? '✓ ' : ''}${sh2}</span>`)}</div>
          ${x.docs['Warehouse receipt'].length ? html`<p class="sub rv-rep">Receiving report: <a href="${wm ? `/admin/whm/${r.c.id}/f/del/x/${x.docs['Warehouse receipt'].slice(-1)[0].i}` : `/admin/orders/shipments/${r.id}/file/${x.docs['Warehouse receipt'].slice(-1)[0].i}?inline=1`}" target="_blank" rel="noopener">${x.docs['Warehouse receipt'].slice(-1)[0].name}</a></p>` : html`<p class="sub rv-rep">The receiving report is filed as the warehouse receipt when the count is submitted.</p>`}</section>
      </aside></div>` }));
  }));
  function dur(a, b) { const m = Math.max(0, Math.round((Date.parse(b || new Date().toISOString()) - Date.parse(a)) / 60000)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; }
  // History: the main steps; every pallet record (and removal) in a closed sub-block, newest first
  function history(rc) {
    const s = RV.summary(rc);
    const recs = [...s.lines.flatMap((l) => (l.pallets || []).map((p) => ({ at: p.at, by: p.by, add: true, l, p }))), ...(rc.log || []).filter((g) => g.type === 'pallet').map((g) => ({ at: g.at, by: g.by, text: g.text }))]
      .filter((x) => x.at).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const main = (rc.log || []).filter((g) => g.type !== 'pallet');
    const first = recs.length ? recs[recs.length - 1].at : null; const last = recs.length ? recs[0].at : null;
    const li = (g) => html`<li><span class="rv-t">${sh(g.at)} ${tm(g.at)}</span>${g.text}${g.by ? html` <span class="sub">— ${g.by}</span>` : ''}</li>`;
    return html`<section class="card"><h2 class="sec">History</h2><ul class="plain small rv-hist">
      ${[...main].reverse().slice(0, -1).map(li)}
      ${recs.length ? html`<li class="rv-sub"><details><summary><span class="rv-t">${tm(first)} – ${tm(last)}</span><b>${recs.filter((x) => x.add).length} pallet record${recs.filter((x) => x.add).length === 1 ? '' : 's'}</b> <span class="sub">${fmtN(s.got)} cartons · ${dur(first, last)}${recs.some((x) => !x.add) ? ` · ${recs.filter((x) => !x.add).length} removed` : ''}</span></summary>
        <table class="rv-pt"><tbody>${recs.map((x) => html`<tr class="${x.add ? '' : 'rm'}"><td class="rv-t">${tm(x.at)}</td>${x.add ? html`<td><b>${x.l.sku || x.l.name}</b></td><td>${x.p.loose ? 'Loose' : `P${x.p.n}`}</td><td class="r"><b>${x.p.ctns}</b> ctns</td><td>${x.p.photo ? html`<a href="${`${B}/photo/${rc.id}?path=${encodeURIComponent(x.p.photo.path)}`}" data-preview="${`${B}/photo/${rc.id}?path=${encodeURIComponent(x.p.photo.path)}`}" data-type="image" data-gallery="hist"${palCap(x.p, EN, x.l)}>photo</a>` : ''}</td>` : html`<td colspan="4">${x.text}</td>`}<td class="sub">${x.by || ''}</td></tr>`)}</tbody></table></details></li>` : ''}
      ${[...main].slice(0, 1).map(li)}</ul></section>`;
  }

  router.post(`${A}/:rid/reset`, G(async (req, res) => {
    if (!ST.can(req.staff?.role || ST.current()?.role, 'delete')) throw new HttpError(403, 'Only an Admin can reset unloading');
    const rc = await db.get('wh_receipts', req.params.rid).catch(() => null); if (!rc) throw new HttpError(404, 'Receiving not found');
    try { await RV.reset(db, rc); } catch (e) { flash(res, 'warn', e.message); return res.redirect(`${A}/${rc.id}`); }
    flash(res, 'ok', `Unloading of ${rc.title || 'the container'} reset — the warehouse can start again`); res.redirect('/admin/warehouse');
  }));
  router.post(`${A}/:rid/inv/:lid`, G(async (req, res) => {
    if (L.allowed(req)) throw new HttpError(403, 'The office or the warehouse manager sends these');
    const rc = await db.get('wh_receipts', req.params.rid).catch(() => null); if (!rc) throw new HttpError(404, 'Receiving not found');
    const { fields: f } = await parseForm(req);
    if (f.to === 'sup' && ST.isWhMgr(req.staff?.role)) throw new HttpError(403, 'The office emails the supplier');
    const x = await rowOf(rc.container_id).catch(() => null);
    try { const k = await IV.context(db, rc, x, req.params.lid);
      await IV.send(db, config, rc, k, { to: f.to, mailTo: f.mail_to, cc: f.cc, subject: f.subject, body: f.body, by: by(req) });
      flash(res, 'ok', f.to === 'team' ? 'Sent to the warehouse team — they see it in the Receiving app' : `Email sent to the ${f.to === 'sup' ? 'supplier' : 'warehouse manager + lead'}`); }
    catch (e) { flash(res, 'warn', e.message); }
    res.redirect(`${A}/${rc.id}`);
  }));
  router.post(`${B}/inv/:rid/:lid/:i`, G(async (req, res) => {
    const T = Tq(req); const rc = await db.get('wh_receipts', req.params.rid).catch(() => null); if (!rc) throw new HttpError(404, 'Receiving not found');
    const { fields: f } = await parseForm(req);
    try { await IV.answer(db, rc, req.params.lid, Number(req.params.i), { ans: f.ans, note: f.note, by: by(req) }); flash(res, 'ok', f.ans === 'found' ? T('Thanks — the office is told the cartons were found') : T('Thanks — the office is told')); }
    catch (e) { flash(res, 'warn', T.err ? T.err(e.message) : e.message); }
    res.redirect(B);
  }));
  router.post(`${A}/:rid/reopen`, G(async (req, res) => {
    const rc = await db.get('wh_receipts', req.params.rid); await RV.reopen(db, rc, by(req)); flash(res, 'ok', 'Sent back — the warehouse can recount'); res.redirect(`${A}/${rc.id}`);
  }));
  router.post(`${A}/:rid/delivered`, G(async (req, res) => {
    const rc = await db.get('wh_receipts', req.params.rid); if (rc.status !== 'submitted') throw new HttpError(400, 'Nothing to review');
    const x = await rowOf(rc.container_id); const s = RV.summary(rc);
    // the same as "Delivered" on the shipment page, with the warehouse count
    const day = String(rc.submitted_at || '').slice(0, 10) || PL.today();
    const received = x.r.lines.map((l) => { const c = s.lines.find((y) => String(y.id) === String(l.id)); const shipped = Number(l.cartons ?? l.qty) || 0;
      return { line_id: l.id, po: l.po, sku: l.sku || null, product: l.product || null, supplier_id: l.supplier_id, shipped, received: c ? c.got : shipped }; });
    await db.update('plan_containers', { id: x.r.c.id }, { delivered_at: day, received, delivered_by: by(req), delivery_note: rc.report?.note || null, updated_at: new Date().toISOString() });
    for (const y of received) await db.update('plan_orders', { id: y.line_id }, { shipped: true, received_at: day, received_qty: y.received, updated_at: new Date().toISOString() }).catch(() => null);
    const short = received.filter((y) => y.received < y.shipped); const bySup = {}; for (const y of short) (bySup[y.supplier_id] ||= []).push(y);
    for (const [sid, ys] of Object.entries(bySup)) await db.insert('supplier_activities', { supplier_id: sid, activity_date: day, type: 'Note', summary: `Shortage on delivery (${x.r.title}): ${ys.map((y) => `PO ${y.po}${y.sku ? ` ${y.sku}` : ''} −${y.shipped - y.received} ctns`).join('; ')}`, created_at: new Date().toISOString() }).catch(() => null);
    await RV.reviewed(db, rc, by(req));
    flash(res, 'ok', short.length ? `Delivered — ${short.length} line${short.length > 1 ? 's' : ''} short, noted on the supplier` : 'Delivered — received in full'); res.redirect(`${A}/${rc.id}`);
  }));
};
