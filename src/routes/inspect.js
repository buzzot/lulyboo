// Inspector portal (role "inspector", one inspection company per account): only that company's inspections, from the
// moment the request is sent. Shows what the inspection needs — dates, factory, address, contact, POs, items, quantities,
// cartons, requirement files — and lets them schedule the day and upload the report / invoice.
// Never shows prices, customers, other companies, supplier emails, the office log or email threads.
//
//   GET  /admin/inspect                    calendar + list (?m=YYYY-MM&sel=id)
//   GET  /admin/inspect/:id                one inspection
//   POST /admin/inspect/:id/schedule       set the inspection day
//   POST /admin/inspect/:id/upload         report / invoice files
//   GET  /admin/inspect/files/:fid         a requirement / report file of one of their inspections
'use strict';

const { html } = require('../lib/html');
const { parseForm, flash, takeFlash, HttpError } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const PL = require('../planning');
const IN = require('../inspections');

const B = '/admin/inspect';
const SEEN = ['requested', 'scheduled', 'confirmed', 'report', 'passed', 'failed'];
const LABEL = { requested: ['Please schedule', 'warn'], scheduled: ['Scheduled', 'plan'], confirmed: ['Confirmed', 'ok'], report: ['Report sent', 'bk'], passed: ['Passed', 'done'], failed: ['Failed', 'bad'] };
const tag = (i) => { const [l, c] = LABEL[i.status] || [i.status, '']; return html`<span class="cp-tag ${c}">${l}</span>`; };

