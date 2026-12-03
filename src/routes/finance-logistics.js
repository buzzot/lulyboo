'use strict';
// Accountant spaces for logistics money (all USD):
//   Duties  — every saved CBP 7501 (its PDF), the shipment and the items it covers (PO · SKU · qty · duty share),
//             duty + MPF/HMF to pay, due date, payments with proof.
//   Freight — every shipping order (container / LCL) with its POs itemised, the forwarders' invoices, paid / balance,
//             payments with proof.
//   GET  /admin/finance/duties?show=open|paid|all&q=      POST /admin/finance/duties/:id/pay      GET /:id/pdf/:i · /:id/proof/:p/:i
//   GET  /admin/finance/freight?show=open|paid|wait|all&q= POST /admin/finance/freight/:aid/pay  GET /inv/:aid/:i · /proof/:aid/:p/:i

const { html, raw } = require('../lib/html');
const { parseForm, flash, takeFlash, HttpError } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const PL = require('../planning');
const { shipName, shipRef, fmtCont, BOX, portName } = require('../shipname');

const DUTY = '/admin/finance/duties';
const FRT = '/admin/finance/freight';
const SQL_MSG = 'Run supabase/finance-logistics.sql in Supabase → SQL Editor first.';
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const usd = (v) => `$${r2(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const n0 = (v) => (v == null || v === '' ? '—' : Math.round(Number(v)).toLocaleString('en-US'));
const sh = (d) => (d ? PL.short(String(d).slice(0, 10)) : '');
const isPdf = (f) => /pdf/i.test(f?.type || '') || /\.pdf$/i.test(f?.name || '');
/** CBP: duty on an entry paid on its own is due 10 working days after release (entry date). */
function addWorkdays(d, n) { let x = d; let k = 0; while (k < n) { x = PL.addDays(x, 1); const w = new Date(`${x}T12:00:00Z`).getUTCDay(); if (w !== 0 && w !== 6) k++; } return x; }
const sumPay = (ps) => r2((ps || []).reduce((a, p) => a + (Number(p.amount) || 0), 0));
const missingCol = (e) => /column|schema cache|does not exist/i.test(String(e?.message || ''));

module.exports = function financeLogistics(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const by = (req) => req.staff?.name || 'Owner';
  const role = (req) => req.staff?.role || 'admin';
  const today = () => PL.today();

  const serve = (res, req, f) => async () => {
    const buf = await db.docs.download(f.path); const type = f.type || (isPdf(f) ? 'application/pdf' : 'application/octet-stream');
    const inline = req.query.inline === '1' && /^(image\/(png|jpeg|webp)|application\/pdf)$/.test(type);
    const head = { 'Content-Type': type, 'Content-Length': buf.length, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name || 'file')}`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
    if (inline) Object.assign(head, { 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': type === 'application/pdf' ? "frame-ancestors 'self'" : "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'" });
    res.writeHead(200, head); res.end(buf);
  };
  const fileA = (url, f, cls = '') => html`<a class="${cls}" href="${url}" data-preview="${`${url}?inline=1`}" data-type="${/image/.test(f.type || '') ? 'image' : 'doc'}" data-dl="${url}" title="${f.name}">${f.name}</a>`;
  const storeProof = async (folder, files, who) => {
    const out = [];
    for (const x of Object.values(files || {}).flat().filter((x) => x.buffer?.length)) {
      const path = `finance/${folder}/${Date.now().toString(36)}-${String(x.name).replace(/[^\w.\-()]+/g, '_').slice(-80)}`;
      await db.docs.upload(path, x.buffer, x.type || 'application/octet-stream'); out.push({ name: x.name, path, type: x.type, by: who, at: new Date().toISOString() });
    }
    return out;
  };
  const payForm = (action, { id, title, sub, balance, back, accountant }) => html`<dialog class="rp-modal fl-dlg" id="${id}"><form method="post" action="${action}" enctype="multipart/form-data" class="fl-payf" data-busy>
    <input type="hidden" name="back" value="${back}">
    <div class="fl-dh"><div><b>Record payment</b><span class="sub">${title}</span></div><button type="button" class="ic-btn" data-close-dialog aria-label="Close">×</button></div>
    ${sub ? html`<p class="sub fl-dsub">${sub}</p>` : ''}
    <div class="fl-dg"><label>Amount USD <input name="amount" inputmode="decimal" value="${r2(balance).toFixed(2)}" required></label><label>Date paid <input type="date" name="date" value="${today()}" max="${today()}" required></label>
      <label class="span2">Reference <input name="ref" maxlength="120" placeholder="ACH / wire / check no. or the broker's invoice no."></label></div>
    <div class="fl-proof"><span class="lbl">Proof of payment ${accountant ? '' : html`<span class="sub">(optional)</span>`}</span><div class="mdrop small" data-filebox><div class="mdrop-box"><input type="file" name="proof" multiple accept=".pdf,.png,.jpg,.jpeg,.webp" title="" aria-label="Proof of payment" ${raw(accountant ? 'required' : '')}><span class="dz-main" data-main>Drop the bank slip / ACH confirmation, paste (⌘V) or <u>choose</u></span><span class="dz-hint">PDF or screenshot</span></div><ul class="dz-list" data-list></ul><p class="dz-note" data-note role="status"></p></div></div>
    <div class="fl-dfoot"><span class="sub">Less than the balance? The rest stays open.</span><button class="btn">Save payment</button></div></form></dialog>`;
  const kpis = (cells) => html`<div class="pm-kp">${cells.map(([label, val, sub, cls]) => html`<div class="${cls || ''}"><span>${label}</span><b>${val}</b><small>${sub}</small></div>`)}</div>`;
  const chips = (base, cur, list, q) => html`<nav class="fl-chips">${list.map(([k, l, n]) => html`<a class="${cur === k ? 'on' : ''}" href="${`${base}?show=${k}${q ? `&q=${encodeURIComponent(q)}` : ''}`}">${l}${n != null ? html` <b>${n}</b>` : ''}</a>`)}
    <form method="get" action="${base}" class="fl-q"><input type="hidden" name="show" value="${cur}"><input name="q" value="${q || ''}" placeholder="Search PO, SKU, entry, container…" aria-label="Search"></form></nav>`;
  const statusTag = (bal, paid, due) => (bal <= 0.009 && paid > 0 ? html`<span class="cp-tag ok">✓ Paid</span>` : due && due < today() ? html`<span class="cp-tag bad">Overdue ${sh(due)}</span>` : paid > 0 ? html`<span class="cp-tag warn">Part paid</span>` : due ? html`<span class="cp-tag">Due ${sh(due)}</span>` : html`<span class="cp-tag">To pay</span>`);
  const payList = (ps, url) => (ps.length ? html`<ul class="fl-pays">${ps.map((p, pi) => html`<li><b>${usd(p.amount)}</b><span>${sh(p.date)}${p.ref ? ` · ${p.ref}` : ''}${p.by ? ` · ${p.by}` : ''}</span>${(p.files || []).map((f, i) => fileA(url(pi, i), f, 'fl-pf'))}</li>`)}</ul>` : '');

  // ── data ──────────────────────────────────────────────────────────────
  async function containersById() {
    const cs = await db.list('plan_containers').catch(() => []); return Object.fromEntries(cs.map((c) => [c.id, c]));
  }
  const contLabel = (c) => (c ? html`<b>${shipRef(c) || shipName(c)}</b><span class="sub">${[fmtCont(c.container_no || c.fwd?.container_no || ''), BOX[c.box] || c.box].filter(Boolean).join(' · ')}</span>` : html`<span class="sub">not linked to a shipment</span>`);

  async function duties() {
    const all = (await db.list('customs_entries', { order: 'entry_date.desc' }).catch(() => [])).filter((e) => e.status === 'saved');
    const cs = await containersById(); const lines = await db.list('plan_orders').catch(() => []);
    return all.map((e) => {
      const c = e.container_id ? cs[e.container_id] : null;
      const fees = r2(e.fees ?? ((e.facts?.mpf || 0) + (e.facts?.hmf || 0)));
      const amount = r2(e.total ?? ((Number(e.duty) || 0) + fees + (Number(e.facts?.tax) || 0) + (Number(e.facts?.other) || 0)));
      const pays = e.duty_payments || []; const paid = sumPay(pays); const balance = r2(amount - paid);
      const due = e.duty_due || (e.entry_date ? addWorkdays(String(e.entry_date).slice(0, 10), 10) : null);
      // items: the 7501 lines split to the PO products; when not split yet, the shipment's PO lines
      let items = (e.lines || []).flatMap((l) => (l.products || []).map((p) => ({ po: p.po, sku: p.code || p.sku, name: p.name, qty: p.qty, duty: r2((p.duty || 0)), fees: r2(p.fees || 0), hts: l.hts })));
      if (!items.length && c) items = lines.filter((o) => o.container_id === c.id).map((o) => ({ po: o.po, sku: o.sku, name: o.product, qty: o.qty, duty: null, fees: null, hts: null }));
      return { e, c, amount, fees, duty: r2(e.duty), paid, balance, pays, due, items, pdfs: (e.files || []).map((f, i) => ({ f, i })).filter(({ f }) => isPdf(f)), pos: [...new Set([...(e.pos || []), ...items.map((x) => x.po)].filter(Boolean))] };
    });
  }

  router.get(DUTY, G(async (req, res) => {
    const rows = await duties(); const show = ['open', 'paid', 'all'].includes(req.query.show) ? req.query.show : 'open'; const q = String(req.query.q || '').trim().toLowerCase();
    const open = rows.filter((r) => r.balance > 0.009); const paid = rows.filter((r) => r.balance <= 0.009);
    const m = today().slice(0, 7); const paidM = rows.flatMap((r) => r.pays).filter((p) => String(p.date || '').startsWith(m));
    const late = open.filter((r) => r.due && r.due < today()); const soon = open.filter((r) => r.due && r.due >= today() && r.due <= PL.addDays(today(), 7));
    const hay = (r) => [r.e.entry_no, ...r.pos, ...r.items.map((x) => `${x.sku} ${x.name}`), r.c && shipRef(r.c), r.c?.container_no].join(' ').toLowerCase();
    const list = (show === 'open' ? open : show === 'paid' ? paid : rows).filter((r) => !q || hay(r).includes(q));
    const back = req.url; const acc = role(req) === 'accountant';
    const row = (r) => { const id = `dp-${r.e.id}`;
      return html`<details class="fl-row ${r.balance <= 0.009 ? 'done' : ''}"><summary>
        <span class="fl-c1"><b class="fl-no">${r.e.entry_no || 'Entry'}</b><span class="sub">${r.e.entry_date ? `entry ${sh(r.e.entry_date)}` : ''}${r.e.facts?.broker ? ` · ${r.e.facts.broker}` : ''}</span></span>
        <span class="fl-c2">${r.pdfs.length ? r.pdfs.map(({ f, i }) => html`<a class="fl-pdf" href="${`${DUTY}/${r.e.id}/pdf/${i}`}" data-preview="${`${DUTY}/${r.e.id}/pdf/${i}?inline=1`}" data-type="doc" data-dl="${`${DUTY}/${r.e.id}/pdf/${i}`}" title="${f.name}">PDF 7501</a>`) : html`<span class="cp-tag bad" title="No PDF of the 7501 on file">no PDF</span>`}</span>
        <span class="fl-c3">${contLabel(r.c)}</span>
        <span class="fl-c4"><span class="fl-pos">${r.pos.slice(0, 4).map((p) => html`<em>${p}</em>`)}${r.pos.length > 4 ? html`<em>+${r.pos.length - 4}</em>` : ''}</span><span class="sub">${r.items.length} item${r.items.length === 1 ? '' : 's'}</span></span>
        <span class="fl-c5 r"><b>${usd(r.amount)}</b><span class="sub">duty ${usd(r.duty)} · fees ${usd(r.fees)}</span></span>
        <span class="fl-c6">${statusTag(r.balance, r.paid, r.due)}${r.paid > 0 && r.balance > 0.009 ? html`<span class="sub">${usd(r.balance)} open</span>` : ''}</span>
        <span class="fl-c7">${r.balance > 0.009 ? html`<button type="button" class="btn small" data-open-dialog="${id}">Record payment</button>` : html`<span class="sub">${sh(r.pays[r.pays.length - 1]?.date)}</span>`}</span></summary>
        <div class="fl-body"><div class="fl-items"><h4>Items on this entry</h4>${r.items.length ? html`<table class="fl-t"><thead><tr><th>PO</th><th>SKU</th><th>Product</th><th>HTS</th><th class="r">Qty</th><th class="r">Duty</th><th class="r">MPF/HMF</th></tr></thead><tbody>
          ${r.items.map((x) => html`<tr><td>${x.po || '—'}</td><td class="mono">${x.sku || '—'}</td><td>${x.name || ''}</td><td class="mono sub">${x.hts || ''}</td><td class="r">${n0(x.qty)}</td><td class="r">${x.duty == null ? '—' : usd(x.duty)}</td><td class="r">${x.fees == null ? '—' : usd(x.fees)}</td></tr>`)}</tbody>
          <tfoot><tr><td colspan="4">Total</td><td class="r">${n0(r.items.reduce((a, x) => a + (Number(x.qty) || 0), 0))}</td><td class="r">${usd(r.duty)}</td><td class="r">${usd(r.fees)}</td></tr></tfoot></table>` : html`<p class="sub">No items read from this entry yet.</p>`}</div>
          <div class="fl-side"><h4>Payments</h4>${payList(r.pays, (pi, i) => `${DUTY}/${r.e.id}/proof/${pi}/${i}`) || html`<p class="sub">Nothing paid yet.${r.due ? ` Due ${sh(r.due)}${r.e.duty_due ? '' : ' (10 working days after entry)'}.` : ''}</p>`}</div></div></details>
        ${r.balance > 0.009 ? payForm(`${DUTY}/${r.e.id}/pay`, { id, title: `Entry ${r.e.entry_no || ''}${r.c ? ` · ${shipRef(r.c) || shipName(r.c)}` : ''}`, sub: `Duty ${usd(r.duty)} + MPF/HMF ${usd(r.fees)} = ${usd(r.amount)}${r.paid ? ` · ${usd(r.paid)} paid` : ''}`, balance: r.balance, back, accountant: acc }) : ''}`; };
    res.html(page({
      title: 'Duty payments', nav: adminNav('finance-duties'), flash: takeFlash(req, res), wide: true, req,
      body: html`<div class="cp-head"><div><h2 class="sl-title">Duty payments</h2><p class="muted">Customs entries (CBP 7501): duty and MPF/HMF per entry, the orders and items it covers. Open the 7501, pay, attach the proof. All amounts in USD.</p></div></div>
        ${kpis([['To pay', usd(open.reduce((a, r) => a + r.balance, 0)), `${open.length} entr${open.length === 1 ? 'y' : 'ies'}`, late.length ? 'bad' : ''], ['Overdue', usd(late.reduce((a, r) => a + r.balance, 0)), `${late.length} entr${late.length === 1 ? 'y' : 'ies'}`, late.length ? 'bad' : ''], ['Due in 7 days', usd(soon.reduce((a, r) => a + r.balance, 0)), `${soon.length} entr${soon.length === 1 ? 'y' : 'ies'}`], [`Paid in ${new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' })}`, usd(sumPay(paidM)), `${paidM.length} payment${paidM.length === 1 ? '' : 's'}`]])}
        <section class="card fl-card">${chips(DUTY, show, [['open', 'To pay', open.length], ['paid', 'Paid', paid.length], ['all', 'All', rows.length]], q)}
          <div class="fl-head"><span>Entry</span><span>7501</span><span>Shipment</span><span>Orders</span><span class="r">Amount</span><span>Status</span><span></span></div>
          ${list.length ? list.map(row) : html`<p class="fn-empty">${q ? 'Nothing matches the search.' : show === 'open' ? 'No duty to pay — all entries are paid.' : 'No customs entries yet.'}</p>`}</section>`,
    }));
  }));

  router.post(`${DUTY}/:id/pay`, G(async (req, res) => {
    const { fields: f, files } = await parseForm(req, { limitBytes: 25 * 1024 * 1024 });
    const e = await db.get('customs_entries', req.params.id).catch(() => null); if (!e || e.status !== 'saved') throw new HttpError(404, 'Entry not found');
    const back = String(f.back || '').startsWith(DUTY) ? f.back : DUTY;
    const amount = r2(String(f.amount || '').replace(/[^0-9.]/g, '')); if (!(amount > 0)) { flash(res, 'error', 'Enter the amount paid'); return res.redirect(back); }
    const proof = await storeProof(`duties/${e.id}`, files, by(req));
    if (!proof.length && role(req) === 'accountant') { flash(res, 'error', 'Attach the proof of payment'); return res.redirect(back); }
    const pay = { date: PL.isoDay(f.date) || today(), amount, ref: String(f.ref || '').trim().slice(0, 120) || null, files: proof, by: by(req), at: new Date().toISOString() };
    try { await db.update('customs_entries', { id: e.id }, { duty_payments: [...(e.duty_payments || []), pay] }); } catch (err) { if (missingCol(err)) { flash(res, 'error', SQL_MSG); return res.redirect(back); } throw err; }
    flash(res, 'ok', `${usd(amount)} duty payment recorded — entry ${e.entry_no || ''}`); res.redirect(back);
  }));
  router.get(`${DUTY}/:id/pdf/:i`, G(async (req, res) => {
    const e = await db.get('customs_entries', req.params.id).catch(() => null); const f = (e?.files || [])[Number(req.params.i)];
    if (!f || !isPdf(f)) throw new HttpError(404, 'File not found'); return serve(res, req, f)();
  }));
  router.get(`${DUTY}/:id/proof/:p/:i`, G(async (req, res) => {
    const e = await db.get('customs_entries', req.params.id).catch(() => null); const f = (e?.duty_payments || [])[Number(req.params.p)]?.files?.[Number(req.params.i)];
    if (!f) throw new HttpError(404, 'File not found'); return serve(res, req, f)();
  }));

  // ── Freight ───────────────────────────────────────────────────────────
  async function freight() {
    const cs = await db.list('plan_containers').catch(() => []); const lines = await db.list('plan_orders').catch(() => []);
    const acts = await db.list('freight_actuals').catch(() => []); const fwds = Object.fromEntries((await db.list('forwarders').catch(() => [])).map((x) => [x.id, x]));
    const invAmt = (a) => r2(a.amount ?? (a.lines || []).reduce((s, l) => s + (Number(l.usd) || 0), 0));
    const invPaid = (a) => r2(Math.max(Number(a.paid) || 0, sumPay(a.payments)));
    const shipped = (c) => ['shipped', 'delivered'].includes(c.status) || c.fwd?.atd || c.delivered_at;
    const list = cs.filter((c) => shipped(c) || acts.some((a) => a.container_id === c.id)).map((c) => {
      const inv = acts.filter((a) => a.container_id === c.id).map((a) => ({ a, amount: invAmt(a), paid: invPaid(a), balance: r2(invAmt(a) - invPaid(a)), fwd: fwds[a.forwarder_id]?.name || a.company || '' }));
      const items = lines.filter((o) => o.container_id === c.id).map((o) => ({ po: o.po, sku: o.sku, name: o.product, ctns: o.cartons, qty: o.qty, cbm: o.cbm }));
      const amount = r2(inv.reduce((s, x) => s + x.amount, 0)); const paid = r2(inv.reduce((s, x) => s + x.paid, 0));
      const due = inv.filter((x) => x.balance > 0.009 && x.a.due_date).map((x) => x.a.due_date).sort()[0] || null;
      return { c, inv, items, amount, paid, balance: r2(amount - paid), due, pos: [...new Set(items.map((x) => x.po).filter(Boolean))], when: String(c.fwd?.atd || c.loading_date || c.fwd?.etd || c.created_at || '').slice(0, 10) };
    }).sort((a, b) => b.when.localeCompare(a.when));
    const unlinked = acts.filter((a) => !a.container_id);
    return { list, unlinked };
  }

  router.get(FRT, G(async (req, res) => {
    const { list: rows } = await freight(); const show = ['open', 'paid', 'wait', 'all'].includes(req.query.show) ? req.query.show : 'open'; const q = String(req.query.q || '').trim().toLowerCase();
    const open = rows.filter((r) => r.balance > 0.009); const paid = rows.filter((r) => r.inv.length && r.balance <= 0.009); const wait = rows.filter((r) => !r.inv.length);
    const m = today().slice(0, 7); const paidM = rows.flatMap((r) => r.inv.flatMap((x) => x.a.payments || [])).filter((p) => String(p.date || '').startsWith(m));
    const late = open.filter((r) => r.due && r.due < today());
    const hay = (r) => [shipRef(r.c), shipName(r.c), r.c.container_no, ...r.pos, ...r.items.map((x) => `${x.sku} ${x.name}`), ...r.inv.map((x) => `${x.a.invoice_no} ${x.fwd}`)].join(' ').toLowerCase();
    const list = (show === 'open' ? open : show === 'paid' ? paid : show === 'wait' ? wait : rows).filter((r) => !q || hay(r).includes(q));
    const back = req.url; const acc = role(req) === 'accountant';
    const row = (r) => html`<details class="fl-row ${r.inv.length && r.balance <= 0.009 ? 'done' : ''}"><summary>
        <span class="fl-c1">${contLabel(r.c)}</span>
        <span class="fl-c2 sub">${[r.c.port ? `${portName(r.c.port)} → LA` : '', r.when ? `sailed ${sh(r.when)}` : ''].filter(Boolean).join(' · ')}</span>
        <span class="fl-c3">${r.inv.length ? html`<b>${[...new Set(r.inv.map((x) => x.fwd).filter(Boolean))].join(', ') || 'Forwarder'}</b><span class="sub">${r.inv.length} invoice${r.inv.length === 1 ? '' : 's'}</span>` : html`<span class="sub">no invoice yet</span>`}</span>
        <span class="fl-c4"><span class="fl-pos">${r.pos.slice(0, 4).map((p) => html`<em>${p}</em>`)}${r.pos.length > 4 ? html`<em>+${r.pos.length - 4}</em>` : ''}</span><span class="sub">${r.items.length} item${r.items.length === 1 ? '' : 's'} · ${n0(r.items.reduce((a, x) => a + (Number(x.ctns) || 0), 0))} ctns</span></span>
        <span class="fl-c5 r">${r.inv.length ? html`<b>${usd(r.amount)}</b>${r.paid > 0 && r.balance > 0.009 ? html`<span class="sub">${usd(r.balance)} open</span>` : ''}` : html`<span class="sub">—</span>`}</span>
        <span class="fl-c6">${r.inv.length ? statusTag(r.balance, r.paid, r.due) : html`<span class="cp-tag">Awaiting invoice</span>`}</span>
        <span class="fl-c7"></span></summary>
      <div class="fl-body"><div class="fl-items"><h4>Orders on this shipment</h4>${r.items.length ? html`<table class="fl-t"><thead><tr><th>PO</th><th>SKU</th><th>Product</th><th class="r">Cartons</th><th class="r">Qty</th><th class="r">m³</th></tr></thead><tbody>
          ${r.items.map((x) => html`<tr><td>${x.po || '—'}</td><td class="mono">${x.sku || '—'}</td><td>${x.name || ''}</td><td class="r">${n0(x.ctns)}</td><td class="r">${n0(x.qty)}</td><td class="r">${x.cbm ? Number(x.cbm).toFixed(2) : '—'}</td></tr>`)}</tbody>
          <tfoot><tr><td colspan="3">Total</td><td class="r">${n0(r.items.reduce((a, x) => a + (Number(x.ctns) || 0), 0))}</td><td class="r">${n0(r.items.reduce((a, x) => a + (Number(x.qty) || 0), 0))}</td><td class="r">${r.items.reduce((a, x) => a + (Number(x.cbm) || 0), 0).toFixed(2)}</td></tr></tfoot></table>` : html`<p class="sub">No PO lines on this shipment.</p>`}</div>
        <div class="fl-side"><h4>Freight invoices</h4>${r.inv.length ? r.inv.map((x) => { const id = `fp-${x.a.id}`;
          return html`<div class="fl-inv"><div class="fl-ih"><div><b>${x.a.invoice_no || 'Invoice'}</b><span class="sub">${x.fwd}${x.a.invoice_date ? ` · ${sh(x.a.invoice_date)}` : ''}${x.a.due_date ? ` · due ${sh(x.a.due_date)}` : ''}</span></div><b>${usd(x.amount)}</b></div>
            <div class="fl-ia">${(x.a.files || []).map((f, i) => fileA(`${FRT}/inv/${x.a.id}/${i}`, f, 'fl-pdf'))}${statusTag(x.balance, x.paid, x.a.due_date)}${x.balance > 0.009 ? html`<button type="button" class="btn small" data-open-dialog="${id}">Record payment</button>` : ''}</div>
            ${payList(x.a.payments || [], (pi, i) => `${FRT}/proof/${x.a.id}/${pi}/${i}`)}
            ${x.balance > 0.009 ? payForm(`${FRT}/${x.a.id}/pay`, { id, title: `${x.fwd} · invoice ${x.a.invoice_no || ''} · ${shipRef(r.c) || shipName(r.c)}`, sub: `${usd(x.amount)}${x.paid ? ` · ${usd(x.paid)} paid` : ''}`, balance: x.balance, back, accountant: acc }) : ''}</div>`; }) : html`<p class="sub">The forwarder's invoice isn't in yet — it's added from the invoice or the statement of account.</p>`}</div></div></details>`;
    res.html(page({
      title: 'Freight payments', nav: adminNav('finance-freight'), flash: takeFlash(req, res), wide: true, req,
      body: html`<div class="cp-head"><div><h2 class="sl-title">Freight payments</h2><p class="muted">Shipping orders with their POs and the forwarders' invoices. Open the invoice, pay, attach the proof. All amounts in USD.</p></div></div>
        ${kpis([['To pay', usd(open.reduce((a, r) => a + r.balance, 0)), `${open.length} shipment${open.length === 1 ? '' : 's'}`, late.length ? 'bad' : ''], ['Overdue', usd(late.reduce((a, r) => a + r.balance, 0)), `${late.length} shipment${late.length === 1 ? '' : 's'}`, late.length ? 'bad' : ''], ['Awaiting invoice', String(wait.length), 'shipped, no invoice yet'], [`Paid in ${new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' })}`, usd(sumPay(paidM)), `${paidM.length} payment${paidM.length === 1 ? '' : 's'}`]])}
        <section class="card fl-card">${chips(FRT, show, [['open', 'To pay', open.length], ['wait', 'Awaiting invoice', wait.length], ['paid', 'Paid', paid.length], ['all', 'All', rows.length]], q)}
          <div class="fl-head"><span>Shipping order</span><span>Route</span><span>Forwarder</span><span>Orders</span><span class="r">Invoiced</span><span>Status</span><span></span></div>
          ${list.length ? list.map(row) : html`<p class="fn-empty">${q ? 'Nothing matches the search.' : show === 'open' ? 'No freight to pay.' : 'No shipments here.'}</p>`}</section>`,
    }));
  }));

  router.post(`${FRT}/:aid/pay`, G(async (req, res) => {
    const { fields: f, files } = await parseForm(req, { limitBytes: 25 * 1024 * 1024 });
    const a = await db.get('freight_actuals', req.params.aid).catch(() => null); if (!a) throw new HttpError(404, 'Invoice not found');
    const back = String(f.back || '').startsWith(FRT) ? f.back : FRT;
    const amount = r2(String(f.amount || '').replace(/[^0-9.]/g, '')); if (!(amount > 0)) { flash(res, 'error', 'Enter the amount paid'); return res.redirect(back); }
    const proof = await storeProof(`freight/${a.id}`, files, by(req));
    if (!proof.length && role(req) === 'accountant') { flash(res, 'error', 'Attach the proof of payment'); return res.redirect(back); }
    const payments = [...(a.payments || []), { date: PL.isoDay(f.date) || today(), amount, ref: String(f.ref || '').trim().slice(0, 120) || null, files: proof, by: by(req), at: new Date().toISOString() }];
    const total = r2(a.amount ?? (a.lines || []).reduce((s, l) => s + (Number(l.usd) || 0), 0)); const paid = r2(Math.max(Number(a.paid) || 0, 0) + amount);
    await db.update('freight_actuals', { id: a.id }, { payments, paid, balance: r2(total - paid), updated_at: new Date().toISOString() });
    flash(res, 'ok', `${usd(amount)} paid on invoice ${a.invoice_no || ''}`); res.redirect(back);
  }));
  router.get(`${FRT}/inv/:aid/:i`, G(async (req, res) => {
    const a = await db.get('freight_actuals', req.params.aid).catch(() => null); const f = (a?.files || [])[Number(req.params.i)];
    if (!f) throw new HttpError(404, 'File not found'); return serve(res, req, f)();
  }));
  router.get(`${FRT}/proof/:aid/:p/:i`, G(async (req, res) => {
    const a = await db.get('freight_actuals', req.params.aid).catch(() => null); const f = (a?.payments || [])[Number(req.params.p)]?.files?.[Number(req.params.i)];
    if (!f) throw new HttpError(404, 'File not found'); return serve(res, req, f)();
  }));
};
