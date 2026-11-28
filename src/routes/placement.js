'use strict';
// Orders → PO placement (src/placement.js) and the notification bell.
//   GET  /admin/orders/placement              all placements: needs you · waiting for the supplier · approved
//   GET  /admin/orders/placement/:id          one PO: lines (changes highlighted), documents, decision, history
//   POST /admin/orders/placement/:id/approve | accept | send | supplier | cancel
//   GET  /admin/notifications                 the list behind the bell
//   GET  /admin/notifications/count.json      { unread } for the bell
//   POST /admin/notifications/:id/open        mark read and go to its page · POST /admin/notifications/read-all

const { html, raw } = require('../lib/html');
const { parseForm, flash, takeFlash, HttpError } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const ST = require('../staff');
const PL = require('../planning');
const PC = require('../placement');
const { ddSel } = require('./logistics-costs');

const BASE = '/admin/orders/placement';
const sh = (d) => (d ? PL.short(String(d).slice(0, 10)) : '—');
const usd = (n, d = 2) => (n == null || !Number.isFinite(Number(n)) ? '—' : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`);
const STATUS = { awaiting: ['Waiting for supplier', 'bk'], confirmed: ['Confirmed — approve', 'ok'], changes: ['Changes proposed', 'warn'], replied: ['Replied — read it', 'plan'], revised: ['Changes accepted — send updated PO', 'warn'], approved: ['Approved', 'done'], cancelled: ['Cancelled', ''] };
const daysSince = (t) => (t ? Math.max(0, Math.floor((Date.now() - Date.parse(t)) / 864e5)) : 0);
const ago = (t) => { const d = daysSince(t); return d === 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`; };
const fmt = (field, v) => (v == null || v === '' ? '—' : field === 'unit_price' ? usd(v, 3) : field === 'ready_date' ? sh(v) : Number(v).toLocaleString('en-US'));

