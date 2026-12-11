'use strict';
// Admin users & roles: Users page, invite / reset links, My profile, Audit log.
const crypto = require('node:crypto');
const { html, raw, fmt } = require('../lib/html');
const { HttpError, parseForm, flash, takeFlash } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const A = require('../auth');
const ST = require('../staff');
const { sendEmail, staffInviteEmail, emailConfigured } = require('../email');
const { guard } = require('./admin');

const INVITE_DAYS = 7;
const NO_EMAIL_ROLES = ['warehouse'];   // roles that may sign in with username + password only (no email)
const USERNAME_RE = /^[a-z0-9._-]{3,30}$/;
const TABLE_HELP = 'The staff tables are missing. Run the staff SQL from supabase/schema.sql in the Supabase SQL editor, then reload.';

module.exports = function staffRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const roleOptions = (sel) => Object.entries(ST.ROLES).map(([k, v]) => html`<option value="${k}" ${k === sel ? raw('selected') : ''}>${v}</option>`);
  const all = async () => { try { return await db.list('staff_users', { order: 'created_at.asc' }); } catch { throw new HttpError(500, TABLE_HELP); } };
  const activeAdmins = (users) => users.filter((u) => u.role === 'admin' && u.status === 'active');

  async function issueLink(user, { send, reset }) {
    const token = crypto.randomBytes(24).toString('base64url');
    await db.update('staff_users', { id: user.id }, { invite_hash: A.sha256(token), invite_expires: new Date(Date.now() + INVITE_DAYS * 86400_000).toISOString() });
    const link = `${config.publicUrl}/admin/invite/${token}`;
    let emailed = false; let failed = '';
    if (send && emailConfigured()) {
      try { await sendEmail(config, { to: user.email, ...staffInviteEmail({ link, name: user.name, reset }) }); emailed = true; }
      catch (e) { failed = e.provider?.reason || String(e.message || 'unknown error').replace(/⟪(.*?)⟫⟦.*?⟧/, '$1'); console.error('Staff invite email failed', user.email, failed); }
    }
    return { link, emailed, failed };
  }
  const linkNote = ({ link, emailed, failed }, email) => (emailed ? `Link emailed to ${email}.`
    : failed ? `The email could not be sent (${failed}). Send this link to the user yourself (valid ${INVITE_DAYS} days): ${link}`
      : `Email is not set up here. Send this link to the user yourself (valid ${INVITE_DAYS} days): ${link}`);

  // ── Users (Admin only; enforced by the permission check in guard)
  const coList = () => db.list('inspection_companies', { order: 'name.asc' }).catch(() => []);
  /** Inspection company for the "Inspection company" role (shown only when that role is chosen). */
  const coSel = (v, cos) => (cos.length ? html`<label data-us-co><span class="lbl">Inspection company <i class="sub">for the Inspection company role</i></span>${require('./logistics-costs').ddSel('inspection_company', v, [['', '—'], ...cos.map((c) => [c.id, c.name])])}</label>` : '');
  const rolePill = (r) => html`<span class="role-pill r-${r}">${ST.ROLES[r] || r}</span>`;
  router.get('/admin/users', G(async (req, res) => {
    const users = await all(); const cos = await coList();
    res.html(page({
      title: 'Users', nav: adminNav(''), flash: takeFlash(req, res), wide: true,
      body: html`<div class="head-row"><div><h1>Users &amp; roles</h1><p class="muted">Everyone who can sign in to the admin. The owner password (set in Railway) always works as a backup.</p></div></div>
      <section class="card"><h2>Team</h2>
        ${users.length ? html`<div class="table-wrap"><table class="list"><thead><tr><th>Name</th><th>Username</th><th>Email</th><th>Role</th><th>Status</th><th>Last login</th><th></th></tr></thead><tbody>
        ${users.map((u) => html`<tr><td><b>${u.name}</b></td><td>${u.username}</td><td>${u.email || html`<span class="us-noem" title="Signs in with username and password only. An Admin resets the password.">no email · password only</span>`}</td><td>${rolePill(u.role)}</td>
          <td><span class="pill s-${u.status === 'active' ? 'complete' : u.status === 'invited' ? 'sent' : 'closed'}">${u.status === 'active' ? 'Active' : u.status === 'invited' ? 'Invited' : 'Deactivated'}</span></td>
          <td>${u.last_login ? fmt.date(u.last_login) : '—'}</td><td><a class="btn ghost small nowrap" href="/admin/users/${u.id}">Edit</a></td></tr>`)}
        </tbody></table></div>` : html`<p class="muted">No staff accounts yet. Add yourself first (role Admin), then your team.</p>`}
      </section>
      <section class="card"><h2>Add a user</h2>
        <form method="post" action="/admin/users" class="grid">
          <label><span class="lbl">Full name</span><input name="name" required></label>
          <label><span class="lbl">Username</span><input name="username" required autocapitalize="off" pattern="[A-Za-z0-9._\\-]{3,30}" title="3-30 letters, numbers, . _ -"></label>
          <label><span class="lbl">Role</span>${require('./logistics-costs').ddSel('role', 'manager', Object.entries(ST.ROLES))}</label>
          ${coSel('', cos)}
          <label data-us-email><span class="lbl">Email <i class="sub" data-us-opt hidden>optional for Warehouse</i></span><input type="email" name="email" required data-us-noemail="${NO_EMAIL_ROLES.join(',')}"></label>
          <div class="span2 us-pw"><label><span class="lbl">Temporary password <i class="sub" data-us-pwnote>optional — leave empty to email an invitation link</i></span><span class="us-pwrow"><input type="text" name="password" autocomplete="off" spellcheck="false" placeholder="At least 10 characters"><button type="button" class="btn ghost small" data-us-gen>Generate</button></span></label>
            <small class="muted">The user must change it at first login. Without an email, only an Admin can reset it — write it down for them.</small></div>
          <div class="span2"><button class="btn small">Add user</button></div>
        </form>
        <h3>What each role can do</h3>
        <ul class="plain small"><li>${rolePill('admin')} everything, including users, settings and deleting</li>
        <li>${rolePill('director')} everything except users, settings and deleting; can read the audit log</li>
        <li>${rolePill('manager')} day-to-day work; pricing and logistics are view-only; no deleting (archive instead)</li>
        <li>${rolePill('whmanager')} the Warehouse page (every shipment heading to the warehouse, delivery plans, LFD), Receiving, and each shipment's dates, cargo and documents without prices; adds documents, can't delete them</li>
        <li>${rolePill('whlead')} like the Warehouse manager — Warehouse page, pallet forecast, Receiving, Shipping, Outbound — but no supplier names and no supplier documents (packing lists, B/Ls, files on the POs). Opens and adds delivery orders, PODs, receipts and photos; sees the forwarder's arrival notice</li>
        <li>${rolePill('inspector')} one inspection company: its inspections only — dates, factory, POs, items and quantities, requirement files; schedules the day and uploads the report and invoice. No prices, customers or other companies</li>
        <li>${rolePill('warehouse')} Receiving only, on a phone or tablet: deliveries, arrival photos, pallet counts, submit the count. Can't see or change orders, prices or payments. Can sign in without an email; signed out after 12 hours</li></ul>
      </section>`,
    }));
  }));

  router.post('/admin/users', G(async (req, res) => {
    const { fields } = await parseForm(req);
    const users = await all();
    const name = String(fields.name || '').trim().slice(0, 120);
    const username = String(fields.username || '').trim().toLowerCase();
    const email = A.normEmail(fields.email);
    const role = ST.ROLES[fields.role] ? fields.role : 'manager';
    const back = (type, msg) => { flash(res, type, msg); return res.redirect('/admin/users'); };
    if (!name) return back('error', 'Enter a name');
    if (!USERNAME_RE.test(username) || username === 'owner') return back('error', 'Username: 3-30 letters, numbers, dot, dash or underscore');
    const temp = String(fields.password || '');
    const noEmail = !email && NO_EMAIL_ROLES.includes(role);
    if (!noEmail && !A.validEmail(email)) return back('error', NO_EMAIL_ROLES.includes(role) ? 'Enter a valid email address, or leave it empty' : 'Enter a valid email address (only Warehouse users can be added without one)');
    if (noEmail && !temp) return back('error', 'Without an email, set a temporary password (use Generate)');
    if (users.some((u) => u.username === username || (email && String(u.email || '').toLowerCase() === email))) return back('error', 'That username or email is already used');
    if (temp) { const bad = A.passwordProblem(temp); if (bad) return back('error', String(bad).replace(/⟪(.*?)⟫⟦.*?⟧/, '$1')); }
    if (role === 'inspector' && !fields.inspection_company) return back('error', 'Choose the inspection company for this account');
    const row = { ...(role === 'inspector' ? { inspection_company_id: String(fields.inspection_company) } : {}), name, username, email: email || null, role, status: temp ? 'active' : 'invited', must_change: !!temp, password_hash: temp ? await A.hashPassword(temp) : null, created_by: req.staff.name };
    const u = await db.insert('staff_users', row);
    await ST.audit(config, 'Added user', `${username} (${ST.ROLES[role]})`);
    if (temp) return back('ok', `${name} added. Sign-in: username ${username} with the temporary password you set — they choose their own at first login.${noEmail ? ' No email on this account: reset it from their page if it is forgotten.' : ''}`);
    const out = await issueLink(u, { send: true });
    return back(out.emailed ? 'ok' : 'warn', `${name} added. ${linkNote(out, email)}`);
  }));

  router.get('/admin/users/:id', G(async (req, res) => {
    const u = await db.get('staff_users', req.params.id);
    if (!u) throw new HttpError(404, 'User not found');
    const cos = await coList();
    res.html(page({
      title: u.name, nav: adminNav(''), flash: takeFlash(req, res), wide: true,
      body: html`<p><a href="/admin/users">← Users</a></p><h1>${u.name} ${rolePill(u.role)}</h1>
      <div class="cols"><section class="card"><h2>Details</h2>
        <form method="post" action="/admin/users/${u.id}" class="grid">
          <label><span class="lbl">Full name</span><input name="name" value="${u.name}" required></label>
          <label><span class="lbl">Username</span><input name="username" value="${u.username}" required autocapitalize="off"></label>
          <label><span class="lbl">Email${NO_EMAIL_ROLES.includes(u.role) ? html` <i class="sub">optional for Warehouse</i>` : ''}</span><input type="email" name="email" value="${u.email || ''}" ${NO_EMAIL_ROLES.includes(u.role) ? '' : raw('required')}></label>
          <label><span class="lbl">Role</span><select name="role">${roleOptions(u.role)}</select></label>
          ${coSel(u.inspection_company_id || '', cos)}
          <div class="span2"><button class="btn small">Save</button></div></form></section>
      <section class="card"><h2>Access</h2>
        <p class="muted">Status: <b>${u.status === 'active' ? 'Active' : u.status === 'invited' ? 'Invited (has not set a password yet)' : 'Deactivated'}</b>${u.last_login ? ` · last login ${fmt.date(u.last_login)}` : ''}</p>
        ${u.email ? html`<form method="post" action="/admin/users/${u.id}/link" class="inline-form"><button class="btn ghost small">${u.status === 'invited' ? 'Send invitation again' : 'Send password reset link'}</button></form>` : ''}
        ${ST.locked(u.username) ? html`<p class="us-lock">🔒 Locked after too many wrong passwords — unlocks ${ST.locked(u.username)}. Setting a new password unlocks it now.</p>` : ''}
        <form method="post" action="/admin/users/${u.id}/password" class="us-reset" data-confirm="${`Set a new temporary password for ${u.name}? They are signed out everywhere and choose their own at next sign-in.`}"><span class="lbl">Set a new temporary password${u.email ? '' : html` <i class="sub">no email — this is how to reset it</i>`}</span><span class="us-pwrow"><input type="text" name="password" required minlength="10" autocomplete="off" spellcheck="false" placeholder="At least 10 characters"><button type="button" class="btn ghost small" data-us-gen>Generate</button><button class="btn small">Set</button></span></form>
        <form method="post" action="/admin/users/${u.id}/signout" class="inline-form"><button class="btn ghost small">Sign out on all devices</button></form>
        <form method="post" action="/admin/users/${u.id}/toggle" class="inline-form"><button class="btn ${u.status === 'disabled' ? '' : 'danger-btn'} small">${u.status === 'disabled' ? 'Reactivate' : 'Deactivate'}</button></form>
        <p class="muted small">Deactivated users are signed out immediately. Accounts are never deleted, so the audit log keeps its history.</p>
      </section></div>`,
    }));
  }));

  router.post('/admin/users/:id', G(async (req, res) => {
    const { fields } = await parseForm(req);
    const users = await all();
    const u = users.find((x) => x.id === req.params.id);
    if (!u) throw new HttpError(404, 'User not found');
    const back = (type, msg) => { flash(res, type, msg); return res.redirect(`/admin/users/${u.id}`); };
    const name = String(fields.name || '').trim().slice(0, 120);
    const username = String(fields.username || '').trim().toLowerCase();
    const email = A.normEmail(fields.email);
    const role = ST.ROLES[fields.role] ? fields.role : u.role;
    if (!name || !USERNAME_RE.test(username) || username === 'owner' || (email ? !A.validEmail(email) : !NO_EMAIL_ROLES.includes(role))) return back('error', email ? 'Check the name, username and email' : 'An email is needed for this role (only Warehouse users can be without one)');
    if (users.some((x) => x.id !== u.id && (x.username === username || (email && String(x.email || '').toLowerCase() === email)))) return back('error', 'That username or email is already used');
    if (u.role === 'admin' && role !== 'admin' && u.status === 'active' && activeAdmins(users).length < 2) return back('error', 'This is the last active Admin. Make someone else an Admin first.');
    const roleChanged = role !== u.role;
    if (role === 'inspector' && !fields.inspection_company) return back('error', 'Choose the inspection company for this account');
    await db.update('staff_users', { id: u.id }, { ...(role === 'inspector' || u.inspection_company_id ? { inspection_company_id: role === 'inspector' ? String(fields.inspection_company) : null } : {}), name, username, email: email || null, role, session_version: roleChanged ? (u.session_version || 1) + 1 : u.session_version });
    await ST.audit(config, roleChanged ? 'Changed role' : 'Edited user', `${username}${roleChanged ? `: ${ST.ROLES[u.role]} → ${ST.ROLES[role]}` : ''}`);
    return back('ok', 'Saved');
  }));

  router.post('/admin/users/:id/toggle', G(async (req, res) => {
    const users = await all();
    const u = users.find((x) => x.id === req.params.id);
    if (!u) throw new HttpError(404, 'User not found');
    const back = (type, msg) => { flash(res, type, msg); return res.redirect(`/admin/users/${u.id}`); };
    if (u.status !== 'disabled') {
      if (u.id === req.staff.id) return back('error', 'You cannot deactivate yourself.');
      if (u.role === 'admin' && u.status === 'active' && activeAdmins(users).length < 2) return back('error', 'This is the last active Admin.');
      await db.update('staff_users', { id: u.id }, { status: 'disabled', session_version: (u.session_version || 1) + 1 });
      await ST.audit(config, 'Deactivated user', u.username);
      return back('ok', 'Deactivated and signed out');
    }
    await db.update('staff_users', { id: u.id }, { status: u.password_hash ? 'active' : 'invited' });
    await ST.audit(config, 'Reactivated user', u.username);
    return back('ok', 'Reactivated');
  }));

  // Admin sets a new temporary password (the only reset for users without an email): signs them out, unlocks, forces a change.
  router.post('/admin/users/:id/password', G(async (req, res) => {
    const u = await db.get('staff_users', req.params.id); if (!u) throw new HttpError(404, 'User not found');
    const { fields } = await parseForm(req); const pw = String(fields.password || '');
    const bad = A.passwordProblem(pw); if (bad) { flash(res, 'error', String(bad).replace(/⟪(.*?)⟫⟦.*?⟧/, '$1')); return res.redirect(`/admin/users/${u.id}`); }
    await db.update('staff_users', { id: u.id }, { password_hash: await A.hashPassword(pw), must_change: true, status: u.status === 'disabled' ? 'disabled' : 'active', session_version: (u.session_version || 1) + 1, invite_hash: null, invite_expires: null });
    ST.unlock(u.username);
    await ST.audit(config, 'Set temporary password', u.username);
    flash(res, 'ok', `New temporary password set for ${u.name}. They are signed out and choose their own at next sign-in.`); res.redirect(`/admin/users/${u.id}`);
  }));
  router.post('/admin/users/:id/signout', G(async (req, res) => {
    const u = await db.get('staff_users', req.params.id); if (!u) throw new HttpError(404, 'User not found');
    await db.update('staff_users', { id: u.id }, { session_version: (u.session_version || 1) + 1 });
    await ST.audit(config, 'Signed out everywhere', u.username);
    flash(res, 'ok', `${u.name} is signed out on all devices.`); res.redirect(`/admin/users/${u.id}`);
  }));

  router.post('/admin/users/:id/link', G(async (req, res) => {
    const u = await db.get('staff_users', req.params.id);
    if (!u) throw new HttpError(404, 'User not found');
    const out = await issueLink(u, { send: true, reset: u.status !== 'invited' });
    await ST.audit(config, u.status === 'invited' ? 'Sent invitation' : 'Sent password reset link', u.username);
    flash(res, out.emailed ? 'ok' : 'warn', linkNote(out, u.email));
    res.redirect(`/admin/users/${u.id}`);
  }));

  // ── Invitation / reset page (public; the token is the proof)
  const findByToken = async (token) => {
    const h = A.sha256(token || '');
    let users = []; try { users = await db.list('staff_users'); } catch { /* none */ }
    return users.find((u) => u.invite_hash && u.invite_hash === h && new Date(u.invite_expires) > new Date() && u.status !== 'disabled') || null;
  };
  router.get('/admin/invite/:token', async (req, res) => {
    const u = await findByToken(req.params.token);
    if (!u) return res.html(page({ title: 'Link expired', admin: true, body: html`<section class="card narrow"><h1>This link has expired</h1><p>Ask an Admin to send you a new one, or use <a href="/admin/forgot">Forgot password</a>.</p></section>` }), 410);
    res.html(page({
      title: 'Set password', admin: true, flash: takeFlash(req, res),
      body: html`<section class="card narrow"><h1>Welcome, ${u.name}</h1><p class="muted">Username: <b>${u.username}</b> · Role: <b>${ST.ROLES[u.role]}</b></p>
      <form method="post" action="/admin/invite/${req.params.token}">
        <label><span class="lbl">New password (at least ${A.MIN_PASSWORD} characters)</span><input type="password" name="password" autocomplete="new-password" required autofocus></label>
        <label><span class="lbl">Repeat password</span><input type="password" name="confirm" autocomplete="new-password" required></label>
        <div class="form-actions"><button class="btn">Save and sign in</button></div></form></section>`,
    }));
  });
  router.post('/admin/invite/:token', async (req, res) => {
    A.limit('staff-invite:' + (req.socket.remoteAddress || 'x'), 20, 15 * 60_000);
    const u = await findByToken(req.params.token);
    if (!u) return res.redirect(`/admin/invite/${req.params.token}`);
    const { fields } = await parseForm(req);
    const bad = A.passwordProblem(fields.password, fields.confirm);
    if (bad) { flash(res, 'error', String(bad).replace(/⟪(.*?)⟫⟦.*?⟧/, '$1')); return res.redirect(`/admin/invite/${req.params.token}`); }
    const upd = { password_hash: await A.hashPassword(fields.password), status: 'active', must_change: false, invite_hash: null, invite_expires: null, session_version: (u.session_version || 1) + 1, last_login: new Date().toISOString() };
    await db.update('staff_users', { id: u.id }, upd);
    ST.startSession(res, config, { ...u, ...upd });
    await ST.audit(config, 'Set password', '', u);
    res.redirect('/admin');
  });

  // ── Forgot password (always the same answer, so it cannot be used to find accounts)
  router.get('/admin/forgot', async (req, res) => res.html(page({
    title: 'Forgot password', admin: true, flash: takeFlash(req, res),
    body: html`<section class="card narrow"><h1>Forgot password</h1><p class="muted">Enter your email. If it belongs to a team account, we send a link to choose a new password. No email on your account? Ask your manager to set a new password for you.</p>
    <form method="post" action="/admin/forgot"><label><span class="lbl">Email</span><input type="email" name="email" required autofocus></label>
    <div class="form-actions"><button class="btn">Send link</button> <a class="muted small" href="/admin/login">Back to login</a></div></form></section>`,
  })));
  router.post('/admin/forgot', async (req, res) => {
    A.limit('staff-forgot:' + (req.socket.remoteAddress || 'x'), 5, 60 * 60_000);
    const { fields } = await parseForm(req);
    const email = A.normEmail(fields.email);
    try {
      const u = email ? (await db.list('staff_users')).find((x) => x.email && String(x.email).toLowerCase() === email && x.status !== 'disabled') : null;
      if (u) { await issueLink(u, { send: true, reset: u.status !== 'invited' }); await ST.audit(config, 'Requested password reset', u.username, u); }
    } catch (e) { console.error('Staff forgot failed:', e.message); }
    flash(res, 'ok', 'If that email belongs to a team account, a link is on its way.');
    res.redirect('/admin/forgot');
  });

  // ── My profile
  router.get('/admin/profile', G(async (req, res) => {
    const u = req.staff; const WL = require('../whlang');
    const whUser = WL.ROLES.includes(u.role) && !u.owner; const T = WL.tr(whUser ? WL.langOf(req) : 'en');
    res.html(page({
      title: T('My profile'), nav: adminNav(''), flash: takeFlash(req, res), uiLang: T.lang,
      body: html`<h1>${T('My profile')} ${T.lang === 'es' ? html`<span class="role-pill r-${u.role}">${T(ST.ROLES[u.role] || u.role)}</span>` : rolePill(u.role)}</h1>
      ${u.must_change ? html`<p class="alert">${T('Please choose your own password before you continue.')}</p>` : ''}
      ${u.owner ? html`<section class="card narrow"><p>You are signed in with the owner password. It is set by <code>ADMIN_PASSWORD</code> in Railway. Add yourself on the <a href="/admin/users">Users</a> page to get a personal login.</p></section>` : html`
      <div class="cols"><section class="card"><h2>${T('Details')}</h2>
        <form method="post" action="/admin/profile" class="grid">
          <label><span class="lbl">${T('Full name')}</span><input name="name" value="${u.name}" required></label>
          <label><span class="lbl">${T('Email')}${NO_EMAIL_ROLES.includes(u.role) ? html` <i class="sub">${T('optional')}</i>` : ''}</span><input type="email" name="email" value="${u.email || ''}" ${NO_EMAIL_ROLES.includes(u.role) ? '' : raw('required')}></label>
          ${whUser ? html`<label class="span2"><span class="lbl">${T('Default language for the warehouse screens')}</span><select name="lang"><option value="en" ${u.lang !== 'es' ? raw('selected') : ''}>English</option><option value="es" ${u.lang === 'es' ? raw('selected') : ''}>Español</option></select><span class="sub">${T('You can also switch with EN | ES at the top of the receiving screens.')}</span></label>` : ''}
          <p class="muted small span2">${T('Username')}: <b>${u.username}</b> ${T('(ask an Admin to change it)')}</p>
          <div class="span2"><button class="btn small">${T('Save')}</button></div></form></section>
      <section class="card"><h2>${T('Change password')}</h2>
        <form method="post" action="/admin/profile/password" class="grid">
          ${u.must_change ? '' : html`<label class="span2"><span class="lbl">${T('Current password')}</span><input type="password" name="current" autocomplete="current-password" required></label>`}
          <label class="span2"><span class="lbl">${T('New password (at least {n} characters)', { n: A.MIN_PASSWORD })}</span><input type="password" name="password" autocomplete="new-password" required></label>
          <label class="span2"><span class="lbl">${T('Repeat new password')}</span><input type="password" name="confirm" autocomplete="new-password" required></label>
          <div class="span2"><button class="btn small">${T('Change password')}</button></div></form></section></div>`}`,
    }));
  }));
  router.post('/admin/profile', G(async (req, res) => {
    if (req.staff.owner) return res.redirect('/admin/profile');
    const { fields } = await parseForm(req);
    const name = String(fields.name || '').trim().slice(0, 120); const email = A.normEmail(fields.email);
    const users = await all();
    const noEmailOk = !email && NO_EMAIL_ROLES.includes(req.staff.role);
    if (!name || (!noEmailOk && !A.validEmail(email))) flash(res, 'error', 'Check your name and email');
    else if (email && users.some((x) => x.id !== req.staff.id && x.email && String(x.email).toLowerCase() === email)) flash(res, 'error', 'That email is already used');
    else {
      await db.update('staff_users', { id: req.staff.id }, { name, email: email || null });
      const lang = require('../whlang').ROLES.includes(req.staff.role) && ['en', 'es'].includes(fields.lang) ? fields.lang : null;
      if (lang && lang !== (req.staff.lang || 'en')) {
        try { await db.update('staff_users', { id: req.staff.id }, { lang }); } catch { flash(res, 'error', 'Run supabase/staff-lang.sql in Supabase to save the language'); return res.redirect('/admin/profile'); }
      }
      if (lang) res.setHeader('Set-Cookie', `wh_lang=${lang}; Path=/; Max-Age=31536000; SameSite=Lax${config.publicUrl?.startsWith('https') ? '; Secure' : ''}`);
      flash(res, 'ok', require('../whlang').tr(lang || 'en')('Saved'));
    }
    res.redirect('/admin/profile');
  }));
  router.post('/admin/profile/password', G(async (req, res) => {
    if (req.staff.owner) return res.redirect('/admin/profile');
    A.limit('staff-pw:' + req.staff.id, 10, 15 * 60_000);
    const { fields } = await parseForm(req);
    const u = req.staff;
    const back = (type, msg) => { flash(res, type, msg); return res.redirect('/admin/profile'); };
    if (!u.must_change && !(await A.verifyPassword(fields.current, u.password_hash))) return back('error', 'Current password is wrong');
    const bad = A.passwordProblem(fields.password, fields.confirm);
    if (bad) return back('error', String(bad).replace(/⟪(.*?)⟫⟦.*?⟧/, '$1'));
    const upd = { password_hash: await A.hashPassword(fields.password), must_change: false, session_version: (u.session_version || 1) + 1 };
    await db.update('staff_users', { id: u.id }, upd);
    ST.startSession(res, config, { ...u, ...upd }); // keep this browser signed in; other sessions end
    await ST.audit(config, 'Changed password', '');
    { const WL = require('../whlang'); return back('ok', WL.tr(WL.langOf(req))('Password changed')); }
  }));

  // ── Audit log (Admin and Director)
  router.get('/admin/audit', G(async (req, res) => {
    let rows = []; let missing = false;
    try { rows = await db.list('staff_audit', { order: 'created_at.desc', limit: 300 }); } catch { missing = true; }
    res.html(page({
      title: 'Audit log', nav: adminNav(''), wide: true,
      body: html`<h1>Audit log</h1><p class="muted">Sign-ins, user changes and every change made in the admin. Latest 300.</p>
      ${missing ? html`<p class="alert">${TABLE_HELP}</p>` : ''}
      <section class="card">${rows.length ? html`<div class="table-wrap"><table class="list"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Detail</th></tr></thead><tbody>
        ${rows.map((r) => html`<tr><td>${fmt.date(r.created_at)} ${String(r.created_at || '').slice(11, 16)}</td><td>${r.staff_name || '—'}</td><td>${r.action}</td><td class="sub">${r.detail || ''}</td></tr>`)}</tbody></table></div>` : html`<p class="muted">Nothing recorded yet.</p>`}</section>`,
    }));
  }));
};
