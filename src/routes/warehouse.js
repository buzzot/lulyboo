'use strict';
// Operations → Warehouse: containers from the port to our warehouse (src/warehouse.js).
//   GET  /admin/warehouse                       small dashboard + deliveries + documents to collect + received
//   GET  /admin/warehouse/pallets               pallet forecast: pallets coming in over the next 50 days, by week
//   POST /admin/warehouse/update                paste / drop a trucker or forwarder email → matched to its container
//   POST /admin/warehouse/:id/plan              edit the delivery plan (LFD, appointment, day, time, who receives it)
//   POST /admin/warehouse/:id/confirm           confirm the plan by email (popup)
//   POST /admin/warehouse/:id/files             add delivery order / POD / warehouse receipt
//   POST /admin/warehouse/:id/ask               ask the responsible person to upload what's missing

const { html, raw } = require('../lib/html');
const { parseForm, flash, takeFlash, HttpError } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const ST = require('../staff');
const PL = require('../planning');
const WH = require('../warehouse');
const { ddSel } = require('./logistics-costs');

const BASE = '/admin/warehouse';
const SHP = '/admin/orders/shipments';
const sh = (d) => (d ? PL.short(String(d).slice(0, 10)) : '—');
const wk = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }) : '');

module.exports = function warehouseRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const by = (req) => ST.current()?.name || req.staff?.name || 'admin';

  // the Warehouse manager sees a price-free shipment view and receives on the phone screens
  const isWM = () => ST.isWhMgr(ST.current()?.role);
  const cno = (x) => String(x.r.c.container_no || '').replace(/\s+/g, '').toUpperCase();   // filled by WH.board from all sources
  const fmtC = (n) => (/^[A-Z]{4}\d{7}$/.test(n) ? `${n.slice(0, 4)} ${n.slice(4)}` : n);
  const shpUrl = (x) => (isWM() ? `/admin/whm/${x.r.c.id}` : `${SHP}/${x.r.id}`);
  const fileUrl = (x, i) => (isWM() ? `/admin/whm/${x.r.c.id}/f/del/x/${i}` : `${SHP}/${x.r.id}/file/${i}?inline=1`);
  const whTabs = (on) => html`<nav class="cp-views" aria-label="Warehouse"><a href="${BASE}" class="${on === 'del' ? 'on' : ''}">Deliveries</a><a href="${`${BASE}/pallets`}" class="${on === 'pal' ? 'on' : ''}">Pallet forecast</a></nav>`;

  // ── Pallet forecast: next 50 days, by week (Mon–Sun) ──
  // day = the booked delivery day, else port ETA + 7 days (never before tomorrow); pallets from cartons per pallet (src/pallets.js)
  const PLUS = 7;
  const cnOf = (x) => { const n = String(x.r.c.container_no || '').replace(/\s+/g, '').toUpperCase(); return /^[A-Z]{4}\d{7}$/.test(n) ? `${n.slice(0, 4)} ${n.slice(4)}` : n || x.r.c.name || x.r.title; };
  const forecast = async (days) => {
    const PA = require('../pallets'); const today = WH.laNow().day; const end = PL.addDays(today, days - 1);
    const rows = await WH.board(db, today); const map = PA.bySku(await db.list('products').catch(() => []));
    const mon = (d) => PL.addDays(d, -((new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7));
    const items = [];
    for (const x of rows.filter((y) => !y.r.delivered)) {
      const eta = String(x.r.eta || x.r.c.fwd?.ata || x.r.c.fwd?.eta || '').slice(0, 10);
      let day = x.d.date || null; let est = false;
      if (!day && eta) { day = PL.addDays(eta, PLUS); if (day <= today) day = PL.addDays(today, 1); est = true; }
      if (!day || day < today || day > end) continue;
      const pal = PA.forLines(x.r.lines, null, x.r.c.box, map);
      items.push({ x, day, est, eta, pal, time: x.d.time || '', cn: cnOf(x), box: x.r.c.box || (x.r.kind === 'lcl' ? 'LCL' : ''), ctns: x.r.cartons || x.r.lines.reduce((a, l) => a + (Number(l.cartons) || 0), 0) });
    }
    const weeks = []; for (let w = mon(today); w <= end; w = PL.addDays(w, 7)) weeks.push({ w, xs: items.filter((i) => mon(i.day) === w).sort((a, b) => a.day.localeCompare(b.day)) });
    // pallets going out: open outbound orders by pick-up day (late ones count today); POs of one truck together
    // pallets = routed or built (the larger); none yet → calculated from the items (≈)
    const OB = require('../outbound'); const obAll = (await OB.all(db).catch(() => [])).filter((o) => o.status !== 'shipped');
    const noDate = obAll.filter((o) => !o.pickup_date).length;
    const obs = obAll.filter((o) => o.pickup_date).map((o) => { const sm = OB.summary(o); let n = Math.max(sm.plan.plt || 0, sm.pallets || 0); let est = false;
      if (!n) { n = OB.calc(o).pallets || 0; est = true; } return { o, day: o.pickup_date < today ? today : o.pickup_date, late: o.pickup_date < today, n, est, ctns: sm.plan.ctns || sm.need || 0 }; }).filter((x) => x.day <= end);
    for (const w of weeks) {
      w.pal = w.xs.reduce((a, i) => a + i.pal.pallets, 0); w.ctns = w.xs.reduce((a, i) => a + i.ctns, 0); w.estPal = w.xs.filter((i) => i.est).reduce((a, i) => a + i.pal.pallets, 0);
      const os = obs.filter((x) => mon(x.day) === w.w);
      w.out = OB.trucks(os.map((x) => x.o)).map((g) => { const xs = g.orders.map((o) => os.find((x) => x.o.id === o.id)); const day = xs.map((x) => x.day).sort()[0];
        return { key: g.key, orders: g.orders, day, time: (xs.find((x) => x.day === day)?.o.pickup_time) || '', late: xs.some((x) => x.late), pal: xs.reduce((a, x) => a + x.n, 0), est: xs.some((x) => x.est), estPal: xs.filter((x) => x.est).reduce((a, x) => a + x.n, 0), ctns: xs.reduce((a, x) => a + x.ctns, 0), cust: [...new Set(g.orders.map((o) => o.customer).filter(Boolean))].join(', ') }; })
        .sort((a, b) => a.day.localeCompare(b.day));
      w.outPal = w.out.reduce((a, t) => a + t.pal, 0); w.outEst = w.out.reduce((a, t) => a + t.estPal, 0); w.net = w.pal - w.outPal;
    }
    let run = 0; for (const w of weeks) { run += w.net; w.run = run; }
    return { today, end, items, weeks, noDate };
  };
  router.get(`${BASE}/pallets.pdf`, G(async (req, res) => {
    const f = await forecast(30); const st = req.staff || require('../staff').current();
    const made = new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const buf = require('../pallets').forecastPdf({ from: f.today, to: f.end, weeks: f.weeks, noDate: f.noDate, plusDays: PLUS, made, by: st?.name || '' });
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="Pallet-forecast-${f.today}.pdf"`, 'cache-control': 'private, no-store' }); res.end(buf);
  }));
  router.get(`${BASE}/pallets`, G(async (req, res) => {
    const PA = require('../pallets'); const { today, end, items, weeks, noDate } = await forecast(50);
    const total = weeks.reduce((a, w) => a + w.pal, 0); const totOut = weeks.reduce((a, w) => a + w.outPal, 0); const net = total - totOut;
    const top = weeks.reduce((a, w) => (w.pal + w.outPal > ((a?.pal || 0) + (a?.outPal || 0)) ? w : a), null);
    const maxIn = Math.max(0, ...weeks.map((w) => w.pal)); const maxOut = Math.max(0, ...weeks.map((w) => w.outPal)); const max = Math.max(1, maxIn, maxOut);
    const nTrucks = weeks.reduce((a, w) => a + w.out.length, 0); const nPOs = weeks.reduce((a, w) => a + w.out.reduce((b, t) => b + t.orders.length, 0), 0);
    const sg = (v) => (v > 0 ? `+${v}` : String(v)); const sgc = (v) => (v > 0 ? 'p' : v < 0 ? 'm' : '');
    const H = 150; const hIn = Math.round((H * maxIn) / max); const hOut = Math.round((H * maxOut) / max);
    const defs = items.filter((i) => i.pal.def).length;
    const kpi = (l, v, sub, cls = '') => html`<div class="${`d-kpi wh-k ${v && cls ? cls : ''}`}"><span>${l}</span><b>${v}</b><small>${sub}</small></div>`;
    const cn = cnOf;
    // hover / focus: the shipping order, and each SKU with its PO, cartons and pallets (no supplier names, no prices)
    const SRC = { actual: 'actual', set: 'set', calc: 'calc', est: '≈ by volume', def: 'no data' };
    const tip = (i) => { const ls = i.pal.lines || []; const so0 = String(i.x.r.c.name || i.x.r.title || '').split(' · ')[0].trim(); const nk = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); const so = nk(so0) === nk(cn(i.x)) ? '' : so0;   // just the shipping order code (the title also carries the container, box and route)
      return html`<span class="pf-tip" role="tooltip" id="${`pft-${i.x.r.id}`}"><span class="pf-th">${so ? html`<span class="pf-so">${so}</span>` : ''}<b>${cn(i.x)}</b><span>${[i.x.r.c.box, `${i.est ? '≈ ' : ''}${wk(i.day)} ${sh(i.day)}`, i.x.d.time && !i.est ? i.x.d.time : ''].filter(Boolean).join(' · ')}</span><b class="pf-tp">${i.est ? '≈ ' : ''}${i.pal.pallets} pallets</b></span>
        ${ls.length ? html`<table><thead><tr><th>PO</th><th>SKU</th><th class="r">Cartons</th><th class="r">Ctns / pallet</th><th class="r">Pallets</th><th></th></tr></thead><tbody>${ls.map((l) => html`<tr><td class="sub">${l.po || '—'}</td><td><b>${l.sku || '—'}</b></td><td class="r">${l.ctns.toLocaleString('en-US')}</td><td class="r">${l.n || '—'}</td><td class="r"><b>${l.pallets ?? '—'}</b></td><td><span class="${`pl-tag ${l.src === 'est' || l.src === 'def' ? 'def' : l.src}`}">${SRC[l.src] || l.src}</span></td></tr>`)}</tbody>
          <tfoot><tr><td colspan="2">Total · ${new Set(ls.map((l) => l.sku)).size} SKU${new Set(ls.map((l) => l.sku)).size === 1 ? '' : 's'}</td><td class="r">${ls.reduce((a, l) => a + l.ctns, 0).toLocaleString('en-US')}</td><td></td><td class="r">${i.pal.pallets}</td><td></td></tr></tfoot></table>
          ${i.pal.def ? html`<span class="pf-tf">No carton data — the usual ${i.pal.pallets} pallets for a ${i.x.r.c.box || 'container'}</span>` : html`<span class="pf-tf">Pallets per SKU = cartons ÷ cartons per pallet, rounded up · click to open the container</span>`}` : html`<span class="pf-tf">No PO lines on this container yet</span>`}</span>`; };
    const basis = (p) => (p.def ? html`<span class="pl-tag def">usual for this box</span> <span class="sub">no carton data</span>` : html`${['actual', 'set', 'calc'].filter((k) => p.src[k]).map((k) => html`<span class="${`pl-tag ${k}`}">${p.src[k]} ${k === 'calc' ? 'calc' : k}</span> `)}${p.missing ? html`<span class="pl-tag def">${p.missing} estimated</span>` : ''}`);
    res.html(page({
      title: 'Pallet forecast', nav: adminNav('warehouse'), flash: takeFlash(req, res), wide: true, req,
      body: html`<div class="cp-head"><div><h1>Warehouse</h1><p class="muted">Pallets in (containers) and out (outbound trucks) over the next 50 days, week by week (Mon–Sun).</p></div><a class="btn ghost" href="${`${BASE}/pallets.pdf`}" target="_blank" rel="noopener">📄 PDF · next 30 days</a></div>
        ${whTabs('pal')}
        <div class="d-kpis wh-kpis pf-kpis">${kpi('Pallets in', total, `${items.length} container${items.length === 1 ? '' : 's'} · ${items.filter((i) => !i.est).length} booked · ${items.filter((i) => i.est).length} estimated`, 'accent')}${kpi('Pallets out', totOut, `${nTrucks} truck${nTrucks === 1 ? '' : 's'} · ${nPOs} PO${nPOs === 1 ? '' : 's'} with a pick-up date${noDate ? ` · ${noDate} without a date not counted` : ''}`, 'pf-ko')}
          <div class="${`d-kpi wh-k pf-kn ${sgc(net)}`}"><span>Net change</span><b>${sg(net)}</b><small>${net > 0 ? `more pallets in than out by ${sh(end)}` : net < 0 ? `more pallets out than in by ${sh(end)}` : `in = out by ${sh(end)}`}</small></div>
          ${kpi('Busiest week', top && top.pal + top.outPal ? `${top.pal} in · ${top.outPal} out` : 0, top && top.pal + top.outPal ? `week of ${sh(top.w)}` : 'none')}</div>
        ${defs ? html`<p class="sub">⚠ ${defs} container${defs === 1 ? '' : 's'} on the usual number for the box — no carton data yet.</p>` : ''}
        <section class="card pf-card"><div class="pf-chart2" role="img" aria-label="${`Pallets by week: ${weeks.map((w) => `${sh(w.w)} in ${w.pal} out ${w.outPal} net ${sg(w.net)}`).join(', ')}`}">
          ${weeks.map((w) => html`<div class="pf-c2"><b class="${`pf-net ${sgc(w.net)}`}">${w.pal || w.outPal ? sg(w.net) : '0'}</b>
            <div class="pf-up" style="${`height:${hIn}px`}">${w.pal ? html`<div class="pf-b in" style="${`height:${Math.max(2, Math.round((H * w.pal) / max))}px`}"><em>${w.pal}</em>${w.estPal ? html`<i class="es" style="${`flex:${w.estPal}`}"></i>` : ''}${w.pal - w.estPal ? html`<i class="bk" style="${`flex:${w.pal - w.estPal}`}"></i>` : ''}</div>` : ''}</div>
            <div class="pf-ax"></div>
            <div class="pf-dn" style="${`height:${hOut}px`}">${w.outPal ? html`<div class="pf-b out" style="${`height:${Math.max(2, Math.round((H * w.outPal) / max))}px`}">${w.outPal - w.outEst ? html`<i class="bk" style="${`flex:${w.outPal - w.outEst}`}"></i>` : ''}${w.outEst ? html`<i class="es" style="${`flex:${w.outEst}`}"></i>` : ''}<em>${w.outPal}</em></div>` : ''}</div>
            <span>${sh(w.w)}</span></div>`)}</div>
          <p class="sub pf-leg"><i class="bk"></i> in · delivery booked <i class="es"></i> in · estimated: port ETA + 7 days <i class="ob"></i> out · routed or built pallets <i class="oe"></i> out · no routed pallets yet (calculated) · <b>+n</b> net for the week</p></section>
        <section class="card flush"><div class="table-wrap"><table class="list pf-t"><thead><tr><th>Week / container / truck</th><th>Day</th><th class="r">Cartons</th><th class="r">In</th><th class="r">Out</th><th class="r">Net</th><th class="r">Since today</th><th>Based on</th></tr></thead>
          ${weeks.map((w) => html`<tbody><tr class="pf-wk"><th colspan="2">Week of ${wk(w.w)} ${sh(w.w)}</th><th class="r"></th><th class="r pf-in">${w.pal}</th><th class="r pf-out">${w.outPal}</th><th class="${`r pf-n ${sgc(w.net)}`}">${sg(w.net)}</th><th class="${`r pf-n ${sgc(w.run)}`}">${sg(w.run)}</th><th></th></tr>
            ${w.xs.map((i) => html`<tr><td><span class="pf-dir in">IN</span> <span class="pf-pop"><a class="cu-mono" href="${shpUrl(i.x)}" aria-describedby="${`pft-${i.x.r.id}`}">${cn(i.x)}</a>${tip(i)}</span> <span class="sub">${i.x.r.c.box || ''}</span></td><td>${i.est ? html`≈ ${wk(i.day)} ${sh(i.day)} <span class="sub">· not booked${i.eta ? ` · ETA ${sh(i.eta)}` : ''}</span>` : html`${wk(i.day)} ${sh(i.day)}${i.x.d.time ? ` · ${i.x.d.time}` : ''} <span class="sub">· booked</span>`}</td><td class="r">${i.ctns.toLocaleString('en-US')}</td><td class="r pf-in"><b>${i.est ? '≈ ' : ''}${i.pal.pallets}</b></td><td></td><td></td><td></td><td>${basis(i.pal)}</td></tr>`)}
            ${w.out.map((t) => html`<tr><td><span class="pf-dir out">OUT</span> ${t.key && t.orders.length > 1 ? html`<a class="pf-ol" href="${`/admin/outbound/truck/${encodeURIComponent(t.key)}`}">🚚 Load ${t.orders[0].load_no}</a> <span class="sub">${t.cust} · ${t.orders.length} POs</span>` : html`<a class="pf-ol" href="${`/admin/outbound/${t.orders[0].id}`}">PO ${t.orders[0].po_no || t.orders[0].so_no || '—'}</a> <span class="sub">${[t.cust, t.orders[0].load_no ? `load ${t.orders[0].load_no}` : ''].filter(Boolean).join(' · ')}</span>`}</td>
              <td>${wk(t.day)} ${sh(t.day)}${t.time ? ` · ${t.time}` : ''}${t.late ? html` <span class="pf-late">pick-up date passed</span>` : ''}</td><td class="r">${t.ctns ? t.ctns.toLocaleString('en-US') : '—'}</td><td></td><td class="r pf-out"><b>${t.estPal === t.pal && t.pal ? '≈ ' : ''}${t.pal || '—'}</b></td><td></td><td></td><td>${t.est ? html`<span class="pl-tag def">${t.estPal ? '≈ calculated' : 'no size data'}</span>` : html`<span class="pl-tag set">routed / built</span>`}</td></tr>`)}
            ${!w.xs.length && !w.out.length ? html`<tr><td colspan="8" class="sub">Nothing in or out</td></tr>` : ''}</tbody>`)}</table></div></section>`,
    }));
  }));

  router.get(BASE, G(async (req, res) => {
    const today = WH.laNow().day; const tmr = PL.addDays(today, 1); const wkEnd = PL.addDays(today, 7);
    const rows = await WH.board(db, today);
    const RV = require('../receiving'); const rcs = await RV.all(db); const rcOf = (x) => rcs.find((r) => r.container_id === x.r.c.id) || null;
    // a receiving report filed before reports were kept in step (an old copy, no revision / FINAL) is remade here
    let fixed = 0; for (const rc of rcs) if (['submitted', 'reviewed'].includes(rc.status) && await RV.ensureReport(db, rc).catch(() => false)) fixed++;
    if (fixed) rows.splice(0, rows.length, ...(await WH.board(db, today)));
    const rcCell = (x) => { const rc = rcOf(x); if (!rc) return isWM() ? html`<a class="link small" href="${`/admin/wh/${x.r.c.id}`}">Receive →</a>` : html`<a class="link small" href="${shpUrl(x)}" title="Mark received with the counts on the shipment page">Receive →</a>`;
      const sm = RV.summary(rc);
      return rc.status === 'submitted' ? html`<a class="btn small wh-rv" href="${`/admin/warehouse/receipts/${rc.id}`}">Review count${sm.diffs.length ? html` <span class="wh-rvn">${sm.diffs.length}</span>` : ''}</a>`
        : rc.status === 'unloading' ? html`<a class="link small" href="${`/admin/warehouse/receipts/${rc.id}`}">Unloading ${sm.got}/${sm.expected}</a>${ST.can(ST.current()?.role, 'delete') ? html`<form method="post" action="${`/admin/warehouse/receipts/${rc.id}/reset`}" class="wh-rst" data-confirm="${`Reset unloading of ${x.r.c.container_no || x.r.title}? All counts (${sm.pallets} pallets, ${sm.got} cartons) and the arrival photos are deleted, and the warehouse starts again. This can't be undone.`}"><button class="icon-btn" title="Reset unloading (admin)" aria-label="Reset unloading">↺</button></form>` : ''}` : html`<a class="link small" href="${`/admin/warehouse/receipts/${rc.id}`}">Count ✓</a>`; };
    const open = rows.filter((x) => !x.r.delivered);
    const kTod = open.filter((x) => x.d.date === today); const kTmr = open.filter((x) => x.d.date === tmr);
    const kWeek = open.filter((x) => x.d.date && x.d.date <= wkEnd && x.d.date >= today);
    const risk = open.filter((x) => x.risk); const docs = rows.filter((x) => x.state === 'docs');
    const lastResp = rows.map((x) => x.d).filter((d) => d.resp_email).sort((a, b) => String(b.log?.at(-1)?.at || '').localeCompare(String(a.log?.at(-1)?.at || '')))[0] || {};
    // the warehouse submitted its count → delivered in fact, waiting for the office to review (and maybe investigate)
    const sub = (x) => rcOf(x)?.status === 'submitted';
    const fmtN = (n) => Number(n || 0).toLocaleString('en-US');
    const shortOf = (x) => { const rc = rcOf(x); if (!rc) return []; return RV.summary(rc).lines.filter((l) => l.expected > l.got).map((l) => ({ ...l, miss: l.expected - l.got })); };
    const ivBtn = (x) => { const sl = shortOf(x); if (!sl.length) return '';
      const rc = rcOf(x); return html`<a class="btn small wh-iv" href="${`/admin/warehouse/receipts/${rc.id}${sl.length === 1 ? `?iv=${encodeURIComponent(sl[0].id)}` : '#iv'}`}">🔍 Investigate</a>`; };
    const groups = [['Unloaded — count to review', sub], ['Today', (x) => x.d.date === today], ['Tomorrow', (x) => x.d.date === tmr], ['This week', (x) => x.d.date > tmr && x.d.date <= wkEnd], ['Later', (x) => x.d.date > wkEnd], ['Past due — not delivered', (x) => x.d.date && x.d.date < today], ['Delivery not booked yet', (x) => !x.d.date]].map(([g, fn], i) => [g, i ? (x) => !sub(x) && fn(x) : fn]);
    const STATE = { to_confirm: ['To confirm', 'warn'], confirmed: ['Confirmed', 'ok'], planned: ['Planned', 'bk'], unplanned: ['Not booked', ''] };
    const lfdTag = (x) => (x.lfd ? html`<span class="wh-lfd ${x.r.delivered ? '' : x.lfdLeft < 0 ? 'bad' : x.lfdLeft <= 1 ? 'bad' : x.lfdLeft <= 3 ? 'warn' : ''}" title="Last free day at the port">LFD ${sh(x.lfd)}${x.r.delivered ? '' : x.lfdLeft < 0 ? ` · ${-x.lfdLeft}d over` : x.lfdLeft === 0 ? ' · today' : ` · ${x.lfdLeft}d`}</span>` : html`<span class="sub">LFD —</span>`);
    // POD: the arrival photos from the warehouse count — container (number + seal) and the driver's signed papers — in the photo viewer
    const stampOf = (v) => (v ? new Date(v).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/, (\d{4}),/, ', $1 ·') : '');
    const podGallery = (x) => { const rc = rcOf(x); const a = rc?.arrival || {}; const list = [...(a.container || []).map((f) => ['c', f]), ...(a.papers || []).map((f) => ['p', f])]; if (!list.length) return null;
      const no = cno(x) ? fmtC(cno(x)) : x.r.title.split('·')[0].trim(); const g = `pod-${x.r.c.id}`; const nc = (a.container || []).length; const np = (a.papers || []).length;
      const at = (f) => [stampOf(f.at || a.at), f.by || a.by].filter(Boolean).join(' · ');
      const attrs = ([t, f], i) => { const u = `/admin/wh/photo/${rc.id}?path=${encodeURIComponent(f.path)}`; const k = t === 'c' ? i + 1 : i - nc + 1;
        return raw(`href="${u}" data-preview="${u}" data-type="image" data-gallery="${g}" data-gal-hidden data-cap="${html`${t === 'c' ? `Container ${no}` : `Driver's papers · ${no}`}`}" data-cap-sub="${html`${[at(f), t === 'c' ? (nc > 1 ? `photo ${k} of ${nc}` : '') : (np > 1 ? `page ${k} of ${np}` : '')].filter(Boolean).join(' · ')}`}"`); };
      return html`<a ${attrs(list[0], 0)} title="${`Proof of delivery — ${nc} container photo${nc === 1 ? '' : 's'}, ${np} of the driver's papers`}">POD ✓</a>${list.slice(1).map((y, i) => html`<a hidden ${attrs(y, i + 1)}></a>`)}`; };
    const docTiles = (x) => html`<span class="wh-docs">${WH.DOCS.map(([k, s]) => { const fs = x.docs[k]; const need = x.r.delivered && WH.REQUIRED.includes(k);
      const card = html`<span class="or-pc-card wh-dpc"><b>${k} <span class="sub">(${s})</span></b><span>${WH.DOC_INFO[k]}</span>
        <span class="wh-dpc-st ${fs.length ? 'ok' : need ? 'miss' : ''}">${fs.length ? html`✓ Filed: ${fs.map((f) => f.name).join(', ')}${fs[fs.length - 1].at ? ` · ${sh(fs[fs.length - 1].at)}` : ''}` : need ? 'Missing — needed now the container is delivered' : WH.REQUIRED.includes(k) ? 'Not yet — needed after delivery' : 'Not yet — nice to have'}</span></span>`;
      const pod = k === 'Proof of delivery' ? podGallery(x) : null;
      return html`<span class="wh-doc ${fs.length || pod ? 'ok' : need ? 'miss' : ''}" tabindex="0" data-popcard>${pod ? pod : fs.length ? html`<a href="${fileUrl(x, fs[fs.length - 1].i)}" target="_blank" rel="noopener">${s} ✓</a>` : s}${card}</span>`; })}</span>`;
    const planDlg = (x) => html`<dialog id="${`wh-plan-${x.r.id}`}" class="rp-modal wh-dlg" aria-labelledby="${`wh-plan-${x.r.id}-t`}"><form method="post" action="${`${BASE}/${x.r.id}/plan`}" enctype="multipart/form-data" data-busy>
      <div class="rp-top"><h2 id="${`wh-plan-${x.r.id}-t`}">Delivery plan · ${x.r.title}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
      <div class="wh-ub" data-wh-read="${`${BASE}/${x.r.c.id}/read`}">
        <div class="mdrop small" data-filebox data-max="6"><div class="mdrop-box"><input type="file" name="file" multiple aria-label="Forwarder or trucker update"><span class="dz-main" data-main><b>Forwarder update?</b> Drop or paste (⌘V) the email screenshot, DO or PDF</span></div></div>
        <textarea name="up_text" rows="1" placeholder="…or paste the email text" aria-label="Email text"></textarea>
        <input type="hidden" name="read" value="">
        <p class="wh-ub-st" data-wh-st role="status" hidden></p></div>
      <div class="wh-g3"><label>Last free day <input type="date" name="lfd" value="${x.d.lfd || x.lfd || ''}"></label><label>Port appointment <input type="date" name="port_appt" value="${x.d.port_appt || ''}"></label><label>Empty return by <input type="date" name="empty_return" value="${x.d.empty_return || ''}"></label>
        <label>Delivery day <input type="date" name="date" value="${x.d.date || ''}"></label><label>Time <input name="time" value="${x.d.time || ''}" placeholder="8:30am"></label><label>Trucker <input name="trucker" value="${x.d.trucker || ''}" placeholder="e.g. AFTY LAX"></label></div>
      <label>Deliver to <input name="warehouse" value="${x.d.warehouse || x.r.c.delivered_to || 'Bake Warehouse, 15041 Bake Pkwy, Irvine'}"></label>
      <div class="wh-g2"><label>Receives it <input name="resp_name" value="${x.d.resp_name || lastResp.resp_name || ''}" placeholder="name"></label><label>Their email <input type="email" name="resp_email" value="${x.d.resp_email || lastResp.resp_email || ''}" placeholder="asked for the POD + receipt after delivery"></label></div>
      <div class="rp-acts"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">Save plan</button></div></form></dialog>`;
    const confDlg = (x) => { const m = WH.confirmDraft(x.r.c, x.r.title); return html`<dialog id="${`wh-conf-${x.r.id}`}" class="rp-modal wh-dlg" aria-labelledby="${`wh-conf-${x.r.id}-t`}"><form method="post" action="${`${BASE}/${x.r.id}/confirm`}" data-busy>
      <div class="rp-top"><h2 id="${`wh-conf-${x.r.id}-t`}">Confirm delivery plan · ${x.r.title}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
      <div class="wh-g2"><label>To <input name="to" value="${m.to.join(', ')}" required></label><label>Cc <input name="cc" value="marsel@lulyboo.com"></label></div>
      <label>Subject <input name="subject" value="${m.subject}"></label><label>Message <textarea name="body" rows="9">${m.body}</textarea></label>
      <div class="rp-acts"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">Send confirmation</button></div></form></dialog>`; };
    const fwList = (await db.list('forwarders').catch(() => [])).filter((x) => x.active !== false);
    const askDlg = (x) => { const m = WH.statusDraft(x.r, fwList, by(req)); const id = `wh-ask-${x.r.c.id}`;
      return html`<dialog id="${id}" class="rp-modal wh-dlg" aria-labelledby="${`${id}-t`}"><form method="post" action="${`${BASE}/${x.r.c.id}/ask-status`}" data-busy>
      <div class="rp-top"><h2 id="${`${id}-t`}">Ask for status · ${x.r.title.split('·')[0].trim()}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
      <p class="sub">Customs clearance, last free day and delivery to the warehouse${m.forwarder ? html` — to <b>${m.forwarder}</b>` : ''}. Their reply comes to <b>${require('../forwarding').shipmentsAddress()}</b> and is read into this shipment.${m.asked ? ` Last asked ${sh(m.asked.at)}${m.asked.to ? ` (${m.asked.to})` : ''}.` : ''}</p>
      <div class="wh-g2"><label>To <input name="to" value="${m.to.join(', ')}" placeholder="forwarder@…" required></label><label>Cc <input name="cc" value="${m.cc.join(', ')}"></label></div>
      ${m.to.length ? '' : html`<p class="sub warn-text">No forwarder email on file${m.forwarder ? ` for ${m.forwarder}` : ''} — type it, or add it in Logistics → Forwarders.</p>`}
      <label>Subject <input name="subject" value="${m.subject}" required></label><label>Message <textarea name="body" rows="12" required>${m.body}</textarea></label>
      <div class="rp-acts"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">Send</button></div></form></dialog>`; };
    const arrived = (x) => !!(x.r.arrivedOn || x.r.c.fwd?.ata || x.r.c.fwd?.arrived);   // the bell is for containers at the port
    const bell = (x) => { if (!arrived(x)) return ''; const a = ((x.r.c.fwd || {}).asked || []).at(-1); return html`<button type="button" class="${`wh-bell ${a ? 'asked' : ''}`}" data-open-dialog="${`wh-ask-${x.r.c.id}`}" title="${a ? `Ask forwarder for status — last asked ${sh(a.at)}` : 'Ask forwarder for status, customs and delivery'}" aria-label="Ask forwarder for status">${require('../views/icons').icon('bell', 16)}${a ? html`<i>${sh(a.at)}</i>` : ''}</button>`; };
    const upd = (x) => { const u = (x.d.updates || []).at(-1); return u ? html`<span class="wh-upd" tabindex="0" data-popcard>${sh(u.at)} update<span class="or-pc-card" data-wide><b class="ht-h">Updates</b><div class="rc-rows">${[...x.d.updates].reverse().slice(0, 5).map((v) => html`<div><span>${sh(v.at)}</span><span>${v.summary || v.subject || 'update'}${v.from ? html` <i class="sub">${v.from}</i>` : ''}</span></div>`)}</div></span></span>` : ''; };
    const rcUrl = (x) => { const rc = rcOf(x); return rc ? (isWM() ? `/admin/wh/${x.r.c.id}` : `/admin/warehouse/receipts/${rc.id}`) : null; };
    const contCell = (x) => { const ref = x.r.title.split('·')[0].trim(); const ru = rcUrl(x);
      return html`<div class="wh-cl"><a class="wh-cm" href="${ru || shpUrl(x)}" title="${ru ? `Warehouse receiving · ${ref}` : `Shipment ${ref}`}"><b>${ref}</b></a><span class="sub"> · ${x.r.c.box || ''}</span>${ru ? html`<a class="wh-shp" href="${shpUrl(x)}" title="${`Shipment ${ref} — documents, customs, costs`}" aria-label="${`Open shipment ${ref}`}">${require('../views/icons').icon('ship', 14)}</a>` : ''}
        ${cno(x) && ref.replace(/\s/g, '') === cno(x) ? '' : html`<div class="wh-cno">${cno(x) ? html`<span class="cu-mono">${fmtC(cno(x))}</span>` : html`<span class="sub">no container no. yet</span>`}</div>`}</div>`; };
    const row = (x) => { const s = STATE[x.state] || STATE.unplanned; const c = x.r.c;
      if (sub(x)) { const rc = rcOf(x); const sm = RV.summary(rc); const sl = shortOf(x); const miss = sl.reduce((a, l) => a + l.miss, 0);
        return html`<tr id="${`c-${c.id}`}" class="${sl.length ? 'wh-short' : ''}">
        <td class="wh-when">${x.d.date ? html`<b>${wk(x.d.date)} ${sh(x.d.date)}</b><div class="sub">${x.d.time || ''}</div>` : html`<span class="sub">—</span>`}</td>
        <td>${contCell(x)}</td>
        <td class="r wh-nw">${fmtN(sm.got)}<span class="sub"> / ${fmtN(sm.expected)} ctns</span><div class="sub">${sm.pallets} pallet${sm.pallets === 1 ? '' : 's'}${sm.lines.some((l) => (l.pallets || []).some((p) => p.loose)) ? ' + loose' : ''}</div></td>
        <td>Unloaded ${sh(rc.started_at)}<div class="sub">${hm(rc.started_at)} – ${hm(rc.submitted_at)} · by ${rc.submitted_by || rc.started_by || '—'}</div></td>
        <td><span class="cp-tag info">Delivered · to review</span>${miss ? html`<div class="wh-miss">⚠ ${fmtN(miss)} carton${miss === 1 ? '' : 's'} missing · ${sl.map((l) => l.sku || l.name).slice(0, 3).join(', ')}${sl.length > 3 ? ` +${sl.length - 3}` : ''}</div>` : ''}${sm.diffs.some((l) => l.diff > 0) ? html`<div class="sub">+${fmtN(sm.diffs.filter((l) => l.diff > 0).reduce((a, l) => a + l.diff, 0))} over</div>` : ''}</td>
        <td>${docTiles(x)}</td>
        <td class="sub">${x.d.resp_name || x.d.resp_email || '—'}</td>
        <td class="r wh-act">${ivBtn(x)}${rcCell(x)}</td></tr>`; }
      return html`<tr id="${`c-${c.id}`}" class="${x.risk ? 'risk' : ''}">
        <td class="wh-when">${x.d.date ? html`<b>${wk(x.d.date)} ${sh(x.d.date)}</b><div class="sub">${x.d.time || 'time tbc'}</div>` : html`<span class="sub">—</span>`}</td>
        <td>${contCell(x)}</td>
        <td class="r">${x.r.cartons ? html`${x.r.cartons}<span class="sub"> ctns</span>` : '—'}<div class="sub">${x.r.cbm ? `${x.r.cbm.toFixed(1)} m³` : ''}</div></td>
        <td>${lfdTag(x)}<div class="sub">${x.r.arrivedOn ? `arrived ${sh(x.r.arrivedOn)}` : x.r.eta ? `ETA ${sh(x.r.eta)}` : ''}${x.d.port_appt ? ` · port appt ${sh(x.d.port_appt)}` : ''}</div></td>
        <td><span class="cp-tag ${x.risk && x.state === 'unplanned' ? 'bad' : s[1]}">${x.risk && x.state === 'unplanned' ? 'Book now' : s[0]}</span>${x.d.trucker ? html`<div class="sub">${x.d.trucker}</div>` : ''}${upd(x)}</td>
        <td>${docTiles(x)}</td>
        <td class="sub">${x.d.resp_name || x.d.resp_email || '—'}</td>
        <td class="r wh-act">${x.state === 'to_confirm' ? html`<button type="button" class="btn small" data-open-dialog="${`wh-conf-${x.r.id}`}">Confirm…</button>` : ''}${bell(x)}<button type="button" class="d-btn" data-open-dialog="${`wh-plan-${x.r.id}`}">${x.d.date ? 'Edit' : 'Plan'}</button>${rcCell(x)}</td></tr>`; };
    const docRow = (x) => { const asked = x.d.docs_asked || [];
      return html`<div class="wh-dr" id="${`c-${x.r.c.id}`}"><div><a href="${shpUrl(x)}"><b>${x.r.title.split('·')[0].trim()}</b></a> <span class="sub">delivered ${sh(x.r.delivered)}${cno(x) ? ` · ${cno(x)}` : ''}</span><div>${x.missing.map((k) => html`<span class="wh-doc miss">${k} missing</span> `)}<span class="sub">${asked.length ? `asked ${asked.map(sh).join(', ')}${x.d.resp_email ? ` · ${x.d.resp_email}` : ''}` : 'not asked yet'}</span></div></div>
        <form method="post" action="${`${BASE}/${x.r.c.id}/files`}" enctype="multipart/form-data" data-busy class="wh-up"><div class="mdrop small" data-filebox><div class="mdrop-box"><input type="file" name="file" multiple aria-label="${`Documents for ${x.r.title}`}"><span class="dz-main" data-main>Drop or paste POD / receipt</span></div><ul class="dz-list" data-list></ul></div>${ddSel('kind', '', [['', 'Detect'], ...WH.DOCS.map(([k]) => [k, k])])}<button class="btn small ghost">Add</button></form>
        <form method="post" action="${`${BASE}/${x.r.c.id}/ask`}" class="inline"><button class="link small" data-confirm="Email the person receiving it to upload the missing documents?">${asked.length ? 'Ask again' : 'Ask to upload'}</button></form></div>`; };
    const hm = (v) => (v ? new Date(v).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }) : '');
    const mins = (a, b) => { const m = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60000)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
    const doneRow = (x) => { const rc = rcOf(x); const sm = rc ? RV.summary(rc) : null;
      const short = sm ? sm.diffs.filter((l) => l.diff < 0).reduce((a, l) => a + l.diff, 0) : 0; const over = sm ? sm.diffs.filter((l) => l.diff > 0).reduce((a, l) => a + l.diff, 0) : 0;
      const count = !rc ? html`<span class="sub">no warehouse count</span>` : rc.status === 'submitted' ? html`<span class="cp-tag warn">To review</span>${sm.diffs.length ? html`<div class="sub">${sm.diffs.length} item${sm.diffs.length > 1 ? 's' : ''} different</div>` : ''}`
        : !sm.diffs.length ? html`<span class="cp-tag ok">✓ All match</span>` : html`${short ? html`<span class="cp-tag bad">${short} ctns short</span> ` : ''}${over ? html`<span class="cp-tag warn">+${over} over</span>` : ''}`;
      return html`<tr id="${`c-${x.r.c.id}`}">
        <td class="wh-when"><b>${wk(String(x.r.delivered || "").slice(0, 10))} ${sh(x.r.delivered)}</b>${rc?.started_at ? html`<div class="sub">${hm(rc.started_at)}</div>` : ''}</td>
        <td>${contCell(x)}</td>
        <td class="r wh-nw">${sm ? html`${sm.got}<span class="sub"> / ${sm.expected} ctns</span>` : x.r.cartons ? html`${x.r.cartons}<span class="sub"> ctns</span>` : '—'}<div class="sub">${sm ? `${sm.pallets} pallet${sm.pallets === 1 ? '' : 's'}` : x.r.cbm ? `${x.r.cbm.toFixed(1)} m³` : ''}</div></td>
        <td>${rc?.started_at ? html`${hm(rc.started_at)} – ${rc.submitted_at ? hm(rc.submitted_at) : '…'}<div class="sub">${rc.submitted_at ? mins(rc.started_at, rc.submitted_at) : 'unloading'}${rc.seal_off ? ' · seal ≠' : ''}</div>` : html`<span class="sub">—</span>`}</td>
        <td>${count}</td>
        <td>${docTiles(x)}</td>
        <td class="sub">${rc?.submitted_by || rc?.started_by || x.d.resp_name || '—'}</td>
        <td class="r wh-act">${rc ? rcCell(x) : ''}</td></tr>`; };
    const kpi = (label, n, sub, cls = '') => html`<div class="d-kpi wh-k ${n && cls ? cls : ''}"><span>${label}</span><b>${n}</b><small>${sub}</small></div>`;
    const done = rows.filter((x) => x.state === 'done');
    const st = (await db.list('settings', { limit: 1 }).catch(() => []))[0];
    const inboxItems = [...(st?.warehouse_inbox || [])].reverse();
    res.html(page({
      title: 'Warehouse', nav: adminNav('warehouse'), flash: takeFlash(req, res), wide: true, req,
      body: html`<div class="cp-head"><div><h1>Warehouse</h1><p class="muted">Containers from the port to the warehouse — delivery plans, last free days and documents.</p></div>
          <div class="cp-head-r"><button type="button" class="btn" data-open-dialog="wh-add">+ Add update</button></div></div>
        ${whTabs('del')}
        <div class="d-kpis wh-kpis">${kpi('Today', kTod.length, kTod.map((x) => `${x.d.time || ''} ${x.r.title.split('·')[0].trim()}`.trim()).join(' · ') || 'no deliveries', 'accent')}${kpi('Tomorrow', kTmr.length, kTmr.map((x) => `${x.d.time || ''} ${x.r.title.split('·')[0].trim()}`.trim()).join(' · ') || 'no deliveries', 'accent')}
          ${kpi('Next 7 days', kWeek.length, `${kWeek.reduce((a, x) => a + (x.r.cartons || 0), 0)} cartons`)}${kpi('LFD at risk', risk.length, risk.length ? risk.map((x) => `${x.r.title.split('·')[0].trim()} ${sh(x.lfd)}`).join(' · ') : 'none', 'danger')}${kpi('Documents missing', docs.length, docs.length ? 'POD / receipt to collect' : 'all filed', 'warn')}</div>
        ${inboxItems.length ? html`<section class="card wh-inbox" id="inbox"><div class="in-sh"><h3 class="in-h">To assign <span class="cp-tag warn">${inboxItems.length}</span></h3><span class="sub">Delivery emails the portal couldn't match to a container</span></div>
          ${inboxItems.map((m) => html`<div class="wh-ib"><div><b>${m.subject || '(no subject)'}</b><div class="sub">${m.from || ''} · ${sh(m.at)}${m.container_no ? ` · container ${m.container_no}` : ''}${m.files?.length ? ` · ${m.files.length} file${m.files.length > 1 ? 's' : ''}` : ''}</div>${m.summary ? html`<div class="sub">${m.summary}</div>` : ''}</div>
            <form method="post" action="${`${BASE}/inbox/${m.id}/assign`}" class="wh-ia" data-busy>${ddSel('container', '', [['', 'Choose container…'], ...open.map((x) => [x.r.c.id, `${x.r.title.split('·')[0].trim()}${x.r.c.container_no && !x.r.title.includes(x.r.c.container_no.slice(4)) ? ` ${x.r.c.container_no}` : ''}`])])}<button class="btn small">Assign</button></form>
            <form method="post" action="${`${BASE}/inbox/${m.id}/dismiss`}" class="inline"><button class="link small">Not a delivery</button></form></div>`)}</section>` : ''}
        <section class="card"><div class="in-sh"><h3 class="in-h">Deliveries</h3><span class="sub">CC <b>${WH.inbox()}</b> on trucker emails — read and filed automatically · Telegram 7:00 today, 15:00 tomorrow</span></div>
          ${open.length ? html`<div class="ss-wrap"><table class="ss-t wh-t"><thead><tr><th>Delivery</th><th>Container</th><th class="r">Cargo</th><th>Port</th><th>Plan</th><th>Documents</th><th>Receives</th><th></th></tr></thead>
            ${groups.map(([g, fn]) => { const xs = open.filter(fn).sort((a, b) => String(a.d.date || a.r.eta || '').localeCompare(String(b.d.date || b.r.eta || '')) || String(a.d.time || '').localeCompare(String(b.d.time || ''))); return xs.length ? html`<tbody><tr class="${`wh-grp ${g.startsWith('Unloaded') ? 'wh-grp-rv' : ''}`}"><th colspan="8">${g} <span class="sub">${xs.length}</span></th></tr>${xs.map(row)}</tbody>` : ''; })}</table></div>` : html`<p class="d-empty">Nothing on its way to the warehouse.</p>`}</section>
        ${docs.length ? html`<section class="card"><div class="in-sh"><h3 class="in-h">Documents to collect</h3><span class="sub">Delivered — POD and warehouse receipt still missing</span></div>${docs.map(docRow)}</section>` : ''}
        ${done.length ? html`<section class="card"><div class="in-sh"><h3 class="in-h">Received · last 3 weeks</h3><span class="sub">The container opens the warehouse count · ${require('../views/icons').icon('ship', 13)} opens the shipment</span></div>
          <div class="ss-wrap"><table class="ss-t wh-t wh-rt"><thead><tr><th>Received</th><th>Container</th><th class="r">Cargo</th><th>Unloading</th><th>Count</th><th>Documents</th><th>Received by</th><th></th></tr></thead>
          <tbody>${[...done].sort((a, b) => String(b.r.delivered || '').localeCompare(String(a.r.delivered || ''))).map(doneRow)}</tbody></table></div></section>` : ''}
        ${open.map(planDlg)}${open.filter(arrived).map(askDlg)}${open.filter((x) => x.state === 'to_confirm').map(confDlg)}
        <dialog id="wh-add" class="rp-modal wh-dlg" aria-labelledby="wh-add-t"><form method="post" action="${`${BASE}/update`}" enctype="multipart/form-data" data-busy>
          <div class="rp-top"><h2 id="wh-add-t">Add a delivery update</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
          <p class="sub">A trucker or forwarder email — delivery plan, LFD, port appointment, POD. AI reads it and finds the container by its number, the B/L, the forwarder's file number or NB0025. Tip: CC <b>${WH.inbox()}</b> and it arrives here by itself.</p>
          <label>Email text <textarea name="text" rows="7" placeholder="Paste the email — subject and body"></textarea></label>
          <div class="mdrop small" data-filebox><div class="mdrop-box"><input type="file" name="file" multiple aria-label="Files"><span class="dz-main" data-main>Drop or paste (⌘V) a screenshot, DO, POD or receipt</span></div><ul class="dz-list" data-list></ul></div>
          <label>Container <span class="sub">if it can't be found automatically</span>${ddSel('container', '', [['', 'Find automatically'], ...open.map((x) => [x.r.c.id, `${x.r.title.split('·')[0].trim()} ${x.r.c.container_no || ''}`])])}</label>
          <div class="rp-acts"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">Add &amp; read</button></div></form></dialog>`,
    }));
  }));

  const one = async (id) => { const c = await db.get('plan_containers', id).catch(() => null); if (!c) throw new HttpError(404, 'Container not found'); return c; };
  const titleOf = (c) => require('../shipname').shipName(c).split('·')[0].trim();
  router.post(`${BASE}/update`, G(async (req, res) => {
    const { fields: f, files } = await parseForm(req, { limitBytes: 40 * 1024 * 1024 });
    const list = (files.file || []).filter((x) => x.buffer?.length); const text = String(f.text || '').trim();
    if (!text && !list.length) { flash(res, 'warn', 'Paste the email or add a file'); return res.redirect(BASE); }
    try {
      const out = await WH.ingest(db, config, { text, files: list, by: by(req), containerId: f.container || null });
      if (!out.c) flash(res, 'warn', `Couldn't tell which container this is${out.r.container_no ? ` (${out.r.container_no})` : ''} — choose it in "Container" and add it again.`);
      else { const d = out.c.delivery || {}; flash(res, 'ok', `${titleOf(out.c)}: ${out.r.summary || 'updated'}${d.status === 'to_confirm' ? ' — they ask you to confirm' : ''}`); return res.redirect(`${BASE}#c-${out.c.id}`); }
    } catch (e) { flash(res, 'warn', WH.isMissing(e) ? 'Run supabase/warehouse.sql in Supabase first' : e.message); }
    res.redirect(BASE);
  }));
  router.post(`${BASE}/inbox/:item/assign`, G(async (req, res) => {
    const { fields: f } = await parseForm(req);
    if (!f.container) { flash(res, 'warn', 'Choose the container'); return res.redirect(`${BASE}#inbox`); }
    try { const out = await WH.assign(db, config, req.params.item, f.container, by(req)); flash(res, 'ok', `${titleOf(out.c)}: ${out.r.summary || 'updated'}`); return res.redirect(`${BASE}#c-${out.c.id}`); } catch (e) { flash(res, 'warn', e.message); }
    res.redirect(BASE);
  }));
  router.post(`${BASE}/inbox/:item/dismiss`, G(async (req, res) => { await WH.dismiss(db, req.params.item); flash(res, 'ok', 'Removed'); res.redirect(BASE); }));
  // the plan popup's update box: read a dropped / pasted forwarder update and hand the facts back (nothing saved)
  router.post(`${BASE}/:id/read`, G(async (req, res) => {
    const c = await one(req.params.id); const { fields: f, files } = await parseForm(req, { limitBytes: 40 * 1024 * 1024 });
    const list = (files.file || []).filter((x) => x.buffer?.length); const text = String(f.up_text || '').trim();
    res.setHeader?.('Content-Type', 'application/json');
    if (!list.length && !text) return res.end(JSON.stringify({ ok: false, error: 'Nothing to read' }));
    try {
      const r = await WH.read({ text, files: list });
      const other = r.container_no && c.container_no && String(r.container_no).replace(/\W/g, '').toUpperCase() !== String(c.container_no).replace(/\W/g, '').toUpperCase() ? r.container_no : null;
      res.end(JSON.stringify({ ok: true, r, other }));
    } catch (e) { res.end(JSON.stringify({ ok: false, error: `Couldn't read it: ${String(e.message).slice(0, 120)}` })); }
  }));
  router.post(`${BASE}/:id/plan`, G(async (req, res) => {
    const { fields: f, files } = await parseForm(req, { limitBytes: 40 * 1024 * 1024 }); let c = await one(req.params.id);
    const list = (files?.file || []).filter((x) => x.buffer?.length); const text = String(f.up_text || '').trim();
    try {
      // a forwarder update dropped in the popup: file it on the container and log it (read once, in the popup)
      if (list.length || text) { let pre = null; try { pre = f.read ? JSON.parse(f.read) : null; } catch { pre = null; }
        await WH.ingest(db, config, { text, files: list, by: by(req), containerId: c.id, pre }); c = await one(c.id); }
      await WH.setPlan(db, c, f, by(req)); flash(res, 'ok', `${titleOf(c)}: plan saved${list.length || text ? ' · update filed' : ''}`);
    } catch (e) { flash(res, 'warn', WH.isMissing(e) ? 'Run supabase/warehouse.sql in Supabase first' : e.message); }
    res.redirect(`${BASE}#c-${c.id}`);
  }));
  router.post(`${BASE}/:id/ask-status`, G(async (req, res) => {
    const { fields: f } = await parseForm(req, { limitBytes: 200000 }); const c = await one(req.params.id);
    if (!(c.fwd?.ata || c.fwd?.arrived || c.status === 'arrived')) { const row = (await WH.board(db)).find((y) => y.r.c.id === c.id); if (!row?.r.arrivedOn) { flash(res, 'warn', 'Only for containers that have arrived'); return res.redirect(`${BASE}#c-${c.id}`); } }
    const list = (v) => [...new Set(String(v || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
    const to = list(f.to); const cc = list(f.cc).filter((e) => !to.includes(e));
    const bad = [...to, ...cc].find((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
    const subject = String(f.subject || '').trim().slice(0, 300); const body = String(f.body || '').trim().slice(0, 10000);
    if (bad || !to.length || !subject || !body) { flash(res, 'warn', bad ? `Check this email address: ${bad}` : !to.length ? "Add the forwarder's email" : 'Subject and message are required'); return res.redirect(`${BASE}#c-${c.id}`); }
    const { sendEmail } = require('../email');
    try { await sendEmail(config, { to, cc, subject, text: body, replyTo: [require('../forwarding').shipmentsAddress()] }); }
    catch (e) { flash(res, 'warn', `Not sent: ${e.message}`); return res.redirect(`${BASE}#c-${c.id}`); }
    const asked = [...((c.fwd || {}).asked || []), { at: new Date().toISOString(), to: to.join(', '), by: by(req), what: 'status' }].slice(-20);
    await db.update('plan_containers', { id: c.id }, { fwd: { ...(c.fwd || {}), asked }, updated_at: new Date().toISOString() });
    flash(res, 'ok', `${titleOf(c)}: status request sent to ${to.join(', ')}`); res.redirect(`${BASE}#c-${c.id}`);
  }));
  router.post(`${BASE}/:id/confirm`, G(async (req, res) => {
    const { fields: f } = await parseForm(req); const c = await one(req.params.id);
    const list = (v) => String(v || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter((x) => /@/.test(x));
    try { await WH.confirm(db, config, c, { to: list(f.to), cc: list(f.cc), subject: String(f.subject || '').slice(0, 300), body: String(f.body || ''), by: by(req) }); flash(res, 'ok', `${titleOf(c)}: plan confirmed`); } catch (e) { flash(res, 'warn', e.message); }
    res.redirect(`${BASE}#c-${c.id}`);
  }));
  router.post(`${BASE}/:id/files`, G(async (req, res) => {
    const { fields: f, files } = await parseForm(req, { limitBytes: 40 * 1024 * 1024 }); const c = await one(req.params.id);
    const list = (files.file || []).filter((x) => x.buffer?.length); if (!list.length) { flash(res, 'warn', 'Drop a file first'); return res.redirect(BASE); }
    const add = [];
    for (const x of list) { const path = `delivery/${c.id}/${Date.now().toString(36)}-${String(x.name).replace(/[^\w.\-]+/g, '_').slice(-80)}`; await db.docs.upload(path, x.buffer, x.type || 'application/octet-stream'); add.push({ name: String(x.name).slice(0, 160), path, type: x.type || '', kind: WH.DOCS.some(([k]) => k === f.kind) ? f.kind : WH.kindOf(x.name), by: by(req), at: new Date().toISOString() }); }
    await db.update('plan_containers', { id: c.id }, { delivery_files: [...(c.delivery_files || []), ...add], updated_at: new Date().toISOString() });
    flash(res, 'ok', `Added ${add.map((x) => x.kind).join(', ')}`); res.redirect(`${BASE}#c-${c.id}`);
  }));
  router.post(`${BASE}/:id/ask`, G(async (req, res) => {
    const c = await one(req.params.id);
    try { const r = await WH.requestDocs(db, config, c, titleOf(c), { by: by(req) }); flash(res, r.skipped ? 'ok' : r.to.length ? 'ok' : 'warn', r.skipped ? 'Nothing missing' : r.to.length ? `Asked ${r.to.join(', ')}` : 'Sent to Telegram only — add who receives it under Edit'); } catch (e) { flash(res, 'warn', e.message); }
    res.redirect(BASE);
  }));
};
