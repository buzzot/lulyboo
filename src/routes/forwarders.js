'use strict';
// Logistics → Forwarders: the freight forwarders we ask for container quotations.

const { html, raw, fmt } = require('../lib/html');
const { parseForm, flash, takeFlash, HttpError } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const SCR = require('./schedules');

const BASE = '/admin/logistics/forwarders';
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const emails = (v) => String(v || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
const missing = (e) => /forwarders|plan_quotes|PGRST205|relation/i.test(e?.message || '');

const arr = (v) => [].concat(v ?? []).map((x) => String(x ?? ''));
const ROLES = [['main', 'Main — To'], ['cc', 'Copy — CC'], ['other', 'Listed only']];
/** The people at a forwarder: [{ name, title, email, phone, role: main|cc|other }]. Older rows: built from contact_name / email / cc / phone. */
function contactsOf(r = {}) {
  if (Array.isArray(r.contacts) && r.contacts.length) return r.contacts;
  const out = []; const main = emails(r.email);
  main.forEach((e, i) => out.push({ name: i === 0 ? r.contact_name || '' : '', title: '', email: e.toLowerCase(), phone: i === 0 ? r.phone || '' : '', role: 'main' }));
  for (const e of emails(r.cc)) out.push({ name: '', title: '', email: e.toLowerCase(), phone: '', role: 'cc' });
  if (!out.length && (r.contact_name || r.phone)) out.push({ name: r.contact_name || '', title: '', email: '', phone: r.phone || '', role: 'main' });
  return out;
}
/** Clean form fields → row, or throws. Takes the contact rows (c_name[] …) or the old single fields (quick add on the load plan). */
function rowFrom(f) {
  const company = String(f.company || '').trim().slice(0, 160);
  if (!company) throw new HttpError(400, 'Company name is required');
  let contacts;
  if (f.c_email !== undefined || f.c_name !== undefined) {
    const n = arr(f.c_name), t = arr(f.c_title), e = arr(f.c_email), ph = arr(f.c_phone), ro = arr(f.c_role);
    contacts = n.map((_, i) => ({ name: n[i].trim().slice(0, 120), title: (t[i] || '').trim().slice(0, 80), email: (e[i] || '').trim().toLowerCase().slice(0, 160), phone: (ph[i] || '').trim().slice(0, 60), role: ['main', 'cc', 'other'].includes(ro[i]) ? ro[i] : 'other' }))
      .filter((c) => c.name || c.email || c.phone);
  } else {
    contacts = contactsOf({ contact_name: String(f.contact_name || '').trim(), email: f.email, cc: f.cc, phone: String(f.phone || '').trim() });
  }
  const bad = contacts.find((c) => c.email && !EMAIL_RE.test(c.email)); if (bad) throw new HttpError(400, `Check this email address: ${bad.email}`);
  if (!contacts.some((c) => c.email)) throw new HttpError(400, 'Add at least one contact with an email');
  if (!contacts.some((c) => c.role === 'main' && c.email)) contacts.find((c) => c.email).role = 'main';
  const main = contacts.filter((c) => c.role === 'main' && c.email); const first = main[0] || contacts[0];
  return { company, contacts, contact_name: first.name || null, email: main.map((c) => c.email).join(', '), cc: contacts.filter((c) => c.role === 'cc' && c.email).map((c) => c.email).join(', ') || null,
    phone: first.phone || null, notes: String(f.notes || '').trim().slice(0, 1000) || null };
}
/** Save, and if the contacts column isn't there yet, save the rest and say so. */
async function save(db, fn) {
  try { return await fn(true); } catch (e) { if (!/contacts/i.test(e?.message || '')) throw e; const r = await fn(false); r.__noContacts = true; return r; }
}

module.exports = function forwarderRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const now = () => new Date().toISOString();
  const wantsJson = (req) => /json/.test(req.headers.accept || '');

  router.get(BASE, G(async (req, res) => {
    let rows = []; let noTable = false;
    try { rows = await db.list('forwarders', { order: 'company.asc' }); } catch (e) { if (missing(e)) noTable = true; else throw e; }
    const quotes = await db.list('plan_quotes', { order: 'created_at.desc' }).catch(() => []);
    const FS = require('../fwd-statements'); const acts = await db.list('freight_actuals').catch(() => []);
    const openBal = (r) => FS.aging(acts.filter((a) => a.forwarder_id === r.id)).total;
    const stat = (id) => { const qs = quotes.filter((q) => q.forwarder_id === id); return { n: qs.length, replied: qs.filter((q) => q.replied_at).length, won: qs.filter((q) => q.status === 'chosen').length, last: qs[0]?.sent_at }; };
    const contactRow = (c = {}) => html`<div class="fc-row" data-fc-row><input name="c_name" value="${c.name || ''}" placeholder="Name" aria-label="Name"><input name="c_title" value="${c.title || ''}" placeholder="Title, e.g. Sales manager" aria-label="Title"><input name="c_email" type="email" value="${c.email || ''}" placeholder="email@forwarder.com" aria-label="Email"><input name="c_phone" value="${c.phone || ''}" placeholder="Phone / WeChat" aria-label="Phone"><select name="c_role" aria-label="Role on emails">${ROLES.map(([v, l]) => html`<option value="${v}" ${(c.role || 'other') === v ? raw('selected') : ''}>${l}</option>`)}</select><button type="button" class="icon-btn" data-fc-rm aria-label="Remove contact" title="Remove">×</button></div>`;
    const dialog = (r = null) => { const id = r ? `fw-ed-${r.id}` : 'fw-new'; const cs = r ? contactsOf(r) : [{ role: 'main' }];
      return html`<dialog id="${id}" class="rp-modal fw-dlg" aria-labelledby="${`${id}-t`}"><form method="post" action="${r ? `${BASE}/${r.id}` : BASE}" data-fc>
        <div class="rp-top"><h2 id="${`${id}-t`}">${r ? r.company : 'Add a forwarder'}</h2><button type="button" class="icon-btn" data-close-dialog aria-label="Close">×</button></div>
        <div class="fw-top"><label>Company <input name="company" value="${r?.company || ''}" required></label><label>Notes <input name="notes" value="${r?.notes || ''}" placeholder="e.g. strong on Ningbo, NVOCC"></label></div>
        <div class="fc-h"><b>Contacts</b><span class="sub">Main gets the emails, Copy is CC'd on them</span></div>
        <div class="fc-head" aria-hidden="true"><span>Name</span><span>Title</span><span>Email</span><span>Phone</span><span>On emails</span><span></span></div>
        <div class="fc-list" data-fc-list>${cs.map(contactRow)}</div>
        <template data-fc-tpl>${contactRow()}</template>
        <button type="button" class="link small fc-add" data-fc-add>+ Add contact</button>
        ${r ? html`<label class="cp-chk fw-act"><input type="checkbox" name="active" value="1" ${r.active !== false ? raw('checked') : ''}> Active — shown when requesting quotes</label>` : html`<input type="hidden" name="active" value="1">`}
        <div class="rp-acts"><button type="button" class="btn ghost" data-close-dialog>Cancel</button><button class="btn">${r ? 'Save' : 'Add forwarder'}</button></div></form></dialog>`; };
    const people = (r) => { const cs = contactsOf(r); const m = cs.find((c) => c.role === 'main') || cs[0]; if (!m) return '—';
      const card = html`<span class="or-pc-card fw-pc">${cs.map((c) => html`<span class="fw-pc-r"><span class="fw-pc-1"><b>${c.name || c.email}</b>${c.title ? html`<span class="sub">${c.title}</span>` : ''}${c.role !== 'other' ? html`<span class="fw-pc-role ${c.role}">${c.role === 'main' ? 'To' : 'CC'}</span>` : ''}</span><span class="sub">${[c.name ? c.email : '', c.phone].filter(Boolean).join(' · ')}</span></span>`)}</span>`;
      return html`<span class="or-pc fw-who" tabindex="0" data-popcard><b>${m.name || m.email}</b>${m.title ? html`<span class="sub">${m.title}</span>` : ''}${cs.length > 1 ? html`<span class="fw-more">+${cs.length - 1} more</span>` : ''}${card}</span>`; };
    res.html(page({
      title: 'Forwarders · Logistics', nav: adminNav('logistics'), flash: takeFlash(req, res), wide: true, req,
      body: html`${SCR.logisticsTabs('forwarders')}
        ${noTable ? html`<p class="flash warn">Run the forwarders SQL in Supabase first (supabase/schema.sql, "Forwarders you ask for quotes").</p>` : ''}
        <div class="cp-head"><div><h2 class="sl-title">Forwarders</h2><p class="muted">Freight forwarders you ask for container quotations. Open one to see its invoices and upload a statement.</p></div><div class="cp-acts"><button type="button" class="btn ghost small" data-open-dialog="fs-up">Upload statement</button><button type="button" class="btn small" data-open-dialog="fw-new">+ Add forwarder</button></div></div>
        ${require('./fwd-statements').uploadDialog(rows.filter((r) => r.active !== false), BASE)}
        ${dialog()}${rows.map((r) => dialog(r))}
        <section class="card flush"><div class="table-wrap"><table class="list fw-table"><thead><tr><th>Company</th><th>Contacts</th><th>Email</th><th>Phone</th><th class="r">Requests</th><th class="r">Replied</th><th class="r">Chosen</th><th class="r">Open balance</th><th></th></tr></thead>
          <tbody>${rows.map((r) => { const s = stat(r.id); return html`<tr class="${r.active === false ? 'done' : ''}"><td><a href="${BASE}/${r.id}"><b>${r.company}</b></a>${r.notes ? html`<div class="sub">${r.notes}</div>` : ''}</td><td>${people(r)}</td><td>${r.email}${r.cc ? html`<div class="sub">cc ${r.cc}</div>` : ''}</td><td>${r.phone || '—'}</td>
            <td class="r">${s.n || '—'}${s.last ? html`<div class="sub">last ${fmt.date(s.last)}</div>` : ''}</td><td class="r">${s.n ? `${s.replied}` : '—'}</td><td class="r">${s.won || '—'}</td><td class="r">${openBal(r) ? html`<a href="${BASE}/${r.id}"><b>${FS.money(openBal(r))}</b></a>` : '—'}</td>
            <td class="fw-acts"><button type="button" class="btn ghost small" data-open-dialog="${`fw-ed-${r.id}`}">Edit</button>
              <form method="post" action="${BASE}/${r.id}/delete" class="inline" data-confirm="Delete this forwarder? Past quotes are kept."><button class="icon-btn" title="Delete" aria-label="Delete ${r.company}">×</button></form></td></tr>`; })}</tbody></table></div>
          ${rows.length ? '' : html`<p class="muted or-empty">No forwarders yet. Add the companies you ask for quotes.</p>`}</section>`,
    }));
  }));

  router.post(BASE, G(async (req, res) => {
    const { fields: f } = await parseForm(req);
    try {
      const row = rowFrom(f);
      const r = await save(db, (withC) => { const { contacts, ...rest } = row; return db.insert('forwarders', { ...rest, ...(withC ? { contacts } : {}), active: true, created_at: now(), updated_at: now() }); });
      if (r.__noContacts) flash(res, 'warn', 'Saved the main contact only — run supabase/forwarder-contacts.sql to keep all contacts');
      if (wantsJson(req)) return res.json({ ok: true, forwarder: { id: r.id, company: r.company, contact: r.contact_name || '', email: r.email, sent: false } });
      else flash(res, 'ok', `${r.company} added`);
    } catch (e) {
      if (wantsJson(req)) return res.json({ ok: false, error: missing(e) ? 'Run the forwarders SQL in Supabase first.' : e.message }, 400);
      if (!(e instanceof HttpError)) throw e;
      flash(res, 'error', e.message);
    }
    res.redirect(BASE);
  }));

  router.post(`${BASE}/:id`, G(async (req, res) => {
    const r = await db.get('forwarders', req.params.id).catch(() => null); if (!r) throw new HttpError(404, 'Forwarder not found');
    const { fields: f } = await parseForm(req);
    try {
      const row = rowFrom(f);
      const out = await save(db, async (withC) => { const { contacts, ...rest } = row; await db.update('forwarders', { id: r.id }, { ...rest, ...(withC ? { contacts } : {}), active: f.active === '1', updated_at: now() }); return {}; });
      flash(res, out.__noContacts ? 'warn' : 'ok', out.__noContacts ? 'Saved the main contact only — run supabase/forwarder-contacts.sql to keep all contacts' : 'Saved');
    }
    catch (e) { if (!(e instanceof HttpError)) throw e; flash(res, 'error', e.message); }
    res.redirect(BASE);
  }));

  router.post(`${BASE}/:id/delete`, G(async (req, res) => {
    await db.remove('forwarders', { id: req.params.id });
    flash(res, 'ok', 'Forwarder deleted');
    res.redirect(BASE);
  }));
};

module.exports.contactsOf = contactsOf;