module.exports = function placementRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const by = (req) => ST.current()?.name || req.staff?.name || 'Owner';
  const fileUrl = (p, f) => `${BASE}/${p.id}/file?path=${encodeURIComponent(f.path)}`;
  const icoOf = (f) => (/pdf/.test(f.type || '') || /\.pdf$/i.test(f.name || '') ? 'PDF' : /image/.test(f.type || '') ? 'IMG' : /sheet|excel|\.xlsx?$/i.test(`${f.type} ${f.name}`) ? 'XLS' : 'FILE');
  // (inside the row link: no links of its own — the files open on the PO's page)
  const docTag = (label, f) => html`<span class="pl-doc ${f ? 'ok' : 'miss'}" title="${f ? f.name : `${label}: not received yet`}">${label}${f ? ' ✓' : ''}</span>`;

  router.get(BASE, G(async (req, res) => {
    let all = [];
    try { all = await db.list('po_placements', { order: 'updated_at.desc' }); } catch (e) { if (!PC.isMissing(e)) throw e; }
    const need = all.filter((p) => ['changes', 'confirmed', 'replied', 'revised'].includes(p.status));
    const wait = all.filter((p) => p.status === 'awaiting');
    const done = all.filter((p) => p.status === 'approved' && daysSince(p.approved_at) <= 30);
    const docsMissing = all.filter((p) => p.status === 'approved' && (!p.docs?.signed_po || !p.docs?.pi));
    const row = (p) => { const s = STATUS[p.status] || STATUS.awaiting; const n = (p.proposed || []).reduce((a, l) => a + (l.changes || []).length, 0);
      return html`<a class="pl-row ${p.status}" href="${`${BASE}/${p.id}`}">
        <span class="pl-po"><b>PO ${p.po}</b>${p.version > 1 ? html` <span class="sub">v${p.version}</span>` : ''}<span class="sub trunc">${p.supplier_name || 'Supplier to choose'}</span></span>
        <span class="pl-sum"><span class="cp-tag ${s[1]}">${p.status === 'changes' ? `${n} change${n === 1 ? '' : 's'} proposed` : s[0]}</span><span class="sub trunc" title="${p.summary || ''}">${p.summary || `${(p.lines || []).length} line${(p.lines || []).length === 1 ? '' : 's'}`}</span></span>
        <span class="pl-amt r"><b>${usd(PC.total(p.lines || []), 0)}</b><span class="sub">${(p.lines || []).length} line${(p.lines || []).length === 1 ? '' : 's'}</span></span>
        <span class="pl-when"><span>sent ${sh(p.sent_at)}</span><span class="sub ${p.status === 'awaiting' && daysSince(p.sent_at) >= 2 ? 't-warn' : ''}">${p.status === 'awaiting' ? `waiting ${daysSince(p.sent_at)}d` : p.last_reply_at ? `reply ${ago(p.last_reply_at)}` : ''}</span></span>
        <span class="pl-docs">${docTag('PO', p.docs?.po)}${docTag('Signed PO', p.docs?.signed_po)}${docTag('PI', p.docs?.pi)}</span>
        <span class="pl-go" aria-hidden="true">›</span></a>`; };
    const sec = (title, list, empty, sub = '') => html`<section class="card pl-sec"><div class="in-sh"><h3 class="in-h">${title} <span class="sub">${list.length}</span></h3>${sub ? html`<span class="sub">${sub}</span>` : ''}</div>${list.length ? html`<div class="pl-list">${list.map(row)}</div>` : html`<p class="d-empty">${empty}</p>`}</section>`;
    res.html(page({
      title: 'PO placement', nav: adminNav('placement'), flash: takeFlash(req, res), wide: true, req,
      body: html`<div class="cp-head"><div><h1>PO placement</h1><p class="muted">POs you sent from ${PC.PO_FROM()}, until the supplier confirms and you approve. Only approved orders go to Purchase orders.</p></div></div>
        <div class="d-kpis pl-kpis"><div class="d-kpi ${need.length ? 'warn' : ''}"><span>Needs your decision</span><b>${need.length}</b><small>${need.length ? need.map((p) => `PO ${p.po}`).slice(0, 4).join(' · ') : 'nothing to decide'}</small></div>
          <div class="d-kpi"><span>Waiting for supplier</span><b>${wait.length}</b><small>${wait.filter((p) => daysSince(p.sent_at) >= 2).length ? `${wait.filter((p) => daysSince(p.sent_at) >= 2).length} over 2 days` : 'all recent'}</small></div>
          <div class="d-kpi"><span>Approved · 30 days</span><b>${done.length}</b><small>${usd(done.reduce((a, p) => a + PC.total(p.lines || []), 0), 0)}</small></div>
          <div class="d-kpi ${docsMissing.length ? 'warn' : ''}"><span>Signed PO / PI missing</span><b>${docsMissing.length}</b><small>${docsMissing.length ? docsMissing.map((p) => `PO ${p.po}`).slice(0, 4).join(' · ') : 'all filed'}</small></div></div>
        ${sec('Needs your decision', need, 'Nothing to decide.')}
        ${sec('Waiting for supplier', wait, 'No POs waiting.', 'reminder on Telegram after 2 days without a reply')}
        ${sec('Approved · last 30 days', done, 'None yet.')}
        <p class="sub pl-how">How POs get here: send them from <b>${PC.PO_FROM()}</b> with <b>orders@${process.env.INBOUND_EMAIL_DOMAIN || 'in.lulyboo.space'}</b> in Bcc — or one Exchange rule that copies everything sent from / to ${PC.PO_FROM()} there. Supplier replies are matched by the PO number.</p>`,
    }));
  }));

  const one = async (id) => { const p = await db.get('po_placements', id).catch(() => null); if (!p) throw new HttpError(404, 'Not found'); return p; };

  router.get(`${BASE}/:id`, G(async (req, res) => {
    const p = await one(req.params.id); const s = STATUS[p.status] || STATUS.awaiting;
    const sup = p.supplier_id ? await db.get('suppliers', p.supplier_id).catch(() => null) : null;
    const sups = p.supplier_id ? [] : await db.list('suppliers', { select: 'id,name' }).catch(() => []);
    const prop = p.proposed || []; const nCh = prop.reduce((a, l) => a + (l.changes || []).length, 0);
    const cell = (i, field) => { const l = p.lines[i]; const ch = (prop[i]?.changes || []).map((c, j) => ({ ...c, j })).find((c) => c.field === field);
      return ch ? html`<td class="r pl-ch"><s>${fmt(field, ch.from)}</s> <b>${fmt(field, ch.to)}</b><label class="pl-pick" title="Accept this change"><input type="checkbox" name="pick" value="${`${i}:${ch.j}`}" form="pl-accept" checked></label></td>` : html`<td class="r">${fmt(field, l[field])}</td>`; };
    const dlg = (id, kind, title, { attachPdf = false, status = null } = {}) => { const d = PC.replyDraft(p, kind, sup?.email || ''); return html`<dialog id="${id}" class="rp-modal wh-dlg" aria-labelledby="${`${id}-t`}"><form method="post" action="${`${BASE}/${p.id}/send`}" data-busy>
      <input type="hidden" name="attach_pdf" value="${attachPdf ? '1' : ''}"><input type="hidden" name="status" value="${status || ''}">
      <div class="rp-top"><h2 id="${`${id}-t`}">${title}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
      <div class="wh-g2"><label>To <input name="to" value="${d.to.join(', ')}" required></label><label>Cc <input name="cc" value="${d.cc.join(', ')}"></label></div>
      <label>Subject <input name="subject" value="${d.subject}"></label><label>Message <textarea name="body" rows="9">${d.body}</textarea></label>
      ${attachPdf ? html`<p class="sub">📎 PO ${p.po} v${p.version || 1}.pdf — the updated lines below, generated by the portal.</p>` : ''}
      <div class="rp-acts"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">Send</button></div></form></dialog>`; };
    const banner = {
      changes: html`<div class="pl-ban warn"><div><b>${p.supplier_name || 'The supplier'} proposes ${nCh} change${nCh === 1 ? '' : 's'}</b><span>${p.summary || ''}</span></div>
        <div class="pl-acts"><form id="pl-accept" method="post" action="${`${BASE}/${p.id}/accept`}" class="inline"><button class="btn">Accept ticked changes</button></form><button type="button" class="btn ghost" data-open-dialog="pl-reject">Reject…</button><button type="button" class="link small" data-open-dialog="pl-reply">Reply…</button></div></div>`,
      confirmed: html`<div class="pl-ban ok"><div><b>Confirmed by ${p.supplier_name || 'the supplier'} as sent</b><span>${p.summary || ''}</span></div>
        <div class="pl-acts"><form method="post" action="${`${BASE}/${p.id}/approve`}" class="inline"><button class="btn">Approve order</button></form>${!p.docs?.signed_po || !p.docs?.pi ? html`<button type="button" class="link small" data-open-dialog="pl-docs">Ask for ${[!p.docs?.signed_po ? 'signed PO' : '', !p.docs?.pi ? 'PI' : ''].filter(Boolean).join(' + ')}…</button>` : ''}</div></div>`,
      replied: html`<div class="pl-ban plan"><div><b>${p.supplier_name || 'The supplier'} replied</b><span>${p.summary || ''}</span>${(p.questions || []).length ? html`<span>They ask: ${p.questions.join(' · ')}</span>` : ''}</div>
        <div class="pl-acts"><button type="button" class="btn" data-open-dialog="pl-reply">Reply…</button><form method="post" action="${`${BASE}/${p.id}/approve`}" class="inline"><button class="btn ghost" data-confirm="Approve without a clear confirmation?">Approve anyway</button></form></div></div>`,
      revised: html`<div class="pl-ban warn"><div><b>Version ${p.version} — changes accepted</b><span>Send the updated PO so the supplier signs this version.</span></div><div class="pl-acts"><button type="button" class="btn" data-open-dialog="pl-updated">Send updated PO…</button><form method="post" action="${`${BASE}/${p.id}/approve`}" class="inline"><button class="btn ghost" data-confirm="Approve now, without sending the updated PO?">Approve now</button></form></div></div>`,
      awaiting: html`<div class="pl-ban"><div><b>Waiting for ${p.supplier_name || 'the supplier'}</b><span>Sent ${sh(p.sent_at)} · ${daysSince(p.sent_at)} day${daysSince(p.sent_at) === 1 ? '' : 's'} without a reply</span></div><div class="pl-acts"><button type="button" class="btn ghost" data-open-dialog="pl-reply">Send a reminder…</button><form method="post" action="${`${BASE}/${p.id}/approve`}" class="inline"><button class="link small" data-confirm="Approve without the supplier's confirmation?">Approve without reply</button></form></div></div>`,
      approved: html`<div class="pl-ban done"><div><b>Approved ${sh(p.approved_at)}${p.approved_by ? ` by ${p.approved_by}` : ''}</b><span>The lines are in Purchase orders.</span></div><div class="pl-acts"><a class="btn ghost" href="${`/admin/orders/view?supplier=${p.supplier_id}&po=${encodeURIComponent(p.po)}`}">Open PO ${p.po} →</a>${!p.docs?.signed_po || !p.docs?.pi ? html`<button type="button" class="link small" data-open-dialog="pl-docs">Ask for ${[!p.docs?.signed_po ? 'signed PO' : '', !p.docs?.pi ? 'PI' : ''].filter(Boolean).join(' + ')}…</button>` : ''}</div></div>`,
    }[p.status] || '';
    const thread = [...(p.thread || [])].reverse();
    res.html(page({
      title: `PO ${p.po} · placement`, nav: adminNav('placement'), flash: takeFlash(req, res), wide: true, req,
      body: html`<p class="crumbs"><a href="${BASE}">PO placement</a> › ${p.supplier_name || 'Supplier'}</p>
        <div class="cp-head"><div><h1>PO ${p.po} <span class="cp-tag ${s[1]}">${s[0]}</span>${p.version > 1 ? html` <span class="sub">version ${p.version}</span>` : ''}</h1><p class="muted">${p.supplier_name || 'Supplier not recognised'} · ${(p.lines || []).length} lines · ${usd(PC.total(p.lines || []))} · sent ${sh(p.sent_at)}</p></div>
          ${p.status !== 'approved' && p.status !== 'cancelled' ? html`<form method="post" action="${`${BASE}/${p.id}/cancel`}" class="inline"><button class="link small" data-confirm="Cancel this PO placement? Nothing is sent to the supplier.">Cancel PO</button></form>` : ''}</div>
        ${!p.supplier_id ? html`<form method="post" action="${`${BASE}/${p.id}/supplier`}" class="pl-sup card"><b>Which supplier is this PO for?</b>${ddSel('supplier', '', [['', 'Choose…'], ...sups.map((x) => [x.id, x.name])])}<button class="btn small">Save</button></form>` : ''}
        ${banner}
        <section class="card"><div class="in-sh"><h3 class="in-h">Lines</h3>${nCh ? html`<span class="sub">Their changes: old value struck, new in amber · untick a change to keep ours</span>` : ''}</div>
          <div class="ss-wrap"><table class="ss-t pl-t"><thead><tr><th>SKU</th><th>Product</th><th class="r">Qty</th><th class="r">Price</th><th class="r">Amount</th><th class="r">Ready</th></tr></thead><tbody>
            ${p.lines.map((l, i) => html`<tr class="${(prop[i]?.changes || []).length ? 'chg' : ''}"><td class="cu-mono">${l.sku || '—'}</td><td>${l.product || '—'}</td>${cell(i, 'qty')}${cell(i, 'unit_price')}<td class="r">${usd((Number((prop[i]?.changes || []).find((c) => c.field === 'qty')?.to ?? l.qty) || 0) * (Number((prop[i]?.changes || []).find((c) => c.field === 'unit_price')?.to ?? l.unit_price) || 0))}</td>${cell(i, 'ready_date')}</tr>`)}
          </tbody><tfoot><tr><td colspan="4"><b>Total</b>${nCh ? html` <span class="sub">was ${usd(PC.total(p.lines))}</span>` : ''}</td><td class="r"><b>${usd(p.lines.reduce((a, l, i) => a + (Number((prop[i]?.changes || []).find((c) => c.field === 'qty')?.to ?? l.qty) || 0) * (Number((prop[i]?.changes || []).find((c) => c.field === 'unit_price')?.to ?? l.unit_price) || 0), 0))}</b></td><td></td></tr></tfoot></table></div></section>
        <section class="card"><div class="in-sh"><h3 class="in-h">Documents</h3></div><div class="dc-list">
          ${[['Our PO', p.docs?.po], ['Signed PO', p.docs?.signed_po], ['Proforma invoice (PI)', p.docs?.pi]].map(([k, f]) => (f ? html`<div class="dc-row"><span class="cp-ficon ${icoOf(f).toLowerCase()}">${icoOf(f)}</span><span class="dc-nc"><a class="dc-nm" href="${`${fileUrl(p, f)}&inline=1`}" target="_blank" rel="noopener">${f.name}</a></span><span class="dc-tc"><span class="dc-tg">${k}</span></span><span class="dc-d"></span><span class="dc-d">${f.size ? `${Math.max(1, Math.round(f.size / 1024))} KB` : ''}</span><a class="dc-dl" href="${fileUrl(p, f)}" aria-label="${`Download ${f.name}`}">⬇</a></div>` : html`<div class="dc-row pl-none"><span class="cp-ficon">—</span><span class="dc-nc"><span class="sub">${k} — not received yet</span></span></div>`))}</div></section>
        <details class="card pl-hist"><summary><b>Communication history</b> <span class="sub">${thread.length} message${thread.length === 1 ? '' : 's'} — click to show</span></summary>
          <ol class="pl-th">${thread.map((m) => html`<li class="${m.dir}"><span class="pl-dir">${m.dir === 'in' ? '↙' : m.dir === 'out' ? '↗' : '•'}</span><div><div class="pl-mh"><b>${m.dir === 'in' ? p.supplier_name || m.from : m.dir === 'out' ? 'You' : 'Note'}</b><span class="sub">${m.from && m.dir === 'in' ? m.from : m.to ? `to ${m.to}` : ''} · ${sh(m.at)}</span></div>
            ${m.summary ? html`<div class="pl-ms">${m.summary}</div>` : ''}${m.subject ? html`<div class="sub">${m.subject}</div>` : ''}
            ${(m.files || []).length ? html`<div class="pl-mf">${m.files.map((f) => html`<a href="${`${fileUrl(p, f)}&inline=1`}" target="_blank" rel="noopener">📎 ${f.name}</a>`)}</div>` : ''}
            ${m.text ? html`<details class="pl-mt"><summary class="link small">Show email</summary><pre>${m.text}</pre></details>` : ''}</div></li>`)}</ol></details>
        ${dlg('pl-reply', 'reply', `Reply · PO ${p.po}`)}${dlg('pl-reject', 'reject', `Reject the changes · PO ${p.po}`, { status: 'awaiting' })}${dlg('pl-updated', 'updated', `Send updated PO ${p.po} v${p.version || 1}`, { attachPdf: true, status: 'awaiting' })}${dlg('pl-docs', 'docs', `Ask for the signed PO / PI · PO ${p.po}`)}`,
    }));
  }));

  router.get(`${BASE}/:id/file`, G(async (req, res) => {
    const p = await one(req.params.id);
    const f = (p.thread || []).flatMap((m) => m.files || []).concat(Object.values(p.docs || {}).filter(Boolean)).find((x) => x.path === String(req.query.path || ''));
    if (!f) throw new HttpError(404, 'File not found');
    const buf = await db.docs.download(f.path); const type = f.type || 'application/octet-stream';
    const inline = req.query.inline === '1' && /^(image\/(png|jpeg|webp|gif)|application\/pdf)$/.test(type);
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(buf);
  }));
  const act = (name, fn) => router.post(`${BASE}/:id/${name}`, G(async (req, res) => {
    const { fields: f } = await parseForm(req); const p = await one(req.params.id);
    try { const m = await fn(p, f, req); if (m) flash(res, 'ok', m); } catch (e) { flash(res, 'warn', e.message); }
    res.redirect(`${BASE}/${p.id}`);
  }));
  act('approve', async (p, f, req) => { const r = await PC.approve(db, p, { by: by(req) }); return `PO ${p.po} approved — ${r.added} line${r.added === 1 ? '' : 's'} added to Purchase orders`; });
  act('accept', async (p, f, req) => { const picks = [].concat(f.pick || []).map(String); const r = await PC.acceptChanges(db, p, picks, { by: by(req) }); return `${r.n} change${r.n === 1 ? '' : 's'} accepted — send the updated PO`; });
  act('send', async (p, f, req) => {
    const list = (v) => String(v || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter((x) => /@/.test(x));
    await PC.sendToSupplier(db, config, p, { to: list(f.to), cc: list(f.cc), subject: String(f.subject || '').slice(0, 300), body: String(f.body || ''), attachPdf: f.attach_pdf === '1', status: f.status === 'awaiting' ? 'awaiting' : null, by: by(req) });
    return 'Sent';
  });
  act('supplier', async (p, f) => { const s = await db.get('suppliers', String(f.supplier || '')).catch(() => null); if (!s) throw new Error('Choose the supplier'); await db.update('po_placements', { id: p.id }, { supplier_id: s.id, supplier_name: s.name }); return `Supplier: ${s.name}`; });
  act('cancel', async (p, f, req) => { await db.update('po_placements', { id: p.id }, { status: 'cancelled', thread: [...(p.thread || []), { at: new Date().toISOString(), dir: 'note', summary: `Cancelled by ${by(req)}` }] }); await PC.clearFor(db, p.id); return `PO ${p.po} cancelled`; });

  // ── notifications ──
  router.get('/admin/notifications/count.json', G(async (req, res) => {
    let unread = 0; try { unread = (await db.list('notifications', { filters: { read_at: null } })).length; } catch { /* table missing */ }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ unread }));
  }));
  router.get('/admin/notifications', G(async (req, res) => {
    let list = []; try { list = await db.list('notifications', { order: 'created_at.desc', limit: 80 }); } catch (e) { if (!PC.isMissing(e)) throw e; }
    const todo = list.filter((n) => n.action && !n.done_at); const rest = list.filter((n) => !(n.action && !n.done_at));
    const item = (n) => html`<form method="post" action="${`/admin/notifications/${n.id}/open`}" class="nt-item ${n.read_at ? '' : 'unread'} ${n.action && !n.done_at ? 'todo' : ''}"><button><span class="nt-dot" aria-hidden="true"></span><span class="nt-t"><b>${n.title}</b>${n.body ? html`<span class="sub">${n.body}</span>` : ''}</span><span class="sub nt-at">${sh(n.created_at)}</span></button></form>`;
    res.html(page({
      title: 'Notifications', nav: adminNav('notifications'), flash: takeFlash(req, res), wide: true, req,
      body: html`<div class="cp-head"><div><h1>Notifications</h1><p class="muted">What needs you, newest first — the same messages go to Telegram.</p></div>${list.some((n) => !n.read_at) ? html`<form method="post" action="/admin/notifications/read-all" class="inline"><button class="btn ghost small">Mark all read</button></form>` : ''}</div>
        <section class="card"><div class="in-sh"><h3 class="in-h">Needs your action <span class="sub">${todo.length}</span></h3></div>${todo.length ? html`<div class="nt-list">${todo.map(item)}</div>` : html`<p class="d-empty">Nothing waiting for you.</p>`}</section>
        <section class="card"><div class="in-sh"><h3 class="in-h">Earlier</h3></div>${rest.length ? html`<div class="nt-list">${rest.map(item)}</div>` : html`<p class="d-empty">No notifications yet.</p>`}</section>`,
    }));
  }));
  router.post('/admin/notifications/:id/open', G(async (req, res) => {
    const n = await db.get('notifications', req.params.id).catch(() => null); if (!n) return res.redirect('/admin/notifications');
    if (!n.read_at) await db.update('notifications', { id: n.id }, { read_at: new Date().toISOString() });
    res.redirect(n.link && String(n.link).startsWith('/admin') ? n.link : '/admin/notifications');
  }));
  router.post('/admin/notifications/read-all', G(async (req, res) => {
    try { for (const n of await db.list('notifications', { filters: { read_at: null } })) await db.update('notifications', { id: n.id }, { read_at: new Date().toISOString() }); } catch { /* none */ }
    res.redirect('/admin/notifications');
  }));
};