module.exports = function inspectRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const companyId = (req) => (req.staff?.role === 'inspector' ? req.staff.inspection_company_id || '__none__' : null);
  /** Inspections this account may see. An Admin (testing) sees every company's. */
  const mine = async (req) => {
    const { rows } = await IN.loadAll(db); const cid = companyId(req);
    return rows.filter((i) => SEEN.includes(i.status) && (!cid || i.company_id === cid));
  };
  const one = async (req, id) => { const i = (await mine(req)).find((x) => x.id === String(id)); if (!i) throw new HttpError(404, 'Inspection not found'); return i; };
  const by = (req) => req.staff?.name || 'Inspection company';
  const dayOf = (i) => i.inspection_date || i.supplier_date || null;

  router.get(B, G(async (req, res) => {
    const list = await mine(req); const today = PL.today(); const q = req.query || {};
    const m = /^\d{4}-\d{2}$/.test(q.m || '') ? q.m : today.slice(0, 7);
    const first = `${m}-01`; const dow = (new Date(`${first}T12:00:00Z`).getUTCDay() + 6) % 7; const start = PL.addDays(first, -dow);
    const days = []; for (let d = start; days.length < 35 || d.slice(0, 7) === m || days.length % 7; d = PL.addDays(d, 1)) days.push(d);
    const ev = {}; for (const i of list) { const d = dayOf(i); if (d) (ev[d] = ev[d] || []).push(i); }
    const sups = Object.fromEntries((await db.list('suppliers').catch(() => [])).map((s) => [s.id, s]));
    const todo = list.filter((i) => i.status === 'requested'); const next = list.filter((i) => ['scheduled', 'confirmed'].includes(i.status) && i.inspection_date >= today).sort((a, b) => a.inspection_date.localeCompare(b.inspection_date));
    const qs = (o) => `${B}?${new URLSearchParams({ m, ...o }).toString()}`;
    const cls = (i) => (i.status === 'requested' ? 'sup' : i.status === 'report' ? 'rep' : i.status === 'passed' ? 'pass' : i.status === 'failed' ? 'fail' : 'conf');
    res.html(page({
      title: 'Inspections', nav: adminNav('inspect'), req, flash: takeFlash(req, res), wide: true,
      body: html`<div class="cp-head"><div><h2 class="sl-title">Inspections</h2><p class="muted">Inspections booked with you. Purple days are the factory's earliest date — schedule the inspection day for each.</p></div></div>
        <div class="ic-lay"><div>
          <div class="ic-hd"><div class="ic-nav"><a href="${qs({ m: PL.addDays(first, -1).slice(0, 7) })}" aria-label="Previous month">‹</a><a href="${qs({ m: today.slice(0, 7) })}">Today</a><a href="${qs({ m: PL.addDays(`${m}-28`, 7).slice(0, 7) })}" aria-label="Next month">›</a></div>
            <h2>${new Date(`${first}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })}</h2></div>
          <div class="ic-cal" role="grid"><div class="ic-dow">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((x) => html`<span>${x}</span>`)}</div>
            <div class="ic-grid">${days.map((d) => html`<div class="${`ic-c ${d.slice(0, 7) !== m ? 'out' : ''} ${d === today ? 'today' : ''}`}"><div class="ic-n"><b>${Number(d.slice(8))}</b></div>
              ${(ev[d] || []).map((i) => html`<a class="${`ic-ev ${cls(i)}`}" href="${`${B}/${i.id}`}"><b>${i.ref} · ${IN.SHORT[i.type] || 'PSI'}${i.status === 'requested' ? ' · factory ready' : ''}</b><small>${sups[i.supplier_id]?.name || ''} · PO ${IN.posOf(i).join(', ')}</small></a>`)}</div>`)}</div></div>
          <div class="ic-leg"><span><i class="sup"></i>Factory ready — please schedule</span><span><i class="conf"></i>Inspection day</span><span><i class="rep"></i>Report sent</span><span><i class="pass"></i>Passed</span><span><i class="fail"></i>Failed</span></div></div>
        <aside class="ic-side">
          <div class="card"><h3>To schedule ${todo.length ? html`<span class="cp-tag warn">${todo.length}</span>` : ''}</h3>${todo.length ? todo.map((i) => html`<a class="ic-li" href="${`${B}/${i.id}`}"><span><b>${i.ref} · ${sups[i.supplier_id]?.name || ''}</b><span class="sub">PO ${IN.posOf(i).join(', ')}${i.supplier_date ? ` · factory ready ${PL.short(i.supplier_date)}` : ''}</span></span></a>`) : html`<p class="sub">Nothing to schedule.</p>`}</div>
          <div class="card"><h3>Coming up</h3>${next.length ? next.slice(0, 10).map((i) => html`<a class="ic-li" href="${`${B}/${i.id}`}"><span><b>${PL.short(i.inspection_date)} · ${i.ref}</b><span class="sub">${sups[i.supplier_id]?.name || ''} · PO ${IN.posOf(i).join(', ')}</span></span>${tag(i)}</a>`) : html`<p class="sub">No inspections scheduled.</p>`}</div>
        </aside></div>`,
    }));
  }));

  router.get(`${B}/files/:fid`, G(async (req, res) => {
    const f = await db.get('plan_files', req.params.fid).catch(() => null); if (!f) throw new HttpError(404, 'File not found');
    const list = await mine(req); let ok = false;
    for (const i of list.filter((x) => x.supplier_id === f.supplier_id)) if ((await IN.filesOf(db, i)).some((x) => x.id === f.id)) { ok = true; break; }
    if (!ok || ![IN.REQ_KIND, 'Inspection report', 'Inspection invoice'].includes(f.kind)) throw new HttpError(404, 'File not found');
    const buf = await db.docs.download(f.path);
    res.writeHead(200, { 'Content-Type': f.content_type || 'application/octet-stream', 'Content-Length': buf.length, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(buf);
  }));

  router.get(`${B}/:id`, G(async (req, res) => {
    const i = await one(req, req.params.id); const c = await IN.context(db, i);
    const files = await IN.filesOf(db, i); const req0 = files.filter((f) => f.kind === IN.REQ_KIND); const mineF = files.filter((f) => /^Inspection (report|invoice)$/.test(f.kind));
    const fl = (f) => html`<li><a href="${`${B}/files/${f.id}`}" download>${f.name}</a></li>`;
    const done = ['report', 'passed', 'failed'].includes(i.status);
    const row = (l, v) => (v ? html`<tr><th>${l}</th><td>${v}</td></tr>` : '');
    res.html(page({
      title: i.ref, nav: adminNav('inspect'), req, flash: takeFlash(req, res), wide: true,
      body: html`<p class="crumbs"><a href="${B}">Inspections</a></p><div class="cp-head"><div><h2 class="sl-title">${i.ref} · ${IN.TYPES[i.type] || 'Pre-shipment inspection'} ${tag(i)}</h2><p class="muted">${c.sup.name || ''} · PO ${IN.posOf(i).join(', ')}</p></div></div>
        <div class="cols"><section class="card"><h2 class="sec">Inspection</h2><table class="kv"><tbody>
          ${row('Reference', i.ref)}${row('Inspection', IN.TYPES[i.type] || 'Pre-shipment (PSI)')}${row('AQL', i.aql || 'General level II · 2.5 / 4.0')}
          ${row('Factory ready', i.supplier_date ? `${IN.longDay(i.supplier_date)} — all goods finished and packed` : '')}${row('Inspection day', i.inspection_date ? IN.longDay(i.inspection_date) : 'Not scheduled yet')}
          ${row('Factory', c.sup.name)}${row('Address', c.addr)}${row('Contact', c.contact)}</tbody></table>
          ${!done ? html`<form method="post" action="${`${B}/${i.id}/schedule`}" class="ic-date" style="margin-top:12px"><label><span class="lbl">${i.inspection_date ? 'Change the inspection day' : 'Schedule the inspection day'}</span><input type="date" name="date" value="${i.inspection_date || i.supplier_date || ''}" min="${PL.today()}" required></label><label><span class="lbl">Note (optional)</span><input name="note" maxlength="200" placeholder="e.g. inspector name"></label><button class="btn">${i.inspection_date ? 'Change day' : 'Schedule'}</button></form>` : ''}</section>
        <section class="card"><h2 class="sec">Requirements</h2>${req0.length ? html`<ul class="plain">${req0.map(fl)}</ul>` : html`<p class="muted">No requirement files yet.</p>`}
          <h2 class="sec">Report &amp; invoice</h2>${mineF.length ? html`<ul class="plain">${mineF.map((f) => html`<li>${f.kind.replace('Inspection ', '')}: <a href="${`${B}/files/${f.id}`}" download>${f.name}</a></li>`)}</ul>` : ''}
          <form method="post" action="${`${B}/${i.id}/upload`}" enctype="multipart/form-data" class="ic-date"><select name="kind" aria-label="File"><option value="report">Inspection report</option><option value="invoice">Invoice</option></select><input type="file" name="file" multiple required accept=".pdf,.jpg,.jpeg,.png,.xlsx,.docx"><button class="btn ghost small">Upload</button></form></section></div>
        <section class="card flush"><div class="table-wrap"><table class="list"><thead><tr><th>PO</th><th>SKU</th><th>Item</th><th class="r">Qty (pcs)</th><th class="r">Cartons</th></tr></thead><tbody>
          ${c.rows.map((r) => html`<tr><td>${r.po}</td><td>${r.sku}</td><td>${r.product}</td><td class="r">${r.qty}</td><td class="r">${r.cartons}</td></tr>`)}
          <tr class="tot"><td colspan="3"><b>Total</b></td><td class="r"><b>${c.totalQty.toLocaleString('en-US')}</b></td><td class="r"><b>${c.totalCtn ? c.totalCtn.toLocaleString('en-US') : ''}</b></td></tr></tbody></table></div></section>`,
    }));
  }));

  router.post(`${B}/:id/schedule`, G(async (req, res) => {
    const i = await one(req, req.params.id); const { fields: f } = await parseForm(req);
    if (['report', 'passed', 'failed'].includes(i.status)) throw new HttpError(400, 'This inspection is done');
    try { await IN.schedule(db, config, i, f.date, { by: by(req), note: String(f.note || '').trim() }); flash(res, 'ok', `Scheduled on ${PL.short(PL.isoDay(f.date))}`); } catch (e) { flash(res, 'warn', e.message); }
    res.redirect(`${B}/${i.id}`);
  }));

  router.post(`${B}/:id/upload`, G(async (req, res) => {
    const i = await one(req, req.params.id); const { fields: f, files } = await parseForm(req, { limitBytes: 45 * 1024 * 1024 });
    const list = files.file || []; if (!list.length) { flash(res, 'warn', 'Choose a file'); return res.redirect(`${B}/${i.id}`); }
    const kind = f.kind === 'invoice' ? 'Inspection invoice' : 'Inspection report';
    for (const x of list) { const rec = await IN.storeFile(db, i, x, kind, by(req)); if (kind === 'Inspection invoice' && !i.invoice_file_id) await db.update('inspections', { id: i.id }, { invoice_file_id: rec.id }); }
    const fresh = await db.get('inspections', i.id);
    await db.update('inspections', { id: i.id }, { status: kind === 'Inspection report' && !['passed', 'failed'].includes(i.status) ? 'report' : i.status, updated_at: new Date().toISOString(), log: IN.withLog(fresh, `${by(req)} uploaded ${list.length} file${list.length > 1 ? 's' : ''} (${kind.replace('Inspection ', '')})`, by(req)) });
    flash(res, 'ok', 'Uploaded — thank you'); res.redirect(`${B}/${i.id}`);
  }));
};
