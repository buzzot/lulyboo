'use strict';
// Warehouse receiving — phone / tablet screens for the warehouse team (role "warehouse"), and the admin review.
//   GET  /admin/wh                               deliveries: today, coming up, being unloaded
//   GET  /admin/wh/:cid                          one container: Arrival photos → Unload (items) → Check & submit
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

const B = '/admin/wh';
const sh = (d) => (d ? PL.short(String(d).slice(0, 10)) : '—');
const wk = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }) : '');
const fmtN = (n) => Number(n || 0).toLocaleString('en-US');
const by = (req) => req.staff?.name || 'Warehouse';
const flat = (v) => [].concat(v || []).flat().filter((f) => f && f.buffer && f.buffer.length);

module.exports = function receivingRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const wpage = (req, res, { title, body, back = '', wide = false }) => res.html(page({ title, req, nav: adminNav('wh'), flash: takeFlash(req, res), wide,
    body: html`<div class="wr ${wide ? 'wr-wide' : ''}">${back ? html`<a class="wr-back" href="${back}"><span aria-hidden="true">‹</span> Back</a>` : ''}${body}</div>` }));
  const tm = (v) => (v ? new Date(v).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }) : '');
  const stamp = (v) => (v ? new Date(v).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/, (\d{4}),/, ', $1 ·') : '');
  const palCap = (p) => raw(` data-cap="${html`${p.loose ? 'Loose' : `Pallet #${p.n}`} · ${fmtN(p.ctns)} carton${Number(p.ctns) === 1 ? '' : 's'}`}" data-cap-sub="${html`${stamp(p.at)}`}"`);
  const expSeal = (c) => String(c.fwd?.seal_no || c.seal_no || '').trim();

  async function rowOf(cid) {
    const rows = await WH.board(db); const x = rows.find((y) => y.r.c.id === cid);
    if (!x) throw new HttpError(404, 'Container not found');
    return x;
  }
  const docChips = (x) => html`<span class="wr-docs">${WH.DOCS.map(([k, s]) => html`<span class="wr-doc ${x.docs[k].length ? 'ok' : ''}" title="${`${k}: ${WH.DOC_INFO[k]}`}">${x.docs[k].length ? '✓ ' : ''}${s}</span>`)}</span>`;
  const snap = (name, label, sub, multiple = true, req = false) => html`<label class="wr-snap" data-snap ${req ? raw('data-snap-req') : ''}><input type="file" name="${name}" accept="image/*" capture="environment" ${multiple ? raw('multiple') : ''}><span class="wr-cam" aria-hidden="true">📷</span><b>${label}</b><span class="sub">${sub}</span><span class="wr-thumbs" data-snap-thumbs></span>${multiple ? html`<span class="wr-more" data-snap-more hidden>+ Tap to add more</span>` : ''}</label>`;
  const photo = (rid, f, cls = '', gal = 'rc') => (f ? html`<a class="wr-ph ${cls}" href="${`${B}/photo/${rid}?path=${encodeURIComponent(f.path)}`}" data-preview="${`${B}/photo/${rid}?path=${encodeURIComponent(f.path)}`}" data-type="image" data-gallery="${gal}" aria-label="${`View ${f.name || 'photo'}`}"><img src="${`${B}/photo/${rid}?path=${encodeURIComponent(f.path)}`}" alt="${f.name}" loading="lazy"></a>` : '');

  // Arrival photos stay editable after unloading starts: "+" tile per kind (tap = camera, or drop / paste), × for an Admin
  const ARRK = [['container', 'Container', 'number, seal, doors'], ['papers', "Driver's papers", 'filed as POD']];
  function arrPhotos(rc, req, { size = '', back = '' } = {}) {
    const open = rc.status !== 'reviewed'; const admin = ST.can(req.staff?.role || ST.current()?.role, 'delete');
    return html`<div class="ap">${ARRK.map(([k, label, sub]) => { const list = rc.arrival?.[k] || [];
      return html`<div class="ap-k"><div class="ap-h">${label} <span class="sub">${sub}</span>${list.length ? html`<span class="ap-n">${list.length}</span>` : ''}</div><div class="ap-row">
        ${list.map((f) => html`<span class="ap-ph ${size}">${photo(rc.id, f, size, `arr-${k}`)}${admin && open && list.length > 1 ? html`<form method="post" action="${`${B}/${rc.container_id}/arrival/remove`}" data-confirm="Delete this photo? This cannot be undone."><input type="hidden" name="path" value="${f.path}"><input type="hidden" name="back" value="${back}"><button class="ap-x" aria-label="Delete photo" title="Delete photo">×</button></form>` : ''}${f.late ? html`<i class="ap-late" title="${`Added later${f.by ? ` by ${f.by}` : ''}`}">+</i>` : ''}</span>`)}
        ${open ? html`<form method="post" action="${`${B}/${rc.container_id}/arrival`}" enctype="multipart/form-data" class="ap-addf"><input type="hidden" name="kind" value="${k}"><input type="hidden" name="back" value="${back}">
          <label class="ap-add ${size}" data-ap-drop tabindex="0" title="${`Add ${label.toLowerCase()} photos — tap for the camera, or drop / paste`}"><input type="file" name="photos" accept="image/*" capture="environment" multiple><span aria-hidden="true">+</span><em>Add</em></label></form>` : ''}
      </div></div>`; })}</div>`;
  }

  // ── list ───────────────────────────────────────────────────────────────────
  router.get(B, G(async (req, res) => {
    const today = WH.laNow().day; const rows = await WH.board(db, today); const rcs = await RV.all(db);
    const rcOf = (x) => rcs.find((r) => r.container_id === x.r.c.id) || null;
    const open = rows.filter((x) => !x.r.delivered);
    const busy = open.filter((x) => rcOf(x)?.status === 'unloading');
    const sched = open.filter((x) => !busy.includes(x) && x.d.date && rcOf(x)?.status !== 'submitted').sort((a, b) => `${a.d.date}${a.d.time || ''}`.localeCompare(`${b.d.date}${b.d.time || ''}`));
    const sent = rows.filter((x) => ['submitted', 'reviewed'].includes(rcOf(x)?.status)).slice(0, 8);
    const card = (x) => { const rc = rcOf(x); const s = rc ? RV.summary(rc) : null; const isToday = x.d.date === today;
      return html`<a class="wr-card ${isToday ? 'today' : ''} ${rc?.status || ''}" href="${`${B}/${x.r.c.id}`}">
        <div class="wr-when"><b>${isToday ? 'Today' : x.d.date === PL.addDays(today, 1) ? 'Tomorrow' : wk(x.d.date)}</b>${!isToday && x.d.date !== PL.addDays(today, 1) ? html`<span>${sh(x.d.date)}</span>` : ''}${x.d.time ? html`<span>${x.d.time}</span>` : ''}</div>
        <div class="wr-main"><div class="wr-ttl"><b>${x.r.c.container_no || x.r.c.name || x.r.title}</b><span class="sub">${[x.r.c.box, x.r.c.container_no ? x.r.c.name : ''].filter(Boolean).join(' · ')}</span></div>
          <div class="wr-meta"><span><b>${fmtN(x.r.cartons)}</b> ctns</span><span>${x.r.lines.length} item${x.r.lines.length === 1 ? '' : 's'}</span>${docChips(x)}</div>
          ${s ? html`<div class="wr-prog"><span style="${`width:${Math.min(100, s.expected ? Math.round((s.got / s.expected) * 100) : 0)}%`}"></span></div><div class="wr-pt">${rc.status === 'unloading' ? `Unloading · ${fmtN(s.got)} of ${fmtN(s.expected)} cartons · ${s.pallets} pallet${s.pallets === 1 ? '' : 's'}` : rc.status === 'submitted' ? 'Submitted — waiting for review' : 'Done'}</div>` : ''}</div>
        <span class="wr-go">${rc?.status === 'unloading' ? 'Continue' : rc ? 'View' : 'Receive'}</span></a>`; };
    const wkEnd = PL.addDays(today, 6); const inWk = sched.filter((x) => x.d.date <= wkEnd);
    const kpi = (n, l, sub, cls = '') => html`<div class="wr-k ${cls}"><b>${n}</b><span>${l}</span>${sub ? html`<em>${sub}</em>` : ''}</div>`;
    const tdy = sched.filter((x) => x.d.date === today); const tmr = sched.filter((x) => x.d.date === PL.addDays(today, 1));
    wpage(req, res, { title: 'Receiving', wide: true, body: html`
      <div class="wr-head"><h1>Receiving</h1><span class="sub">${wk(today)} ${sh(today)}</span></div>
      <div class="wr-kpis">${kpi(busy.length, 'Unloading now', busy.length ? `${fmtN(busy.reduce((a, x) => a + RV.summary(rcOf(x)).got, 0))} ctns counted` : '', busy.length ? 'amb' : '')}${kpi(tdy.length, 'Today', tdy.map((x) => x.d.time).filter(Boolean).join(' · ') || (tdy.length ? '' : 'no delivery'), tdy.length ? 'red' : '')}${kpi(tmr.length, 'Tomorrow', tmr.map((x) => x.d.time).filter(Boolean).join(' · '))}${kpi(inWk.length, 'Next 7 days', `${fmtN(inWk.reduce((a, x) => a + x.r.cartons, 0))} cartons`)}</div>
      ${busy.length ? html`<h2 class="wr-sec">Unloading now</h2><div class="wr-cards">${busy.map(card)}</div>` : ''}
      <h2 class="wr-sec">Deliveries</h2>
      ${sched.length ? html`<div class="wr-cards">${sched.map(card)}</div>` : html`<p class="wr-empty">No deliveries booked yet.</p>`}
      ${sent.length ? html`<h2 class="wr-sec">Sent for review</h2><div class="wr-cards">${sent.map(card)}</div>` : ''}` });
  }));

  // ── one container ─────────────────────────────────────────────────────────
  router.get(`${B}/:cid`, G(async (req, res) => {
    const x = await rowOf(req.params.cid); const rc = await RV.forContainer(db, x.r.c.id);
    const head = html`<div class="wr-chead"><div><h1>${x.r.c.container_no || x.r.c.name || x.r.title}</h1><div class="sub">${[x.r.c.box, x.r.c.container_no ? x.r.c.name : '', x.d.date ? `${wk(x.d.date)} ${sh(x.d.date)}${x.d.time ? ` ${x.d.time}` : ''}` : ''].filter(Boolean).join(' · ')}</div></div>${docChips(x)}</div>`;
    if (!rc) {
      const es = expSeal(x.r.c); const nowT = new Date().toLocaleTimeString('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' });
      return wpage(req, res, { title: 'Receive', back: B, wide: true, body: html`${head}
        <ol class="wr-steps"><li class="on">Arrival photos</li><li>Unload &amp; count</li><li>Check &amp; submit</li></ol>
        <form method="post" action="${`${B}/${x.r.c.id}/start`}" enctype="multipart/form-data" class="wr-form wr-arr" data-busy>
          <div class="wr-arr-ph">${snap('container', 'Container', 'Doors closed: number + seal. Then doors open. At least 1.', true, true)}
          ${snap('papers', "Driver's papers", 'Delivery receipt / DO — every page. At least 1.', true, true)}</div>
          <div class="wr-arr-side">
            <div class="wr-check"><b>Before you sign the driver's receipt</b><ul>
              <li>Container number is <b>${x.r.c.container_no || '—'}</b></li>
              <li>Seal is intact${es ? html` and reads <b>${es}</b>` : ''}</li>
              <li>No damage to the doors or cargo you can see — photograph anything</li>
              <li>Write the arrival time on their receipt</li></ul></div>
            <div class="wr-g2"><label class="wr-fld"><span class="wr-fl">Seal number <span class="sub">${es ? `should be ${es}` : 'optional'}</span></span><input name="seal" autocomplete="off" placeholder="${es || 'e.g. HLK5526695'}"></label>
            <label class="wr-fld"><span class="wr-fl">Arrived at</span><input name="arrived" type="time" value="${nowT}"></label></div>
            <div class="wr-expect"><b>${fmtN(x.r.cartons)} cartons</b> on the packing list · ${x.r.lines.length} item${x.r.lines.length === 1 ? '' : 's'}</div>
            <p class="wr-need" data-snap-need role="status"></p><button class="btn wr-big" data-snap-go>Start unloading</button></div></form>` });
    }
    const s = RV.summary(rc);
    if (rc.status !== 'unloading') {
      return wpage(req, res, { title: 'Received', back: B, body: html`${head}
        <div class="wr-done ${s.diffs.length ? 'diff' : ''}"><b>${rc.status === 'reviewed' ? 'Done — reviewed' : 'Submitted'}</b><span>${fmtN(s.got)} of ${fmtN(s.expected)} cartons · ${s.pallets} pallets${s.diffs.length ? ` · ${s.diffs.length} item${s.diffs.length > 1 ? 's' : ''} different` : ' · all match'}</span><span class="sub">${sh(rc.submitted_at)} by ${rc.submitted_by || ''}</span></div>
        ${lineList(rc, s, x.r.c.id, false)}` });
    }
    wpage(req, res, { title: 'Unloading', back: B, wide: true, body: html`${head}
      <ol class="wr-steps"><li class="ok">Arrival photos</li><li class="on">Unload &amp; count</li><li>Check &amp; submit</li></ol>
      <div class="wr-mob">
        <div class="wr-tot"><div><b>${fmtN(s.got)}</b><span>of ${fmtN(s.expected)} cartons</span></div><div><b>${s.pallets}</b><span>pallets</span></div><div><b>${s.started}/${s.lines.length}</b><span>items started</span></div></div>
        ${lineList(rc, s, x.r.c.id, true)}
        <details class="wr-arrm"><summary>Arrival photos <span class="sub">${(rc.arrival?.container || []).length + (rc.arrival?.papers || []).length} · add more</span></summary>${arrPhotos(rc, req, { back: `${B}/${x.r.c.id}` })}</details>
        <div class="wr-sticky"><a class="btn wr-big" href="${`${B}/${x.r.c.id}/check`}">Finished unloading — check</a></div></div>
      ${board(rc, s, x, req)}` });
  }));
  function lineList(rc, s, cid, live) {
    return html`<div class="wr-items">${s.lines.map((l) => {
      const pct = l.expected ? Math.min(100, Math.round((l.got / l.expected) * 100)) : 0; const st = !l.got ? '' : l.diff === 0 ? 'ok' : l.diff > 0 ? 'over' : 'part';
      const inner = html`<div class="wr-it-t"><b>${l.sku || l.name}</b>${l.sku ? html`<span>${l.name}</span>` : ''}<span class="sub">PO ${l.po}</span></div>
        <div class="wr-it-n"><b>${fmtN(l.got)}</b><span>/ ${fmtN(l.expected)}</span></div>
        <div class="wr-it-p"><span class="wr-prog sm ${st}"><span style="${`width:${pct}%`}"></span></span><span class="sub">${(l.pallets || []).filter((p) => !p.loose).length} pallet${(l.pallets || []).filter((p) => !p.loose).length === 1 ? '' : 's'}${(l.pallets || []).some((p) => p.loose) ? ' + loose' : ''}${!live && l.diff ? html` · <b class="${l.diff > 0 ? 'wr-over' : 'wr-short'}">${l.diff > 0 ? '+' : ''}${l.diff}</b>` : ''}</span></div>`;
      return live ? html`<a class="wr-it ${st}" href="${`${B}/${cid}/item/${l.id}`}">${inner}<span class="wr-chev" aria-hidden="true">›</span></a>` : html`<div class="wr-it ${st}">${inner}</div>`;
    })}</div>`;
  }

  // Desktop / tablet: the tally sheet — one row per item, a box per pallet, total; type a number + Enter to add a pallet
  function board(rc, s, x, req) {
    const cid = x.r.c.id; const pct = s.expected ? Math.min(100, Math.round((s.got / s.expected) * 100)) : 0;
    return html`<div class="wr-desk"><div class="wb-main"><div class="wb-t" role="table" aria-label="Tally sheet">
      <div class="wb-r wb-hd" role="row"><span>Item</span><span>Pallets <span class="sub">— type the cartons, Enter</span></span><span class="r">Counted</span><span class="r">List</span><span class="r">Diff</span></div>
      ${s.lines.map((l, k) => { const st = !l.got ? '' : l.diff === 0 ? 'ok' : l.diff > 0 ? 'over' : 'part'; const lp = l.expected ? Math.min(100, Math.round((l.got / l.expected) * 100)) : 0;
        const last = [...(l.pallets || [])].reverse().find((p) => !p.loose)?.ctns || '';
        return html`<div class="wb-r ${st}" role="row" id="${`l-${l.id}`}">
        <a class="wb-it" href="${`${B}/${cid}/item/${l.id}`}"><b>${l.sku || l.name}</b>${l.sku ? html`<span>${l.name}</span>` : ''}<span class="sub">PO ${l.po}</span></a>
        <div class="wb-ps">${(l.pallets || []).map((p, i) => html`<form method="post" action="${`${B}/${cid}/item/${l.id}/pallet/${i}/remove?back=board`}" class="wb-p ${p.loose ? 'loose' : ''}" data-confirm="${`Remove ${p.loose ? 'the loose cartons' : `pallet ${p.n}`} (${p.ctns})?`}"><span class="wb-pn">${p.loose ? 'L' : `#${p.n}`}</span><b>${p.ctns}</b>${p.photo ? html`<span class="wb-cam" title="photo">●</span>` : ''}<button aria-label="${`Remove ${p.loose ? 'loose' : `pallet ${p.n}`}`}" title="Remove">×</button></form>`)}
          <form method="post" action="${`${B}/${cid}/item/${l.id}/pallet?back=board`}" class="wb-add" enctype="multipart/form-data"><input name="ctns" type="number" inputmode="numeric" min="1" max="9999" placeholder="${last ? String(last) : 'ctns'}" aria-label="${`Cartons on pallet #${(l.pallets || []).filter((p) => !p.loose).length + 1} of ${l.sku || l.name}`}" data-wb-in="${k}" ${k === 0 && !s.got ? raw('autofocus') : ''}><label class="wb-loose" title="Loose cartons, not on a pallet"><input type="checkbox" name="loose" value="1">loose</label><button class="btn small">+ Pallet #${(l.pallets || []).filter((p) => !p.loose).length + 1}</button></form></div>
        <span class="r wb-n"><b>${fmtN(l.got)}</b><span class="wr-prog sm ${st}"><span style="${`width:${lp}%`}"></span></span></span><span class="r wb-l">${fmtN(l.expected)}</span><span class="r wb-d ${l.diff > 0 ? 'wr-over' : l.diff < 0 && l.got ? 'wr-short' : ''}">${!l.got ? '—' : l.diff === 0 ? '✓' : `${l.diff > 0 ? '+' : ''}${l.diff}`}</span></div>`; })}
      <div class="wb-r wb-ft" role="row"><span>Total</span><span class="sub">${s.pallets} pallet${s.pallets === 1 ? '' : 's'}</span><span class="r"><b>${fmtN(s.got)}</b></span><span class="r">${fmtN(s.expected)}</span><span class="r ${s.got - s.expected ? 'wr-short' : ''}">${s.got - s.expected ? `${s.got - s.expected > 0 ? '+' : ''}${s.got - s.expected}` : '✓'}</span></div>
      </div><p class="sub wb-tip">Tip: type the cartons on a full pallet and press <kbd>Enter</kbd>. Click an item to add a pallet photo. Click × on a box to remove a wrong entry.</p></div>
      <aside class="wb-side">
        <div class="wb-ring" style="${`--p:${pct}`}"><div><b>${pct}%</b><span>${fmtN(s.got)} of ${fmtN(s.expected)}</span></div></div>
        <div class="wb-stats"><div><b>${s.pallets}</b><span>pallets</span></div><div><b>${s.started}/${s.lines.length}</b><span>items started</span></div><div><b>${s.lines.filter((l) => l.got && !l.diff).length}</b><span>match</span></div></div>
        <a class="btn wr-big" href="${`${B}/${cid}/check`}">Finished — check &amp; submit</a>
        <div class="wb-box"><div class="wb-bh">Arrival <span class="sub">${tm(rc.arrival?.at)}${rc.arrival?.time ? ` (arrived ${rc.arrival.time})` : ''}</span></div>
          ${arrPhotos(rc, req, { size: 'sm', back: `${B}/${cid}` })}
          <dl><dt>Seal</dt><dd>${rc.seal_no || '—'}${expSeal(x.r.c) && rc.seal_no && expSeal(x.r.c).replace(/\W/g, '').toUpperCase() !== String(rc.seal_no).replace(/\W/g, '').toUpperCase() ? html` <span class="cp-tag bad">should be ${expSeal(x.r.c)}</span>` : ''}</dd><dt>Started</dt><dd>${tm(rc.started_at)} · ${rc.started_by || ''}</dd></dl></div>
      </aside></div>`;
  }

  router.post(`${B}/:cid/start`, G(async (req, res) => {
    const x = await rowOf(req.params.cid);
    const { fields: f, files } = await parseForm(req, { limitBytes: 80 * 1024 * 1024 });
    try { await RV.start(db, { r: x.r, container: flat(files?.container), papers: flat(files?.papers), seal: f.seal, arrived: f.arrived, expectedSeal: expSeal(x.r.c), by: by(req) }); }
    catch (e) { if (RV.isMissing(e)) throw new HttpError(400, 'Run supabase/warehouse-receiving.sql in Supabase first'); flash(res, 'warn', e.message); return res.redirect(`${B}/${x.r.c.id}`); }
    flash(res, 'ok', 'Photos saved — start unloading'); res.redirect(`${B}/${x.r.c.id}`);
  }));

  const backTo = (v, cid) => (/^\/admin\/(wh|warehouse\/receipts)\/[\w-]+(\?[\w=&-]*)?$/.test(String(v || '')) ? String(v) : `${B}/${cid}`);
  router.post(`${B}/:cid/arrival`, G(async (req, res) => {
    const rc = await openRc(req.params.cid);
    const { fields: f, files } = await parseForm(req, { limitBytes: 80 * 1024 * 1024 });
    try { const got = await RV.addArrival(db, rc, { kind: f.kind, files: flat(files?.photos), by: by(req) }); flash(res, 'ok', `${got.length} photo${got.length > 1 ? 's' : ''} added`); }
    catch (e) { flash(res, 'warn', e.message); }
    res.redirect(backTo(f.back, rc.container_id));
  }));
  router.post(`${B}/:cid/arrival/remove`, G(async (req, res) => {
    if (!ST.can(req.staff?.role || ST.current()?.role, 'delete')) throw new HttpError(403, 'Only an Admin can delete photos');
    const rc = await openRc(req.params.cid); const { fields: f } = await parseForm(req);
    try { await RV.removeArrival(db, rc, { path: String(f.path || ''), by: by(req) }); flash(res, 'ok', 'Photo deleted'); } catch (e) { flash(res, 'warn', e.message); }
    res.redirect(backTo(f.back, rc.container_id));
  }));

  // ── one item: pallets ─────────────────────────────────────────────────────
  async function openRc(cid) { const rc = await RV.forContainer(db, cid); if (!rc) throw new HttpError(404, 'Receiving not started'); return rc; }
  router.get(`${B}/:cid/item/:line`, G(async (req, res) => {
    const x = await rowOf(req.params.cid); const rc = await openRc(x.r.c.id);
    const l = RV.summary(rc).lines.find((y) => String(y.id) === req.params.line); if (!l) throw new HttpError(404, 'Item not found');
    const last = [...(l.pallets || [])].reverse().find((p) => !p.loose)?.ctns || null;
    const left = Math.max(0, l.expected - l.got);
    const nextN = (l.pallets || []).filter((p) => !p.loose).length + 1;
    const live = rc.status === 'unloading';
    wpage(req, res, { title: l.sku || l.name, back: `${B}/${x.r.c.id}`, body: html`
      <div class="wr-ihead"><span class="sub">${x.r.c.container_no || x.r.title} · PO ${l.po}</span><h1>${l.sku || l.name}</h1>${l.sku ? html`<div class="wr-sub">${l.name}</div>` : ''}</div>
      <div class="wr-tot"><div class="${l.got === l.expected && l.got ? 'ok' : ''}"><b>${fmtN(l.got)}</b><span>counted</span></div><div><b>${fmtN(l.expected)}</b><span>packing list</span></div><div class="${l.got > l.expected ? 'over' : ''}"><b>${l.got > l.expected ? `+${fmtN(l.got - l.expected)}` : fmtN(left)}</b><span>${l.got > l.expected ? 'over' : 'to go'}</span></div></div>
      <div class="wr-pals">${(l.pallets || []).length ? (l.pallets || []).map((p, i) => html`<div class="wr-pal"><span class="wr-pn">${p.loose ? 'Loose' : `#${p.n}`}</span><b>${fmtN(p.ctns)} ctns</b>${photo(rc.id, p.photo, 'sm')}<span class="sub">${p.at ? new Date(p.at).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }) : ''}</span>
        ${live ? html`<form method="post" action="${`${B}/${x.r.c.id}/item/${l.id}/pallet/${i}/remove`}" data-confirm="${`Remove ${p.loose ? 'these loose cartons' : `pallet ${p.n}`} (${p.ctns} ctns)?`}"><button class="icon-btn" aria-label="Remove">×</button></form>` : ''}</div>`) : html`<p class="wr-empty">No pallets yet. Tap <b>+ Pallet</b> when the first pallet is full.</p>`}</div>
      ${live ? html`<div class="wr-sticky wr-two"><button type="button" class="btn ghost wr-big" data-open-dialog="wr-loose">+ Loose cartons</button><button type="button" class="btn wr-big" data-open-dialog="wr-pal">+ Pallet #${nextN}</button></div>
        ${[['wr-pal', `Pallet #${nextN}`, false], ['wr-loose', 'Loose cartons', true]].map(([id, t, loose]) => html`<dialog id="${id}" class="rp-modal wr-sheet" aria-labelledby="${`${id}-t`}"><form method="post" action="${`${B}/${x.r.c.id}/item/${l.id}/pallet`}" enctype="multipart/form-data" data-busy>
          <div class="rp-top"><h2 id="${`${id}-t`}">${t}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
          <label class="wr-fld">Cartons ${loose ? 'not on a pallet' : 'on this pallet'}<input name="ctns" type="number" inputmode="numeric" min="1" max="9999" required class="wr-num" value="${loose ? '' : last || ''}" data-wr-num></label>
          ${!loose && last ? html`<div class="wr-quick">${[...new Set([last, left].filter((v) => v > 0))].map((v) => html`<button type="button" class="wr-chip" data-wr-set="${v}">${v}${v === left && v !== last ? ' (all left)' : ''}</button>`)}</div>` : ''}
          ${loose ? html`<input type="hidden" name="loose" value="1">` : snap('photo', 'Photo of the pallet', 'optional', false)}
          <button class="btn wr-big">Save</button></form></dialog>`)}` : ''}` });
  }));
  router.post(`${B}/:cid/item/:line/pallet`, G(async (req, res) => {
    const x = await rowOf(req.params.cid); const rc = await openRc(x.r.c.id);
    const { fields: f, files } = await parseForm(req, { limitBytes: 30 * 1024 * 1024 });
    try { await RV.addPallet(db, rc, req.params.line, { ctns: f.ctns, loose: f.loose === '1', photo: flat(files?.photo), by: by(req) }); if (req.query?.back !== 'board') flash(res, 'ok', f.loose === '1' ? `${f.ctns} loose cartons added` : `Pallet saved — ${f.ctns} cartons`); }
    catch (e) { flash(res, 'warn', e.message); }
    res.redirect(req.query?.back === 'board' ? `${B}/${x.r.c.id}?l=${req.params.line}#l-${req.params.line}` : `${B}/${x.r.c.id}/item/${req.params.line}`);
  }));
  router.post(`${B}/:cid/item/:line/pallet/:i/remove`, G(async (req, res) => {
    const x = await rowOf(req.params.cid); const rc = await openRc(x.r.c.id);
    try { await RV.removePallet(db, rc, req.params.line, req.params.i, by(req)); flash(res, 'ok', 'Removed'); } catch (e) { flash(res, 'warn', e.message); }
    res.redirect(req.query?.back === 'board' ? `${B}/${x.r.c.id}?l=${req.params.line}#l-${req.params.line}` : `${B}/${x.r.c.id}/item/${req.params.line}`);
  }));

  // ── check & submit ────────────────────────────────────────────────────────
  router.get(`${B}/:cid/check`, G(async (req, res) => {
    const x = await rowOf(req.params.cid); const rc = await openRc(x.r.c.id); const s = RV.summary(rc);
    if (rc.status !== 'unloading') return res.redirect(`${B}/${x.r.c.id}`);
    wpage(req, res, { title: 'Check', back: `${B}/${x.r.c.id}`, body: html`
      <div class="wr-ihead"><span class="sub">${x.r.c.container_no || x.r.title}</span><h1>Check the count</h1></div>
      <ol class="wr-steps"><li class="ok">Arrival photos</li><li class="ok">Unload &amp; count</li><li class="on">Check &amp; submit</li></ol>
      <div class="wr-done ${s.diffs.length ? 'diff' : 'match'}"><b>${s.diffs.length ? `${s.diffs.length} item${s.diffs.length > 1 ? 's' : ''} different from the packing list` : 'Everything matches the packing list'}</b><span>${fmtN(s.got)} of ${fmtN(s.expected)} cartons · ${s.pallets} pallets</span></div>
      <form method="post" action="${`${B}/${x.r.c.id}/submit`}" enctype="multipart/form-data" class="wr-form" data-busy>
        <div class="wr-cmp">${s.lines.map((l) => html`<div class="wr-cr ${l.diff ? (l.diff > 0 ? 'over' : 'short') : 'ok'}">
          <div class="wr-cr-h"><div class="wr-it-t"><b>${l.sku || l.name}</b>${l.sku ? html`<span>${l.name}</span>` : ''}<span class="sub">PO ${l.po}</span></div>
            <div class="wr-cr-n"><span><span class="sub">list</span>${fmtN(l.expected)}</span><span><span class="sub">counted</span><b>${fmtN(l.got)}</b></span><span class="wr-d">${l.diff ? `${l.diff > 0 ? '+' : ''}${l.diff}` : '✓'}</span></div></div>
          ${l.diff ? html`<div class="wr-cr-b"><label class="wr-fld">What happened? <span class="sub">required</span><textarea name="${`note_${l.id}`}" rows="2" required placeholder="${l.diff < 0 ? 'e.g. 4 cartons missing, 2 crushed (counted)' : 'e.g. 6 extra cartons, not on the packing list'}"></textarea></label>${snap(`photo_${l.id}`, 'Photos', 'labels, damage, the pallet')}</div>` : ''}</div>`)}</div>
        <label class="wr-fld">Note <span class="sub">optional</span><textarea name="note" rows="2" placeholder="Anything else about this container"></textarea></label>
        <button class="btn wr-big">${s.diffs.length ? 'Submit with differences' : 'Submit — all match'}</button>
        <a class="wr-alt" href="${`${B}/${x.r.c.id}`}">Keep counting</a></form>` });
  }));
  router.post(`${B}/:cid/submit`, G(async (req, res) => {
    const x = await rowOf(req.params.cid); const rc = await openRc(x.r.c.id);
    const { fields: f, files } = await parseForm(req, { limitBytes: 80 * 1024 * 1024 });
    const notes = {}; const photos = {};
    for (const l of rc.lines) { notes[l.id] = f[`note_${l.id}`] || ''; photos[l.id] = flat(files?.[`photo_${l.id}`]); }
    try { await RV.submit(db, { rc, notes, photos, note: f.note, by: by(req), config }); } catch (e) { flash(res, 'warn', e.message); return res.redirect(`${B}/${x.r.c.id}/check`); }
    flash(res, 'ok', 'Submitted — the office will review it'); res.redirect(B);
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
    const live = rc.status === 'unloading'; const wm = req.staff?.role === 'whmanager';
    const pct = s.expected ? Math.min(100, Math.round((s.got / s.expected) * 100)) : 0;
    const match = s.lines.filter((l) => l.got && !l.diff).length;
    const short = s.diffs.filter((l) => l.diff < 0).reduce((a, l) => a + l.diff, 0); const over = s.diffs.filter((l) => l.diff > 0).reduce((a, l) => a + l.diff, 0);
    const st = live ? ['Unloading', 'amb'] : rc.status === 'reviewed' ? ['Delivered', 'ok'] : ['Submitted — to review', 'info'];
    const ph = (list) => (list || []).map((f) => photo(rc.id, f, 'rv'));
    const sign = (n) => `${n > 0 ? '+' : ''}${fmtN(n)}`;
    const es = expSeal(r.c);
    const kpi = (big, label, sub, cls = '') => html`<div class="rv-kp ${cls}"><b>${big}</b><span>${label}</span>${sub ? html`<em>${sub}</em>` : ''}</div>`;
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
      ${!live && s.diffs.length ? html`<div class="rv-alert"><b>${s.diffs.length} item${s.diffs.length > 1 ? 's' : ''} different from the packing list.</b> Check the notes and photos below before you mark it delivered — shortages are noted on the supplier's record.</div>` : ''}
      ${rc.seal_off ? html`<div class="rv-alert bad"><b>Seal number doesn't match.</b> The warehouse read ${rc.seal_no}, the shipping documents say ${es}. Check the container photos.</div>` : ''}
      <div class="rv-grid"><div class="rv-maincol">
        <section class="card rv-items"><div class="rv-sh"><h2 class="sec">Count by item</h2><span class="sub">${s.lines.length} item${s.lines.length === 1 ? '' : 's'} · ${fmtN(s.expected)} cartons on the packing list</span></div>
          ${s.lines.map((l) => { const lp = l.expected ? Math.min(100, Math.round((l.got / l.expected) * 100)) : 0; const state = !l.got ? (live ? 'todo' : 'short') : !l.diff ? 'ok' : l.diff > 0 ? 'over' : live ? 'part' : 'short';
            return html`<div class="rv-it ${state}"><div class="rv-it-h">
              <div class="rv-it-t"><b>${l.sku || l.name}</b><span>${l.sku ? l.name : ''}</span><span class="sub">PO ${l.po}</span></div>
              <div class="rv-it-bar"><span class="wr-prog ${state === 'ok' ? 'ok' : state === 'over' || state === 'short' ? 'over' : ''}"><span style="${`width:${lp}%`}"></span></span><span class="sub">${fmtN(l.got)} / ${fmtN(l.expected)}</span></div>
              <div class="rv-it-d">${state === 'ok' ? html`<span class="rv-pill ok">✓ match</span>` : state === 'todo' ? html`<span class="rv-pill">not started</span>` : live && l.diff < 0 ? html`<span class="rv-pill">${fmtN(-l.diff)} to go</span>` : html`<span class="rv-pill ${l.diff > 0 ? 'warn' : 'bad'}">${sign(l.diff)}</span>`}</div></div>
              ${(l.pallets || []).length ? html`<div class="rv-pals">${(l.pallets || []).map((p) => html`<span class="rv-pal ${p.loose ? 'loose' : ''}" title="${`${tm(p.at)}${p.by ? ` · ${p.by}` : ''}`}"><i>${p.loose ? 'L' : `#${p.n}`}</i>${p.ctns}${p.photo ? html`<a href="${`${B}/photo/${rc.id}?path=${encodeURIComponent(p.photo.path)}`}" data-preview="${`${B}/photo/${rc.id}?path=${encodeURIComponent(p.photo.path)}`}" data-type="image" data-gallery="${`pal-${l.id}`}"${palCap(p)} aria-label="${`Photo of ${p.loose ? 'loose cartons' : `pallet ${p.n}`}`}">📷</a>` : ''}</span>`)}</div>` : ''}
              ${l.note || (l.photos || []).length ? html`<div class="rv-why">${l.note ? html`<p>${l.note}</p>` : ''}${(l.photos || []).length ? html`<div class="rv-phs">${ph(l.photos)}</div>` : ''}</div>` : ''}</div>`; })}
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
        <table class="rv-pt"><tbody>${recs.map((x) => html`<tr class="${x.add ? '' : 'rm'}"><td class="rv-t">${tm(x.at)}</td>${x.add ? html`<td><b>${x.l.sku || x.l.name}</b></td><td>${x.p.loose ? 'Loose' : `P${x.p.n}`}</td><td class="r"><b>${x.p.ctns}</b> ctns</td><td>${x.p.photo ? html`<a href="${`${B}/photo/${rc.id}?path=${encodeURIComponent(x.p.photo.path)}`}" data-preview="${`${B}/photo/${rc.id}?path=${encodeURIComponent(x.p.photo.path)}`}" data-type="image" data-gallery="hist"${palCap(x.p)}>photo</a>` : ''}</td>` : html`<td colspan="4">${x.text}</td>`}<td class="sub">${x.by || ''}</td></tr>`)}</tbody></table></details></li>` : ''}
      ${[...main].slice(0, 1).map(li)}</ul></section>`;
  }

  router.post(`${A}/:rid/reset`, G(async (req, res) => {
    if (!ST.can(req.staff?.role || ST.current()?.role, 'delete')) throw new HttpError(403, 'Only an Admin can reset unloading');
    const rc = await db.get('wh_receipts', req.params.rid).catch(() => null); if (!rc) throw new HttpError(404, 'Receiving not found');
    try { await RV.reset(db, rc); } catch (e) { flash(res, 'warn', e.message); return res.redirect(`${A}/${rc.id}`); }
    flash(res, 'ok', `Unloading of ${rc.title || 'the container'} reset — the warehouse can start again`); res.redirect('/admin/warehouse');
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
