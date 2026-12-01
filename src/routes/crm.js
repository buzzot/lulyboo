'use strict';
// CRM: follow-up tasks per supplier, Today/Overdue list, month calendar, Telegram reminders.
//   /admin/crm            list (Overdue · Today · Next 7 days · Later)
//   /admin/crm/calendar   month calendar with the day's items below
//   POST /hooks/telegram  Telegram bot webhook (pairing, Done / Snooze buttons, /today)

const crypto = require('node:crypto');
const { html, raw, fmt } = require('../lib/html');
const { HttpError, parseForm, readBody, flash, takeFlash } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const C = require('../crm');
const H = require('../holidays');
const HV = require('../views/holidays');
const HOL_COLORS = [['#c2477f', '#f6d9e6', '#fbecf2', '#8e2558'], ['#2c6fb0', '#d8e6f4', '#ecf3fa', '#1f4f7f'], ['#2f8a63', '#d5eee0', '#ebf7f0', '#1f6146'], ['#b7791f', '#f5e3c4', '#fbf2e2', '#7d520f'], ['#7a52c7', '#e5dcf6', '#f2edfb', '#53358f'], ['#1f9bb0', '#d1edf2', '#e9f7fa', '#146a79'], ['#d0532f', '#f6dacf', '#fbede8', '#8f3418'], ['#5d6b7a', '#e1e5ea', '#f1f3f5', '#3b4652']];
const fmtShort = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const tg = require('../telegram');
const { ddSel } = require('./logistics-costs');

const REMIND = [[0, 'At the time'], [15, '15 min before'], [30, '30 min before'], [60, '1 hour before'], [120, '2 hours before'], [1440, '1 day before']];
const tyClass = (t) => `ty-${String(t).toLowerCase().replace(/[^a-z]/g, '')}`;
const safeBack = (b, fb) => (/^\/admin\/[\w\/?=&.#-]*$/.test(b || '') ? b : fb);
let botName = null;

module.exports = function crmRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);

  // ── Shared view pieces ──────────────────────────────────────
  const supplierOptions = (suppliers, selected) => html`<option value="">— General (no supplier) —</option>${suppliers.map((s) => html`<option value="${s.id}" ${s.id === selected ? raw('selected') : ''}>${s.name}</option>`)}`;

  function taskForm({ suppliers, date, back, supplierId = '', requestId = '', productId = '' }) {
    return html`<form method="post" action="/admin/crm/tasks" class="grid crm-form">
      <input type="hidden" name="back" value="${back}"><input type="hidden" name="request_id" value="${requestId}"><input type="hidden" name="product_id" value="${productId}">
      <label class="span2"><span class="lbl">What needs to happen</span><input name="title" required maxlength="300" placeholder="e.g. Chase sample shipment tracking number"></label>
      <div>${require('./samples').supplierPicker(suppliers, supplierId, { name: 'supplier_id', required: false, all: 'General (no supplier)' })}</div>
      <label><span class="lbl">Type</span>${ddSel('type', 'Follow-up', C.TASK_TYPES.map((x) => [x, x]))}</label>
      <label><span class="lbl">Date</span><input type="date" name="due_date" value="${date}" required></label>
      <label><span class="lbl">Time <i class="sub">optional · enables a Telegram ping</i></span><input type="time" name="due_time"></label>
      <label><span class="lbl">Ping me</span>${ddSel('remind_minutes', 15, REMIND)}</label>
      <label class="span2"><span class="lbl">Notes (optional)</span><input name="notes" maxlength="2000"></label>
      <div class="span2 cf-acts"><button class="btn">Add follow-up</button></div>
    </form>`;
  }

  async function requestRefs(db) {
    const rows = await db.list('info_requests', { select: 'id,ref' }).catch(() => []);
    const out = {};
    for (const r of rows) { if (r.ref) { out[r.id] = r.ref; out[r.ref] = r.id; } }
    return out;
  }

  function itemRow(i, { names, today, back, refs = {} }) {
    const titleRef = (String(i.title || '') + ' ' + String(i.notes || '')).match(/\bLB-\d{3,7}\b/);
    const reqId = i.request_id || (titleRef && refs[titleRef[0]]) || null;
    const late = i.due_date < today;
    const supplier = i.supplier_id ? html`<a href="/admin/suppliers/${i.supplier_id}">${names[i.supplier_id] || 'Supplier'}</a>` : html`<span class="muted">General</span>`;
    const doneUrl = i.kind === 'task' ? `/admin/crm/tasks/${i.id}/done` : `/admin/activities/${i.id}/done`;
    const snooze = (days, label) => html`<form method="post" action="/admin/crm/tasks/${i.id}/snooze" class="inline"><input type="hidden" name="back" value="${back}"><input type="hidden" name="days" value="${days}"><button class="link">${label}</button></form>`;
    return html`<li class="task ${tyClass(i.type)} ${late ? 'late' : ''}">
      <div class="t-main"><span class="date ${late ? 'late' : ''}">${C.dayName(i.due_date)}${i.due_time ? ' · ' + i.due_time : ''}</span>
        <span class="tag ${tyClass(i.type)}">${i.type}</span> <b title="${i.title}">${C.cleanTitle(i.title).title}</b> · ${supplier}${reqId ? html` · <a class="t-req" href="/admin/requests/${reqId}">${refs[reqId] ? `Open ${refs[reqId]}` : 'Open request'} ›</a>` : ''}${i.notes ? html`<div class="sub">${i.notes}</div>` : ''}</div>
      <div class="t-act">
        <form method="post" action="${doneUrl}" class="inline"><input type="hidden" name="back" value="${back}"><button class="link ok">✓ Done</button></form>
        ${i.kind === 'task' ? html`${snooze(1, '+1 day')}${snooze(7, '+1 week')}
          <details class="t-edit"><summary class="link">Edit</summary>
            <form method="post" action="/admin/crm/tasks/${i.id}/edit" class="grid crm-form"><input type="hidden" name="back" value="${back}">
              <label class="span2"><span class="lbl">Title</span><input name="title" value="${i.title}" required maxlength="300"></label>
              <label><span class="lbl">Date</span><input type="date" name="due_date" value="${i.due_date}" required></label>
              <label><span class="lbl">Time</span><input type="time" name="due_time" value="${i.due_time || ''}"></label>
              <div><button class="btn small">Save</button></div></form>
            <form method="post" action="/admin/crm/tasks/${i.id}/delete" class="inline" data-confirm="Delete this task?"><input type="hidden" name="back" value="${back}"><button class="link danger">Delete</button></form>
          </details>` : ''}
      </div></li>`;
  }

  const tabs = (active) => html`<div class="tabs"><a href="/admin/crm" class="${active === 'list' ? 'on' : ''}">List</a><a href="/admin/crm/calendar" class="${active === 'cal' ? 'on' : ''}">Calendar</a></div>`;

  // Used by the supplier page: this supplier's open items + a form to schedule one.
  router.crmWidget = async (supplierId, back) => {
    const [items, suppliers, names] = await Promise.all([C.openItems(db, { supplierId }), db.list('suppliers', { order: 'name.asc' }), C.supplierNames(db)]);
    const refs = await requestRefs(db);
    const today = C.localNow().date;
    return html`<section class="card" id="next-actions"><div class="head-row"><h2>Next actions</h2><a class="btn small ghost" href="/admin/crm/calendar">Calendar</a></div>
      ${items.length ? html`<ul class="tasks">${items.map((i) => itemRow(i, { names, today, back, refs }))}</ul>` : html`<p class="muted">Nothing scheduled with this supplier.</p>`}
      <details class="t-edit"><summary class="btn small">+ Schedule a follow-up</summary>${taskForm({ suppliers, date: today, back, supplierId })}</details></section>`;
  };

  // ── List ────────────────────────────────────────────────────
  const TY_ICON = { 'Follow-up': '↻', Call: '☎', Email: '✉', Meeting: '👥', Sample: '📦', Visit: '🏭', Other: '•' };
  const SNOOZE = [[1, 'Tomorrow'], [3, 'In 3 days'], [7, 'Next week']];
  const ago = (d, today) => { const n = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${d}T12:00:00Z`)) / 864e5); return n; };

  router.get('/admin/crm', G(async (req, res) => {
    const today = C.localNow().date;
    const supplierFilter = req.query.supplier || '';
    const view = ['overdue', 'today', 'week', 'later'].includes(req.query.view) ? req.query.view : '';
    const type = C.TASK_TYPES.includes(req.query.type) ? req.query.type : '';
    const q = String(req.query.q || '').trim().toLowerCase();
    const [all, suppliers, names, doneRows, st] = await Promise.all([
      C.openItems(db, { supplierId: supplierFilter || undefined }),
      db.list('suppliers', { select: 'id,name', order: 'name.asc' }),
      C.supplierNames(db),
      db.list('crm_tasks', { filters: { done: true }, order: 'done_at.desc', limit: 30 }),
      C.settingsRow(db),
    ]);
    const week = C.addDays(today, 7);
    const refs = await requestRefs(db);
    const match = (i) => (!type || i.type === type) && (!q || `${i.title} ${i.notes || ''} ${names[i.supplier_id] || ''} ${refs[i.request_id] || ''}`.toLowerCase().includes(q));
    const items = all.filter(match);
    const G4 = [
      ['overdue', 'Overdue', (i) => i.due_date < today, 'late'],
      ['today', 'Today', (i) => i.due_date === today, 'today'],
      ['week', 'Next 7 days', (i) => i.due_date > today && i.due_date <= week, ''],
      ['later', 'Later', (i) => i.due_date > week, ''],
    ];
    const n = Object.fromEntries(G4.map(([k, , f]) => [k, items.filter(f).length]));
    const weekAgo = C.addDays(today, -7);
    const doneWeek = doneRows.filter((d) => String(d.done_at || '').slice(0, 10) >= weekAgo).length;
    const qs = (patch) => { const u = new URLSearchParams(Object.entries({ supplier: supplierFilter, view, type, q, ...patch }).filter(([, v]) => v)); const t = u.toString(); return `/admin/crm${t ? `?${t}` : ''}`; };
    const back = qs({});
    const openBySup = {}; for (const i of all) if (i.supplier_id) openBySup[i.supplier_id] = (openBySup[i.supplier_id] || 0) + 1;
    const paired = !!st?.telegram_chat_id;

    const when = (i) => { const late = i.due_date < today; const d = ago(i.due_date, today);
      return html`<div class="${`cf-when ${late ? 'late' : i.due_date === today ? 'now' : ''}`}"><b>${i.due_date === today ? 'Today' : i.due_date === C.addDays(today, 1) ? 'Tomorrow' : fmtShort(i.due_date)}</b><span>${late ? `${d} day${d === 1 ? '' : 's'} late` : i.due_time ? i.due_time : i.due_date === today || i.due_date === C.addDays(today, 1) ? '' : new Date(`${i.due_date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })}</span></div>`; };
    const supCell = (i) => (i.supplier_id ? html`<span class="cf-sup" tabindex="0" data-popcard><a href="${`/admin/suppliers/${i.supplier_id}`}">${names[i.supplier_id] || 'Supplier'}</a><span class="or-pc-card"><b>${names[i.supplier_id] || 'Supplier'}</b><span>${openBySup[i.supplier_id] || 0} open follow-up${openBySup[i.supplier_id] === 1 ? '' : 's'}</span><a href="${qs({ supplier: i.supplier_id, view: '' })}">Show only this supplier</a><a href="${`/admin/suppliers/${i.supplier_id}`}">Open supplier →</a></span></span>` : html`<span class="cf-gen">General</span>`);
    const row = (i) => {
      const titleRef = (String(i.title || '') + ' ' + String(i.notes || '')).match(/\bLB-\d{3,7}\b/);
      const reqId = i.request_id || (titleRef && refs[titleRef[0]]) || null; const ct = C.cleanTitle(i.title);
      const doneUrl = i.kind === 'task' ? `/admin/crm/tasks/${i.id}/done` : `/admin/activities/${i.id}/done`;
      const hid = html`<input type="hidden" name="back" value="${back}">`;
      return html`<li class="${`cf-row ${tyClass(i.type)} ${i.due_date < today ? 'late' : ''}`}">
        ${when(i)}
        <span class="${`cf-ty ${tyClass(i.type)}`}" title="${i.type}" aria-label="${i.type}">${TY_ICON[i.type] || '•'}</span>
        <div class="cf-main"><div class="cf-t">${reqId || ct.ref ? html`<span class="cf-tt" tabindex="0" data-popcard>${ct.title}<span class="or-pc-card"><b>RFQ ${refs[reqId] || ct.ref}</b><span class="sub">${i.title}</span>${reqId ? html`<a href="${`/admin/requests/${reqId}`}">Open ${refs[reqId] || 'request'} →</a>` : ''}</span></span>` : ct.title}${i.notes ? html` <span class="cf-note" tabindex="0" data-popcard aria-label="Notes">≡<span class="or-pc-card"><b>Notes</b><span class="cf-nt">${i.notes}</span></span></span>` : ''}</div>
          <div class="cf-sub">${supCell(i)}${i.type !== 'Follow-up' ? html`<span class="cf-tyl">${i.type}</span>` : ''}${reqId ? html`<a class="t-req cf-ref" href="${`/admin/requests/${reqId}`}">${refs[reqId] || 'RFQ'}</a>` : ''}${i.due_time && i.kind === 'task' ? html`<span title="Telegram ping">🔔 ${(REMIND.find(([v]) => v === i.remind_minutes) || [0, 'at the time'])[1].toLowerCase()}</span>` : ''}${i.kind === 'act' ? html`<span>from the supplier timeline</span>` : ''}</div></div>
        <div class="cf-act">
          <form method="post" action="${doneUrl}" class="inline">${hid}<button class="cf-done" title="Mark done" aria-label="${`Done: ${i.title}`}">✓</button></form>
          ${i.kind === 'task' ? html`<details class="dd cf-dd" data-dd><summary class="cf-btn" title="Snooze">Snooze ▾</summary><div class="dd-menu">${SNOOZE.map(([d, l]) => html`<form method="post" action="${`/admin/crm/tasks/${i.id}/snooze`}">${hid}<input type="hidden" name="days" value="${d}"><button>${l}<small>${fmtShort(C.addDays(i.due_date < today ? today : i.due_date, d))}</small></button></form>`)}</div></details>
            <button type="button" class="cf-btn cf-more" data-open-dialog="${`fu-e-${i.id}`}" title="Edit" aria-label="${`Edit ${i.title}`}">✎</button>` : ''}
        </div></li>`;
    };
    const editDlg = (i) => html`<dialog id="${`fu-e-${i.id}`}" class="rp-modal cf-dlg" aria-labelledby="${`fu-e-${i.id}-t`}"><form method="post" action="${`/admin/crm/tasks/${i.id}/edit`}"><input type="hidden" name="back" value="${back}">
      <div class="rp-top"><h2 id="${`fu-e-${i.id}-t`}">Edit follow-up</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
      <label><span class="lbl">What needs to happen</span><input name="title" value="${i.title}" required maxlength="300"></label>
      <div class="cf-g2"><label><span class="lbl">Date</span><input type="date" name="due_date" value="${i.due_date}" required></label><label><span class="lbl">Time</span><input type="time" name="due_time" value="${i.due_time || ''}"></label></div>
      <div class="rp-acts cf-acts"><button class="btn">Save</button><button type="button" class="btn ghost" data-close-dialog>Cancel</button></div></form>
      <form method="post" action="${`/admin/crm/tasks/${i.id}/delete`}" class="cf-del" data-confirm="Delete this follow-up?"><input type="hidden" name="back" value="${back}"><button class="link danger">Delete</button></form></dialog>`;
    const SHOW = 8;
    const group = ([k, label, f, cls]) => {
      if (view && view !== k) return '';
      const xs = items.filter(f); if (!xs.length) return '';
      const head = html`<div class="cf-gh"><h3>${label} <span>${xs.length}</span></h3>${k === 'overdue' ? html`<span class="sub">oldest ${fmtShort(xs[0].due_date)}</span><form method="post" action="/admin/crm/tasks/overdue-today" class="inline cf-bulk" data-confirm="${`Move all ${xs.length} overdue follow-ups to today?`}"><input type="hidden" name="back" value="${back}">${supplierFilter ? html`<input type="hidden" name="supplier" value="${supplierFilter}">` : ''}<button class="link small">Move all to today</button></form>` : ''}</div>`;
      return html`<section class="${`cf-group ${cls}`}">${head}<ul class="cf-list">${xs.slice(0, view ? 500 : SHOW).map(row)}</ul>${!view && xs.length > SHOW ? html`<details class="cf-more-rows"><summary>Show ${xs.length - SHOW} more</summary><ul class="cf-list">${xs.slice(SHOW).map(row)}</ul></details>` : ''}</section>`;
    };
    const tile = (k, big, label, cls = '') => html`<a class="${`pr-kpi ${cls} ${view === k ? 'on' : ''}`}" href="${qs({ view: view === k ? '' : k })}"><b>${big}</b><span>${label}</span></a>`;
    const shown = view ? items.filter(G4.find((g) => g[0] === view)[2]).length : items.length;
    res.html(page({
      title: 'Follow-ups', nav: adminNav('crm'), flash: takeFlash(req, res), wide: true,
      body: html`<div class="pr-head"><div><h1>Follow-ups</h1><p class="sub">Calls, emails, samples and visits to chase — with Telegram pings${paired ? '' : ' once connected'}.</p></div>
        <div class="pr-hacts">${tabs('list')}<a class="${`cf-tg ${paired ? 'on' : ''}`}" href="#reminders" title="${paired ? `Telegram connected — morning summary ${C.digestHourLabel()} and pings before timed items` : 'Connect Telegram for reminders'}">${paired ? '✓ Telegram' : 'Telegram off'}</a><button type="button" class="btn" data-open-dialog="fu-new">+ New follow-up</button></div></div>
      <div class="pr-kpis">${tile('overdue', n.overdue, 'overdue', n.overdue ? 'bad' : '')}${tile('today', n.today, 'due today', n.today ? 'warn' : '')}${tile('week', n.week, 'next 7 days')}${tile('later', n.later, 'later')}
        <span class="pr-kpi plain"><b class="${doneWeek ? 'pos' : ''}">${doneWeek}</b><span>done this week</span></span></div>
      <div class="cf-filters">
        <form method="get" class="cf-sf">${view ? html`<input type="hidden" name="view" value="${view}">` : ''}${type ? html`<input type="hidden" name="type" value="${type}">` : ''}${q ? html`<input type="hidden" name="q" value="${q}">` : ''}${require('./samples').supplierPicker(suppliers, supplierFilter || '', { name: 'supplier', required: false, all: 'All suppliers', submit: true, cls: 'pick1-filter' })}</form>
        <form method="get" class="cf-q">${supplierFilter ? html`<input type="hidden" name="supplier" value="${supplierFilter}">` : ''}${view ? html`<input type="hidden" name="view" value="${view}">` : ''}${type ? html`<input type="hidden" name="type" value="${type}">` : ''}<input type="search" name="q" value="${q}" placeholder="Search title, notes, supplier, LB-…" aria-label="Search follow-ups"></form>
        <div class="cf-types" role="group" aria-label="Type">${[['', 'All'], ...C.TASK_TYPES.map((t) => [t, t])].map(([v, l]) => html`<a class="${`cf-chip ${type === v ? 'on' : ''} ${v ? tyClass(v) : ''}`}" href="${qs({ type: type === v ? '' : v })}">${v ? html`<i>${TY_ICON[v]}</i>` : ''}${l}</a>`)}</div>
        ${supplierFilter || view || type || q ? html`<a class="link small" href="/admin/crm">Clear</a>` : ''}
      </div>
      <section class="card cf-card">${items.length && shown ? G4.map(group) : html`<p class="cf-empty">${all.length ? 'Nothing matches — ' : 'Nothing scheduled. '}<a href="${all.length ? '/admin/crm' : '#'}" ${all.length ? '' : raw('data-open-dialog="fu-new"')}>${all.length ? 'show all' : 'Add your first follow-up'}</a>.</p>`}</section>
      ${doneRows.length ? html`<details class="card cf-donec"><summary><b>Recently completed</b> <span class="sub">${doneRows.length > 8 ? 'last 8' : doneRows.length}</span></summary><ul class="cf-dl">${doneRows.slice(0, 8).map((d) => html`<li><span>${fmtShort(String(d.done_at || d.due_date).slice(0, 10))}</span><b>${d.title}</b><span class="sub">${names[d.supplier_id] || 'General'}</span></li>`)}</ul></details>` : ''}
      ${await remindersCard(st)}
      <dialog id="fu-new" class="rp-modal cf-dlg" aria-labelledby="fu-new-t"><div class="rp-top"><h2 id="fu-new-t">New follow-up or appointment</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>${taskForm({ suppliers, date: today, back, supplierId: supplierFilter })}</dialog>
      ${(view ? items.filter(G4.find((g) => g[0] === view)[2]) : items).filter((i) => i.kind === 'task').map(editDlg)}`,
    }));
  }));

  // bulk: every overdue follow-up (tasks and supplier-timeline follow-ups) moves to today
  router.post('/admin/crm/tasks/overdue-today', G(async (req, res) => {
    const { fields: f } = await parseForm(req); const today = C.localNow().date;
    const items = (await C.openItems(db, { supplierId: f.supplier || undefined })).filter((i) => i.due_date < today);
    for (const i of items) {
      if (i.kind === 'task') await db.update('crm_tasks', { id: i.id }, { due_date: today, reminded_at: null });
      else await db.update('supplier_activities', { id: i.id }, { follow_up_date: today });
    }
    flash(res, 'ok', `${items.length} follow-up${items.length === 1 ? '' : 's'} moved to today`);
    res.redirect(safeBack(f.back, '/admin/crm'));
  }));

  async function remindersCard(st) {
    const paired = !!st?.telegram_chat_id;
    let link = null;
    if (tg.enabled() && st?.telegram_pair_code) {
      try { botName ||= (await tg.getMe()).username; link = `https://t.me/${botName}?start=${st.telegram_pair_code}`; } catch { /* shown below */ }
    }
    return html`<section class="card" id="reminders"><h2>Telegram reminders</h2>
      ${!tg.enabled() ? html`<p class="muted">Not set up. Create a bot with <b>@BotFather</b> in Telegram, then add its token as <code>TELEGRAM_BOT_TOKEN</code> in Railway and redeploy.</p>` : paired ? html`
        <p>✅ Connected. You get a summary every morning (${C.digestHourLabel()} ${C.tzOf()}) and a ping before timed items, with Done / +1 day / +1 week buttons.</p>
        <div class="form-actions"><form method="post" action="/admin/crm/telegram/test" class="inline"><button class="btn small ghost">Send a test message</button></form>
        <form method="post" action="/admin/crm/telegram/disconnect" class="inline" data-confirm="Disconnect Telegram reminders?"><button class="link danger">Disconnect</button></form></div>` : link ? html`
        <p>Open this link on your phone (or computer with Telegram) and press <b>Start</b>:</p><p><a class="btn" href="${link}" target="_blank" rel="noopener">Connect Telegram</a></p>
        <p class="muted small">After pressing Start the bot says “Connected”. Reload this page to confirm.</p>` : html`
        <p class="muted">Get the morning summary and timed pings on your phone.</p>
        <form method="post" action="/admin/crm/telegram/connect"><button class="btn small">Connect Telegram</button></form>`}
    </section>`;
  }

  // ── Calendar ────────────────────────────────────────────────
  router.get('/admin/crm/calendar', G(async (req, res) => {
    const today = C.localNow().date;
    let month = /^\d{4}-\d{2}$/.test(req.query.m || '') ? req.query.m : today.slice(0, 7);
    const first = `${month}-01`;
    const dow = new Date(first + 'T00:00:00Z').getUTCDay();
    const gridStart = C.addDays(first, -dow);
    const gridEnd = C.addDays(gridStart, 41);
    const prev = C.addDays(first, -1).slice(0, 7);
    const next = C.addDays(first, 32).slice(0, 7);
    const day = C.isDate(req.query.day) ? req.query.day : (today.startsWith(month) ? today : first);
    const [tasks, acts, legacy, suppliers, names, reqRows] = await Promise.all([
      db.list('crm_tasks', { filters: { due_date: ['gte', gridStart] }, order: 'due_date.asc' }),
      db.list('supplier_activities', { filters: { activity_date: ['gte', gridStart] }, order: 'activity_date.asc' }),
      db.list('supplier_activities', { filters: { done: false, follow_up_date: ['gte', gridStart] } }),
      db.list('suppliers', { order: 'name.asc' }),
      C.supplierNames(db),
      db.list('info_requests', { select: 'id,ref' }),
    ]);
    const supUsers = await db.list('supplier_users', { select: 'supplier_id,email,status' }).catch(() => []);
    const reqByRef = Object.fromEntries(reqRows.map((r) => [r.ref, r.id]));
    // supplier holidays: closures as bands across days, cut-offs as one-day flags
    let holidays = []; let holMissing = false;
    try { holidays = await db.list('supplier_holidays', { order: 'factory_from.asc' }); } catch (e) { if (/supplier_holidays|PGRST20[45]|relation/i.test(e.message)) holMissing = true; else throw e; }
    const holSup = [...new Set(holidays.map((h) => h.supplier_id))];
    const holColor = Object.fromEntries(holSup.map((id, i) => [id, HOL_COLORS[i % HOL_COLORS.length]]));
    const holEv = holidays.flatMap((h) => H.events(h).map((e) => ({ ...e, h })));
    const holOn = (date) => holEv.filter((e) => e.from <= date && e.to >= date);
    const entries = []; // {date, time, kind: 'open'|'done'|'log', ...}
    for (const x of tasks) if (x.due_date <= gridEnd) entries.push({ date: x.due_date, time: x.due_time, state: x.done ? 'done' : 'open', raw: { kind: 'task', ...x }, label: C.cleanTitle(x.title).title, type: x.type, supplier_id: x.supplier_id });
    for (const a of legacy) if (a.follow_up_date <= gridEnd) entries.push({ date: a.follow_up_date, state: 'open', raw: { kind: 'act', id: a.id, supplier_id: a.supplier_id, title: a.summary, type: 'Follow-up', due_date: a.follow_up_date, due_time: null }, label: a.summary, type: 'Follow-up', supplier_id: a.supplier_id });
    for (const a of acts) if (a.activity_date <= gridEnd && !(a.summary || '').startsWith('Done: ')) entries.push({ date: a.activity_date, state: 'log', label: a.summary, type: a.type, supplier_id: a.supplier_id });
    const byDate = new Map();
    for (const e of entries) (byDate.get(e.date) || byDate.set(e.date, []).get(e.date)).push(e);
    for (const l of byDate.values()) l.sort((a, b) => `${a.time || '99'}`.localeCompare(`${b.time || '99'}`));

    const weeks = [];
    const holPiece = (sg, date) => {
      const [c, bg1, bg2, fg] = holColor[sg.h.supplier_id];
      const label = sg.kind === 'flag' ? `${sg.ic} ${sg.en}` : `${sg.en}${sg.from < date ? ' (cont.)' : ` · ${fmtShort(sg.from)}–${fmtShort(sg.to)}`}`;
      const first = date === sg.from || sg.a === 0 && date === C.addDays(gridStart, sg.w * 7);
      const n = first ? sg.b - (date === sg.from ? sg.a : 0) + 1 : 1; // days this piece's label may run across
      return html`<button type="button" class="hb hb-${sg.kind} ${date === sg.from ? 'hb-s' : ''} ${date === sg.to ? 'hb-e' : ''} ${n > 1 ? 'hb-lab' : ''}" data-n="${n}" style="--c:${c};--b1:${bg1};--b2:${bg2};--f:${fg}" data-sup="${sg.h.supplier_id}" data-hol-edit="${HV.editData(sg.h)}"
        title="${`${names[sg.h.supplier_id] || 'Supplier'} · ${sg.h.name}: ${sg.en} ${sg.from === sg.to ? fmtShort(sg.from) : `${fmtShort(sg.from)} – ${fmtShort(sg.to)}`}`}">${first ? html`<span style="${n > 1 ? `--n:${n}` : ''}">${names[sg.h.supplier_id] || 'Supplier'} · ${label}</span>` : raw('&nbsp;')}</button>`;
    };
    for (let w = 0; w < 6; w++) {
      const ws = C.addDays(gridStart, w * 7); const we = C.addDays(ws, 6);
      const segs = holEv.filter((e) => e.from <= we && e.to >= ws).map((e) => ({ ...e, w, a: e.from < ws ? 0 : Math.round((Date.parse(e.from) - Date.parse(ws)) / 864e5), b: e.to > we ? 6 : Math.round((Date.parse(e.to) - Date.parse(ws)) / 864e5) }))
        .sort((x, y) => (y.b - y.a) - (x.b - x.a) || x.a - y.a);
      const lanes = [];
      for (const sg of segs) { let l = 0; while ((lanes[l] || []).some((o) => !(sg.b < o.a || sg.a > o.b))) l++; (lanes[l] = lanes[l] || []).push(sg); sg.l = l; }
      const cells = [];
      for (let d = 0; d < 7; d++) {
        const date = C.addDays(gridStart, w * 7 + d);
        const list = byDate.get(date) || [];
        const holHtml = lanes.length ? html`<div class="hlanes">${lanes.map((ln) => { const sg = ln.find((x) => x.a <= d && x.b >= d); return sg ? holPiece(sg, date) : html`<span class="hb-sp"></span>`; })}</div>` : '';
        const chips = list.slice(0, 3).map((e) => html`<a class="chip ${tyClass(e.type)} ${e.state}" href="/admin/crm/calendar?m=${month}&day=${date}#day" title="${e.type}: ${e.label}${names[e.supplier_id] ? ' — ' + names[e.supplier_id] : ''}">${e.time ? e.time + ' ' : ''}${e.label}${names[e.supplier_id] ? ' · ' + names[e.supplier_id] : ''}</a>`);
        cells.push(html`<td class="${date.slice(0, 7) !== month ? 'out' : ''} ${date === today ? 'today' : ''} ${date === day ? 'sel' : ''}">
          <a class="dnum" href="/admin/crm/calendar?m=${month}&day=${date}">${Number(date.slice(8))}</a>${holHtml}<div class="cal-acts">${chips}</div>${list.length > 3 ? html`<a class="more cal-acts" href="/admin/crm/calendar?m=${month}&day=${date}">+${list.length - 3} more</a>` : ''}</td>`);
      }
      weeks.push(html`<tr>${cells}</tr>`);
    }
    const monthLabel = new Date(first + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const dayList = byDate.get(day) || [];
    const back = `/admin/crm/calendar?m=${month}&day=${day}`;
    res.html(page({
      title: 'CRM calendar', nav: adminNav('calendar'), flash: takeFlash(req, res), wide: true,
      body: html`<div class="head-row"><h1>CRM</h1>${tabs('cal')}</div>
      <div class="cal-nav"><a class="btn small ghost" href="/admin/crm/calendar?m=${prev}">←</a><b>${monthLabel}</b><a class="btn small ghost" href="/admin/crm/calendar?m=${next}">→</a><a class="btn small ghost" href="/admin/crm/calendar">Today</a>
        <span class="legend">${C.TASK_TYPES.map((x) => html`<span class="chip ${tyClass(x)}">${x}</span>`)}<span class="chip log">Logged activity</span></span></div>
      ${holMissing ? html`<p class="flash warn">Run the supplier holidays SQL in Supabase to show supplier holidays (supabase/schema.sql, "Supplier holidays").</p>` : ''}
      <div class="cal-filters" data-cal-filters>
        <b>Show</b>
        <button type="button" class="cf on" data-cal-toggle="act">CRM activities</button>
        <button type="button" class="cf on" data-cal-toggle="hol">🏮 Supplier holidays</button>
        ${holSup.length ? html`<span class="cf-sep"></span>${holSup.map((id) => html`<button type="button" class="cf sup on" data-cal-sup="${id}" style="--c:${holColor[id][0]}"><i></i>${names[id] || 'Supplier'}</button>`)}` : ''}
        <button type="button" class="btn small cf-add" data-hol-open>+ Supplier holidays</button>
      </div>
      <div class="table-wrap"><table class="cal"><thead><tr>${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => html`<th>${d}</th>`)}</tr></thead><tbody>${weeks}</tbody></table></div>
      ${(() => {
        const ty = H.targetYear(today);
        const up = holEv.filter((e) => e.from >= today && e.from <= C.addDays(today, 120)).sort((a, b) => a.from.localeCompare(b.from)).slice(0, 80);
        const upKind = (e) => (e.kind === 'flag' ? (String(e.field).startsWith('order') ? 'order' : 'ship') : e.kind);
        const upSup = [...new Set(up.map((e) => e.h.supplier_id))].map((id) => ({ id, name: names[id] || 'Supplier' })).sort((a, b) => a.name.localeCompare(b.name));
        const active = suppliers.filter((x) => x.crm_status === 'Active' && !x.archived_at);
        const done = active.filter((x) => Number(x.holidays_confirmed_year) === ty);
        const todo = active.filter((x) => Number(x.holidays_confirmed_year) !== ty);
        return html`<div class="hol-side">
          <section class="card" data-hol-upcard><h2>Supplier holidays · coming up</h2>
            ${up.length ? html`<div class="up-bar">
              ${[['order', '⛔', 'Order cut-off'], ['ship', '🚢', 'Shipping'], ['factory', '🏭', 'Factory'], ['office', '🏢', 'Office']].filter(([k]) => up.some((e) => upKind(e) === k)).map(([k, ic, l]) => html`<button type="button" class="cf on" data-up-kind="${k}" aria-pressed="true"><span aria-hidden="true">${ic}</span>${l}</button>`)}
              ${upSup.length > 1 ? html`<span class="cf-sep"></span><div class="up-sup" data-up-sup>
                <button type="button" class="cf up-sup-btn" data-up-sup-btn aria-haspopup="true" aria-expanded="false"><span data-up-sup-label>All suppliers</span><span aria-hidden="true">▾</span></button>
                <div class="up-sup-pop" data-up-sup-pop hidden>
                  <input type="search" placeholder="Search suppliers" data-up-sup-q autocomplete="off">
                  <div class="up-sup-acts"><button type="button" class="link" data-up-sup-all>Select all</button><button type="button" class="link" data-up-sup-none>Clear</button></div>
                  <ul>${upSup.map((x) => html`<li><label><input type="checkbox" value="${x.id}" checked data-up-sup-cb><i style="background:${holColor[x.id][0]}"></i><span>${x.name}</span></label></li>`)}</ul>
                </div></div>` : ''}
            </div>` : ''}
            ${up.length ? html`<ul class="hol-up">${up.map((e) => { const days = Math.round((Date.parse(e.from) - Date.parse(today)) / 864e5); return html`<li data-sup="${e.h.supplier_id}" data-kind="${upKind(e)}"><div class="d"><b>${fmtShort(e.from)}</b><small>${days ? `${days} d` : 'today'}</small></div>
              <div><div class="${e.kind === 'flag' && e.field?.startsWith('order') && days <= 30 ? 'soon' : ''}">${e.kind === 'flag' ? `${e.ic} ${e.en}` : `${e.kind === 'factory' ? '🏭 Factory' : '🏢 Office'} closed until ${fmtShort(e.to)}`}</div><div class="sub"><i style="background:${holColor[e.h.supplier_id][0]}"></i>${names[e.h.supplier_id] || 'Supplier'} · ${e.h.name}</div></div></li>`; })}</ul><p class="hol-up-none muted" data-hol-upnone hidden>Nothing matches these filters.</p><button type="button" class="link hol-up-more" data-hol-upmore hidden></button>` : html`<p class="muted">No supplier deadlines in the next 4 months.${holidays.length ? '' : ' Add a supplier holiday notice to see them here.'}</p>`}
          </section>
          <section class="card"><h2>${ty} schedules confirmed by suppliers</h2>
            <p><b>${done.length}</b> of ${active.length} active supplier${active.length === 1 ? '' : 's'} confirmed${done.length ? html` · ${done.map((x) => x.name).slice(0, 4).join(', ')}${done.length > 4 ? '…' : ''}` : ''}</p>
            ${todo.length ? html`<p class="sub">Not yet: ${todo.slice(0, 5).map((x) => x.name).join(', ')}${todo.length > 5 ? ` +${todo.length - 5}` : ''}</p>` : ''}
            <button type="button" class="btn small ghost" data-rem-open>✉ Email reminder…</button>
          </section></div>`;
      })()}
      <section class="card" id="day"><h2>${C.dayName(day)}</h2>
        ${holOn(day).length ? html`<ul class="hol-day">${holOn(day).map((e) => html`<li data-sup="${e.h.supplier_id}"><i style="background:${holColor[e.h.supplier_id][0]}"></i><b>${names[e.h.supplier_id] || 'Supplier'}</b> · ${e.h.name}: ${e.kind === 'flag' ? `${e.ic} ${e.en}` : `${e.en} ${fmtShort(e.from)} – ${fmtShort(e.to)}`}
          <button type="button" class="link small" data-hol-edit="${HV.editData(e.h)}">Edit</button>${e.h.file_name ? html` · <a class="small" href="/admin/crm/holidays/${e.h.id}/file" target="_blank" rel="noopener">Notice</a>` : ''}</li>`)}</ul>` : ''}
        ${dayList.length ? html`<ul class="tasks">${dayList.map((e) => e.raw ? itemRow(e.raw, { names, today, back }) : html`<li class="task log"><div class="t-main"><span class="tag ${tyClass(e.type)}">${e.type}</span> <span class="muted">logged</span><div>${e.label}</div>
          <div class="sub">${e.supplier_id ? html`<a href="/admin/suppliers/${e.supplier_id}">${names[e.supplier_id]}</a>` : 'General'}${(() => { const ref = (String(e.label).match(/\bLB-\d{3,7}\b/) || [])[0]; return ref && reqByRef[ref] ? html` · <a href="/admin/requests/${reqByRef[ref]}">Open request ${ref}</a>` : ''; })()}</div></div></li>`)}</ul>` : html`<p class="muted">Nothing on this day.</p>`}
        ${dayList.some((e) => e.state === 'done') ? html`<p class="muted small">Completed tasks are shown struck through in the calendar.</p>` : ''}
        <h3>Schedule something on this day</h3>${taskForm({ suppliers, date: day, back })}</section>
      ${HV.remindDialog({ year: H.targetYear(today), suppliers: suppliers.filter((x) => !x.archived_at && !/^pending:/i.test(String(x.name || '').trim())), users: supUsers, back })}
      ${HV.holidayDialog({ action: '/admin/crm/holidays', readUrl: '/admin/crm/holidays/read', suppliers: suppliers.filter((x) => (x.active !== false && !/^pending:/i.test(String(x.name || '').trim())) || holidays.some((h) => h.supplier_id === x.id)), deleteBase: '/admin/crm/holidays', back, remind: true })}`,
    }));
  }));

  // ── Task actions ────────────────────────────────────────────
  router.post('/admin/crm/tasks', G(async (req, res) => {
    const { fields: f } = await parseForm(req);
    const back = safeBack(f.back, '/admin/crm');
    const title = String(f.title || '').trim();
    if (!title) { flash(res, 'error', 'Please say what needs to happen'); return res.redirect(back); }
    let supplier_id = null;
    if (f.supplier_id) { const s = await db.get('suppliers', f.supplier_id); if (!s) { flash(res, 'error', 'Supplier not found'); return res.redirect(back); } supplier_id = s.id; }
    const remind = Number(f.remind_minutes);
    await db.insert('crm_tasks', {
      supplier_id, title: title.slice(0, 300), notes: String(f.notes || '').trim().slice(0, 2000) || null,
      product_id: f.product_id || null, request_id: f.request_id || null,
      type: C.TASK_TYPES.includes(f.type) ? f.type : 'Follow-up',
      due_date: C.isDate(f.due_date) ? f.due_date : C.localNow().date,
      due_time: C.isTime(f.due_time) ? f.due_time : null,
      remind_minutes: REMIND.some(([v]) => v === remind) ? remind : 15,
    });
    flash(res, 'ok', 'Added');
    res.redirect(back);
  }));
  const withTask = (fn) => G(async (req, res) => {
    const x = await db.get('crm_tasks', req.params.id);
    if (!x) throw new HttpError(404, 'Task not found');
    const { fields } = await parseForm(req);
    await fn(x, fields, req, res);
    res.redirect(safeBack(fields.back, '/admin/crm'));
  });
  router.post('/admin/crm/tasks/:id/done', withTask(async (x) => { await C.completeTask(db, x.id); }));
  router.post('/admin/crm/tasks/:id/snooze', withTask(async (x, f) => { await C.snoozeTask(db, x.id, [1, 3, 7].includes(Number(f.days)) ? Number(f.days) : 1); }));
  router.post('/admin/crm/tasks/:id/edit', withTask(async (x, f) => {
    const patch = {};
    if (String(f.title || '').trim()) patch.title = String(f.title).trim().slice(0, 300);
    if (C.isDate(f.due_date)) patch.due_date = f.due_date;
    patch.due_time = C.isTime(f.due_time) ? f.due_time : null;
    if (patch.due_date !== x.due_date || patch.due_time !== x.due_time) patch.reminded_at = null;
    await db.update('crm_tasks', { id: x.id }, patch);
  }));
  router.post('/admin/crm/tasks/:id/delete', withTask(async (x) => { await db.remove('crm_tasks', { id: x.id }); }));

  // ── Telegram setup (admin) ──────────────────────────────────
  router.post('/admin/crm/telegram/connect', G(async (req, res) => {
    if (!tg.enabled()) { flash(res, 'error', 'Set TELEGRAM_BOT_TOKEN first'); return res.redirect('/admin/crm#reminders'); }
    if (!config.publicUrl.startsWith('https://')) { flash(res, 'error', 'Telegram needs a public https address (set PUBLIC_URL)'); return res.redirect('/admin/crm#reminders'); }
    try {
      await tg.setWebhook(`${config.publicUrl}/hooks/telegram`, tg.webhookSecret(config));
      botName = (await tg.getMe()).username;
    } catch (e) { flash(res, 'error', `Telegram said: ${e.message}`); return res.redirect('/admin/crm#reminders'); }
    await db.update('settings', { id: 1 }, { telegram_pair_code: crypto.randomBytes(5).toString('hex') });
    res.redirect('/admin/crm#reminders');
  }));
  router.post('/admin/crm/telegram/test', G(async (req, res) => {
    const st = await C.settingsRow(db);
    try { await tg.sendMessage(st.telegram_chat_id, '✅ Test from Lulyboo CRM. Reminders are working.'); flash(res, 'ok', 'Test message sent'); } catch (e) { flash(res, 'error', e.message); }
    res.redirect('/admin/crm#reminders');
  }));
  router.post('/admin/crm/telegram/disconnect', G(async (req, res) => {
    await db.update('settings', { id: 1 }, { telegram_chat_id: null, telegram_pair_code: null });
    try { await tg.deleteWebhook(); } catch { /* ignore */ }
    flash(res, 'ok', 'Telegram disconnected');
    res.redirect('/admin/crm#reminders');
  }));

  // ── Telegram bot webhook ────────────────────────────────────
  router.post('/hooks/telegram', async (req, res) => {
    if (!tg.enabled() || !tg.safeEqual(req.headers['x-telegram-bot-api-secret-token'] || '', tg.webhookSecret(config))) return res.json({ error: 'not found' }, 404);
    let u; try { u = JSON.parse((await readBody(req, 1_000_000)).toString('utf8')); } catch { return res.json({ error: 'bad json' }, 400); }
    try { await handleUpdate(u); } catch (e) { console.error('Telegram update failed:', e.message); }
    res.json({ ok: true });
  });

  async function handleUpdate(u) {
    const st = await C.settingsRow(db);
    const reply = (chat, text, o) => tg.sendMessage(chat, text, o).catch((e) => console.error('Telegram send failed:', e.message));

    if (u.callback_query) {
      const q = u.callback_query; const chat = q.message?.chat?.id;
      if (!st?.telegram_chat_id || String(chat) !== String(st.telegram_chat_id)) return;
      const pay = await require('../payments').handleCallback(db, q.data, config).catch((e) => `Failed: ${e.message}`);
      if (pay) { await tg.answerCallback(q.id, pay); await tg.editMessage(chat, q.message.message_id, `${q.message.text ? tg.escapeHtml(q.message.text) : ''}\n\n${pay}`); return; }
      const m = /^(d|s1|s7):([0-9a-f-]{36})$/.exec(q.data || '');
      if (!m) return tg.answerCallback(q.id);
      const task = await db.get('crm_tasks', m[2]);
      if (!task) return tg.answerCallback(q.id, 'Task not found');
      let note;
      if (m[1] === 'd') { await C.completeTask(db, task.id); note = '✅ Done'; }
      else { const r = await C.snoozeTask(db, task.id, m[1] === 's1' ? 1 : 7); note = `💤 Moved to ${r.due_date}`; }
      await tg.answerCallback(q.id, note);
      await tg.editMessage(chat, q.message.message_id, `${q.message.text ? tg.escapeHtml(q.message.text) : ''}\n\n${note}`);
      return;
    }

    const msg = u.message; if (!msg?.text) return;
    const chat = msg.chat.id; const text = msg.text.trim();
    const start = /^\/start(?:@\w+)?(?:\s+(\S+))?$/i.exec(text);
    if (start) {
      const code = start[1] || '';
      if (st?.telegram_pair_code && code && tg.safeEqual(code, st.telegram_pair_code)) {
        await db.update('settings', { id: 1 }, { telegram_chat_id: String(chat), telegram_pair_code: null });
        return reply(chat, '✅ <b>Connected.</b> You will get a summary each morning and a ping before timed items.\n\nCommands: /today · /overdue · /week');
      }
      if (st?.telegram_chat_id && String(chat) === String(st.telegram_chat_id)) return reply(chat, 'Already connected. Try /today.');
      return reply(chat, 'This bot is private.');
    }
    if (!st?.telegram_chat_id || String(chat) !== String(st.telegram_chat_id)) return; // ignore strangers
    const today = C.localNow().date;
    const items = await C.openItems(db); const names = await C.supplierNames(db);
    const show = (title, list) => reply(chat, list.length ? `<b>${title} (${list.length})</b>\n${list.slice(0, 25).map((i) => `${C.line(i, names)}${i.due_date !== today ? ' · ' + i.due_date : ''}`).join('\n')}` : `${title}: nothing ✅`);
    if (/^\/today/i.test(text)) return show('Today', items.filter((i) => i.due_date === today));
    if (/^\/overdue/i.test(text)) return show('Overdue', items.filter((i) => i.due_date < today));
    if (/^\/week/i.test(text)) return show('Next 7 days', items.filter((i) => i.due_date >= today && i.due_date <= C.addDays(today, 7)));
    return reply(chat, 'Commands: /today · /overdue · /week');
  }
};
