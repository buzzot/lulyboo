'use strict';
// Quality inspections before shipping.
//
//   Every open PO needs one by default (switch off per PO or per supplier). The hourly run creates a "to request" row
//   for each new PO and tells you on Telegram: inspect around ready date − 3 days, book a month before that.
//   Request  → email (English) to the inspection company, cc the supplier, with the testing requirements file (a new
//              version each time you change it) and the order lines. Only inspection documents are attached (no PO / order files). Ref LBI-XXXX in the subject.
//   N days before the inspection day (7 by default) two confirmation emails go out: to the inspector (date, factory,
//   final qty) and to the supplier (is the date OK, goods finished and packed). Replies go to inspect@ and AI reads
//   them: confirmed, or an issue with a new date. No reply in 2 days → reminder + Telegram.
//   Report   → email to inspect@: AI finds the inspection (by ref, else by PO numbers), files the PDF on every PO it
//              covers, writes a summary with a suggested result. You decide: Pass / Fail / Pass with notes.
//   Invoice  → amount, number and due date (USD) → Accountant view → Inspection invoices; Paid closes it.

const PL = require('./planning');
const AI = require('./ai');
const { sendEmail, layout, esc } = require('./email');

const TYPES = { psi: 'Pre-shipment (PSI)', dupro: 'During production (DUPRO)', loading: 'Loading check', audit: 'Factory audit' };
const SHORT = { psi: 'PSI', dupro: 'DUPRO', loading: 'Loading check', audit: 'Factory audit' };
const AQLS = ['II · 2.5 / 4.0', 'II · 1.5 / 4.0', 'II · 1.0 / 2.5', 'I · 2.5 / 4.0', 'S-4 · 2.5 / 4.0'];
const STATUS = {
  todo: ['To request', 'warn'], asked: ['Supplier asked', 'plan'], review: ['Your review', 'warn'], requested: ['Requested', 'plan'], scheduled: ['Scheduled', 'bk'], confirmed: ['Confirmed', 'ok'],
  report: ['Report in — your decision', 'warn'], passed: ['Passed', 'ok'], failed: ['Failed', 'bad'], skipped: ['Not needed', 'done'], cancelled: ['Cancelled', 'done'],
};
const OPEN = ['todo', 'asked', 'review', 'requested', 'scheduled', 'confirmed', 'report'];
// Supplier first: 14 days before the ready date the supplier is asked for the earliest date all goods are finished and packed
// (POs of the same supplier ready within 7 days → one inspection). Their date waits 24 h for your review, then goes to the company.
const ASK = { before_ready: 14, join_days: 7, remind_after: 2, tell_after: 4, review_hours: 24 };
const LEAD = { before_ready: 3, book_ahead: 30, remind_after: 2 };
const domain = () => (process.env.INBOUND_EMAIL_DOMAIN || 'in.lulyboo.space').toLowerCase();
const inspectAddress = () => (process.env.INSPECT_EMAIL || `inspect@${domain()}`).toLowerCase();
const REF_RE = /\bLBI-([A-Z0-9]{4,6})\b/i;
const now = () => new Date().toISOString();
const num = (v) => { const n = Number(String(v ?? '').replace(/[,$\s]/g, '')); return Number.isFinite(n) && String(v ?? '').trim() !== '' ? n : null; };
const usd = (v) => `$${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const newRef = () => `LBI-${Array.from({ length: 4 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 31)]).join('')}`;
const logEntry = (text, by) => ({ at: now(), text: String(text).slice(0, 400), ...(by ? { by } : {}) });
const withLog = (i, text, by) => [...(i.log || []), logEntry(text, by)].slice(-60);
const posOf = (i) => (Array.isArray(i.pos) ? i.pos : []);
const covers = (i, sid, po) => i.supplier_id === sid && posOf(i).some((p) => PL.normPo(p) === PL.normPo(po));
const isMissing = (e) => /inspection|PGRST205|relation|schema cache|column/i.test(e?.message || '');

/** Suggested inspection day and "book by" for a ready date. */
function timing(ready) {
  if (!ready) return { target: null, bookBy: null };
  const target = PL.addDays(ready, -LEAD.before_ready);
  return { target, bookBy: PL.addDays(target, -LEAD.book_ahead) };
}

async function loadAll(db) {
  try {
    const [rows, companies] = await Promise.all([db.list('inspections', { order: 'created_at.desc' }), db.list('inspection_companies', { order: 'name.asc' })]);
    return { rows, companies, missing: false };
  } catch (e) { if (isMissing(e)) return { rows: [], companies: [], missing: true }; throw e; }
}

/** Open POs (not shipped) per supplier: ready date, qty, cartons. */
async function openPos(db) {
  const lines = (await db.list('plan_orders').catch(() => [])).filter((l) => !l.shipped && l.po);
  const m = new Map();
  for (const l of lines) {
    const k = `${l.supplier_id}|${PL.normPo(l.po)}`;
    if (!m.has(k)) m.set(k, { key: k, supplier_id: l.supplier_id, po: PL.cleanPo ? PL.cleanPo(l.po) : l.po, ready: null, qty: 0, lines: [] });
    const x = m.get(k); x.lines.push(l); x.qty += Number(l.qty) || 0;
    if (l.ready_date && (!x.ready || l.ready_date > x.ready)) x.ready = l.ready_date;
  }
  return [...m.values()];
}

/** POs that still need an inspection: no inspection row at all (any status but cancelled), supplier not switched off. */
async function needs(db, { rows = null } = {}) {
  const all = rows || (await loadAll(db)).rows;
  const sups = Object.fromEntries((await db.list('suppliers').catch(() => [])).map((s) => [s.id, s]));
  return (await openPos(db)).filter((p) => !sups[p.supplier_id]?.inspection_off && !all.some((i) => i.status !== 'cancelled' && covers(i, p.supplier_id, p.po)))
    .map((p) => ({ ...p, supplier: sups[p.supplier_id]?.name || 'Supplier', ...timing(p.ready) }));
}

/** The inspection rows for one PO (newest first). */
async function forPo(db, sid, po) {
  const { rows, missing } = await loadAll(db);
  return { list: rows.filter((i) => covers(i, sid, po)), missing };
}

/** Files linked to an inspection (requirements, report, invoice, photos). */
async function filesOf(db, i) {
  const all = await db.list('plan_files', { filters: { supplier_id: i.supplier_id } }).catch(() => []);
  const set = new Set(reqSet(all, i).map((f) => f.id));
  return all.filter((f) => f.inspection_id === i.id || set.has(f.id));
}
const REQ_KIND = 'Inspection requirements';
/** The requirement files sent with an inspection: the file in req_file_id and every file uploaded with it (same batch). */
function reqSet(files, i) {
  const first = files.find((f) => f.id === i.req_file_id); if (!first) return [];
  return first.batch ? files.filter((f) => f.kind === REQ_KIND && f.batch === first.batch).sort((a, b) => String(a.name).localeCompare(String(b.name))) : [first];
}

/** Requirement-file versions used for this supplier, newest first: [{ file, version, used: [{ref, at}] }]. */
async function reqVersions(db, sid) {
  const files = (await db.list('plan_files', { filters: { supplier_id: sid } }).catch(() => [])).filter((f) => f.kind === REQ_KIND);
  const rows = (await loadAll(db)).rows.filter((i) => i.supplier_id === sid);
  // one version = the files uploaded together (same batch); older single files are a version each
  const groups = new Map();
  for (const f of files.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) { const k = f.batch || f.id; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(f); }
  return [...groups.values()].map((fs, n) => ({ file: fs[0], files: fs, version: n + 1, used: rows.filter((i) => fs.some((f) => f.id === i.req_file_id)).map((i) => ({ ref: i.ref, at: i.request_sent_at || i.created_at })) })).reverse();
}

/** Store one uploaded file as a PO document linked to the inspection. */
async function storeFile(db, i, f, kind, by, batch = null) {
  if (!f?.buffer?.length) return null;
  if (f.buffer.length > 25 * 1024 * 1024) throw new Error(`${f.name}: larger than 25 MB`);
  const ext = (String(f.name).toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  const safe = String(f.name || 'file').replace(/[^\w.\-()]+/g, '_').slice(-120) || 'file';
  const path = `inspections/${i.supplier_id}/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${safe}`;
  const type = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }[ext] || f.type || 'application/octet-stream';
  await db.docs.upload(path, f.buffer, type);
  return db.insert('plan_files', { supplier_id: i.supplier_id, name: String(f.name).slice(0, 200), path, size: f.buffer.length, content_type: type, kind, pos: posOf(i), uploaded_by: by || null, inspection_id: i.id || null, ...(batch ? { batch } : {}), created_at: now() });
}

// ── Emails ──────────────────────────────────────────────────────────────────
function mail({ title, name, intro, rows = [], facts = [], asks = [], closing }) {
  const td = 'padding:7px 9px;border:1px solid #ece6e4;font-size:13px;line-height:19px;';
  const pos = [...new Set(rows.map((r) => r.po))]; const n = (v) => Number(String(v || '').replace(/,/g, '')) || 0; const f = (v) => v ? Number(v).toLocaleString('en-US') : '';
  const th = (h, r) => `<td style="${td}background:#faf6f5;font-weight:600;${r ? 'text-align:right;' : ''}">${h}</td>`;
  const table = rows.length ? `<p style="margin:18px 0 0;font-size:15px;font-weight:600;">Packing list</p><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;margin-top:8px;"><tr>${th('SKU')}${th('Item')}${th('Qty (pcs)', 1)}${th('Cartons', 1)}</tr>${pos.map((po) => { const rs = rows.filter((r) => r.po === po);
    return `${pos.length > 1 ? `<tr><td colspan="4" style="${td}background:#fcfaf9;font-weight:600;color:#73777d;">PO ${esc(po)}</td></tr>` : ''}${rs.map((r) => `<tr><td style="${td}font-family:Menlo,Consolas,monospace;font-size:12px;white-space:nowrap;">${esc(r.sku || '—')}</td><td style="${td}">${esc(r.product || '')}</td><td style="${td}text-align:right;">${esc(r.qty ?? '')}</td><td style="${td}text-align:right;color:#73777d;">${esc(r.cartons ?? '')}</td></tr>`).join('')}`; }).join('')}<tr><td colspan="2" style="${td}font-weight:600;">Total · ${rows.length} item${rows.length === 1 ? '' : 's'}${pos.length > 1 ? ` · ${pos.length} POs` : ''}</td><td style="${td}text-align:right;font-weight:600;">${f(rows.reduce((a, r) => a + n(r.qty), 0))}</td><td style="${td}text-align:right;font-weight:600;">${f(rows.reduce((a, r) => a + n(r.cartons), 0))}</td></tr></table>` : '';
  const dl = facts.length ? `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin-top:6px;">${facts.map(([k, v]) => `<tr><td style="padding:3px 14px 3px 0;font-size:14px;color:#73777d;vertical-align:top;">${esc(k)}</td><td style="padding:3px 0;font-size:14px;font-weight:600;">${esc(v).replace(/\n/g, '<br>')}</td></tr>`).join('')}</table>` : '';
  const paras = (t) => esc(t).split(/\n{2,}/).map((x) => `<p style="margin:0 0 12px;font-size:15px;line-height:24px;">${x.replace(/\n/g, '<br>')}</p>`).join('');
  const text = [`Dear ${name || 'Sir or Madam'},`, '', intro, '', ...facts.map(([k, v]) => `${k}: ${v}`), ...(rows.length ? ['', 'Packing list:', ...pos.flatMap((po) => [...(pos.length > 1 ? [`PO ${po}`] : []), ...rows.filter((r) => r.po === po).map((r) => `- ${r.sku || '—'} · ${r.product || ''}${r.qty ? ` · ${r.qty} pcs` : ''}${r.cartons ? ` · ${r.cartons} cartons` : ''}`)]), `Total: ${f(rows.reduce((a, r) => a + n(r.qty), 0))} pcs${rows.some((r) => r.cartons) ? ` · ${f(rows.reduce((a, r) => a + n(r.cartons), 0))} cartons` : ''}`] : []), ...(asks.length ? ['', 'Please:', ...asks.map((x, n) => `  ${n + 1}. ${x}`)] : []), '', closing || '', '', 'Thank you,', 'Lulyboo Quality'].join('\n');
  return { text, html: layout({ english: true, preheader: title, body: `<tr><td style="padding:30px 0 0;"><h1 style="margin:0;font-size:24px;line-height:32px;font-weight:600;">${esc(title)}</h1></td></tr>
<tr><td style="padding:18px 0 0;"><p style="margin:0 0 12px;font-size:15px;line-height:24px;">Dear ${esc(name || 'Sir or Madam')},</p>${paras(intro)}${dl}${table}</td></tr>
${asks.length ? `<tr><td style="padding:16px 0 0;"><ol style="margin:0;padding-left:20px;font-size:15px;line-height:25px;">${asks.map((x) => `<li>${esc(x)}</li>`).join('')}</ol></td></tr>` : ''}
<tr><td style="padding:18px 0 30px;">${closing ? `<p style="margin:0 0 14px;font-size:15px;line-height:24px;">${esc(closing)}</p>` : ''}<p style="margin:0;font-size:15px;line-height:24px;">Thank you,<br>Lulyboo Quality</p></td></tr>` }) };
}
const CLOSING = 'Please reply to this email and keep the reference in the subject.';

async function context(db, i) {
  const sup = await db.get('suppliers', i.supplier_id).catch(() => null) || {};
  const co = i.company_id ? await db.get('inspection_companies', i.company_id).catch(() => null) : null;
  const lines = (await db.list('plan_orders', { filters: { supplier_id: i.supplier_id } }).catch(() => [])).filter((l) => posOf(i).some((p) => PL.normPo(p) === PL.normPo(l.po)));
  const ctn = (l) => l.cartons || (l.units_per_carton && l.qty ? Math.ceil(l.qty / l.units_per_carton) : null);
  const rows = lines.map((l) => ({ po: l.po, sku: l.sku || '', product: l.product || '', qty: l.qty ? Number(l.qty).toLocaleString('en-US') : '', cartons: ctn(l) ? Number(ctn(l)).toLocaleString('en-US') : '' }));
  const totalQty = lines.reduce((a, l) => a + (Number(l.qty) || 0), 0); const totalCtn = lines.reduce((a, l) => a + (ctn(l) || 0), 0);
  const addr = [sup.address, sup.city, sup.province, sup.country].filter(Boolean).join(', ');
  const contact = [sup.contact_name, sup.phone || sup.wechat].filter(Boolean).join(' · ');
  return { sup, co, lines, rows, totalQty, totalCtn, addr, contact };
}
/** Always copied on inspection requests (INSPECTION_CC overrides, comma separated). */
const ALWAYS_CC = String(process.env.INSPECTION_CC || 'marsel@lulyboo.com').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
const longDay = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : 'to be agreed');

/** The request to the inspection company (cc the supplier). `edits`: { to, cc, intro }. */
async function requestDraft(db, i, edits = {}) {
  const c = await context(db, i);
  const P = require('./projects');
  const to = edits.to?.length ? edits.to : [c.co?.email].filter(Boolean);
  const cc = edits.cc?.length ? edits.cc : [...(c.co?.cc ? String(c.co.cc).split(/[,;\s]+/) : []), ...(await P.supplierRecipients(db, c.sup).catch(() => []))].filter(Boolean);
  const sd = !i.inspection_date && i.supplier_date ? i.supplier_date : null;
  const intro = edits.intro || `Please arrange a ${TYPES[i.type] || 'pre-shipment inspection'} for ${c.sup.name || 'our supplier'}, PO ${posOf(i).join(', ')}${i.inspection_date ? `, on ${longDay(i.inspection_date)}` : sd ? `. The factory confirms all goods are finished and packed from ${longDay(sd)} — please schedule the inspection on that day or the next possible one and tell us the date` : ''}. Our testing requirements are attached — please follow them and report against them.`;
  const facts = [['Reference', i.ref], ['Inspection', TYPES[i.type] || 'Pre-shipment (PSI)'], ['Date', i.inspection_date ? longDay(i.inspection_date) : sd ? `from ${longDay(sd)} (factory ready) — please schedule` : 'please propose'], ['AQL', i.aql || 'General level II · 2.5 / 4.0'], ['Factory', c.sup.name || ''], ...(c.addr ? [['Address', c.addr]] : []), ...(c.contact ? [['Contact', c.contact]] : []), ['Total', `${c.totalQty.toLocaleString('en-US')} pcs${c.totalCtn ? ` · ${c.totalCtn.toLocaleString('en-US')} cartons` : ''}`]];
  const asks = ['Confirm the inspection date and the inspector', 'Send the inspection report (PDF) and your invoice to this email when done'];
  const m = mail({ title: `Inspection request ${i.ref}`, name: c.co?.contact || c.co?.name, intro, rows: c.rows, facts, asks, closing: CLOSING });
  for (const e of ALWAYS_CC) if (!cc.some((x) => x.toLowerCase() === e)) cc.push(e);
  return { to, cc: [...new Set(cc.map((e) => e.toLowerCase()))].filter((e) => !to.map((x) => x.toLowerCase()).includes(e)), subject: `Inspection request ${i.ref} — PO ${posOf(i).join(', ')}, ${c.sup.name || ''}, ${SHORT[i.type] || 'PSI'}${i.inspection_date ? ` ${PL.short(i.inspection_date)}` : ''}`, intro, ...m, ctx: c };
}

async function attachmentsFor(db, i) {
  const files = await db.list('plan_files', { filters: { supplier_id: i.supplier_id } }).catch(() => []);
  const pick = reqSet(files, i);   // inspection documents only — PO / order files are not sent
  const out = [];
  for (const f of pick) { try { out.push({ filename: f.name, content: await db.docs.download(f.path) }); } catch { /* skip unreadable */ } }
  return out;
}

async function sendRequest(db, config, i, { edits = {}, by = null } = {}) {
  const d = await requestDraft(db, i, edits);
  if (!d.to.length) throw new Error('The inspection company has no email — add it under Inspection companies');
  await sendEmail(config, { to: d.to, cc: d.cc, subject: d.subject, text: d.text, html: d.html, replyTo: [inspectAddress()], attachments: await attachmentsFor(db, i) });
  const patch = { status: ['todo', 'requested'].includes(i.status) ? 'requested' : i.status, request_sent_at: now(), log: withLog(i, `Request sent to ${d.to.join(', ')}${d.cc.length ? ` · cc ${d.cc.join(', ')}` : ''}`, by), updated_at: now() };
  await db.update('inspections', { id: i.id }, patch);
  return { ...i, ...patch };
}

/** The two confirmation emails N days before: inspector + supplier. `only`: 'inspector' | 'supplier' for a reminder. */
async function sendConfirmations(db, config, i, { by = null, only = null, reminder = false } = {}) {
  const c = await context(db, i);
  const P = require('./projects');
  const sent = [];
  const day = longDay(i.inspection_date);
  const pre = reminder ? 'Reminder: ' : '';
  if ((!only || only === 'inspector') && c.co?.email) {
    const m = mail({ title: `${pre}Please confirm inspection ${i.ref}`, name: c.co.contact || c.co.name, intro: `The ${TYPES[i.type] || 'inspection'} for ${c.sup.name} is on ${day}. Please confirm the date and tell us the inspector's name. Final quantities are below.`, rows: c.rows, facts: [['Reference', i.ref], ['Date', day], ['Factory', c.sup.name || ''], ...(c.addr ? [['Address', c.addr]] : []), ['Total', `${c.totalQty.toLocaleString('en-US')} pcs${c.totalCtn ? ` · ${c.totalCtn.toLocaleString('en-US')} cartons` : ''}`]], closing: CLOSING });
    await sendEmail(config, { to: [c.co.email], cc: c.co.cc ? String(c.co.cc).split(/[,;\s]+/).filter(Boolean) : undefined, subject: `${pre}Please confirm inspection ${i.ref} — ${PL.short(i.inspection_date)}, ${c.sup.name || ''}`, text: m.text, html: m.html, replyTo: [inspectAddress()] });
    sent.push('inspector');
  }
  const sto = await P.supplierRecipients(db, c.sup).catch(() => []);
  if ((!only || only === 'supplier') && sto.length) {
    const m = mail({ title: `${pre}Inspection on ${PL.short(i.inspection_date)} — is the date OK?`, name: c.sup.contact_name || c.sup.name, intro: `Our inspector will come on ${day} for PO ${posOf(i).join(', ')}. Please confirm the date is OK: all goods finished and at least 80% packed in export cartons. If not, tell us the date that works.`, rows: c.rows, facts: [['Reference', i.ref], ['Inspection', TYPES[i.type] || 'Pre-shipment (PSI)'], ['Date', day]], closing: CLOSING });
    await sendEmail(config, { to: sto, subject: `${pre}Inspection ${i.ref} on ${PL.short(i.inspection_date)} — please confirm the date`, text: m.text, html: m.html, replyTo: [inspectAddress()] });
    sent.push('supplier');
  }
  if (!sent.length) throw new Error('No email address for the inspection company or the supplier');
  const patch = { updated_at: now(), log: withLog(i, `${reminder ? 'Reminder' : 'Confirmation request'} sent to the ${sent.join(' and the ')}`, by) };
  if (!reminder) { patch.confirm_sent_at = now(); for (const s of sent) patch[`${s}_confirm`] = i[`${s}_confirm`] === 'confirmed' ? 'confirmed' : 'asked'; } else patch.reminded_at = now();
  await db.update('inspections', { id: i.id }, patch);
  return { ...i, ...patch };
}

/** Status after a confirmation answer: both confirmed → confirmed. */
function afterConfirm(i) {
  if (['scheduled', 'requested'].includes(i.status) && i.inspector_confirm === 'confirmed' && (i.supplier_confirm === 'confirmed' || !i.supplier_confirm)) return 'confirmed';
  return i.status;
}

// ── Inbound email (inspect@) ────────────────────────────────────────────────
const TOOL = {
  name: 'read_inspection_email',
  description: 'Read an email about a quality inspection (from the inspection company or the supplier) and its attachments.',
  input_schema: { type: 'object', properties: {
    sender_role: { type: 'string', enum: ['inspection_company', 'supplier', 'unknown'] },
    message_type: { type: 'string', enum: ['booking_confirmed', 'date_confirmed', 'date_issue', 'quote', 'info_request', 'report', 'invoice', 'report_and_invoice', 'other'], description: 'booking_confirmed = the company booked the date (final); date_confirmed = replies "OK/confirmed" to our confirmation request; date_issue = cannot do the date / asks to move; quote = proposes a date and/or a price and asks us to approve ("is it ok?"); info_request = asks us for files or information' },
    needs_reply: { type: 'boolean', description: 'true when they ask us something: approve a date or a price, send a file, accept terms' },
    asks: { type: 'array', items: { type: 'string' }, description: 'what they ask us for, short, e.g. "Approve Dec 1", "Product specification file", "Accept Intertek T&C"' },
    fee_amount: { type: 'number', description: 'total fee quoted for the inspection, incl. travel and VAT' },
    fee_currency: { type: 'string' },
    fee_breakdown: { type: 'string', description: 'how the fee is made up, short, e.g. "USD150 × 1 man-day + travel USD26.54 + 6% VAT"' },
    their_ref: { type: 'string', description: "the inspection company's own booking / job ID" },
    sample_size: { type: 'number' },
    booked_date: { type: 'string', description: 'YYYY-MM-DD inspection date they confirmed or booked' },
    proposed_date: { type: 'string', description: 'YYYY-MM-DD new date they propose' },
    inspector: { type: 'string' },
    pos: { type: 'array', items: { type: 'string' }, description: 'PO numbers mentioned in the email or the report' },
    result: { type: 'string', enum: ['pass', 'fail', 'hold', 'unknown'], description: 'overall result stated in the report' },
    critical: { type: 'number' }, major: { type: 'number' }, minor: { type: 'number' },
    limit_major: { type: 'number' }, limit_minor: { type: 'number' }, sampled: { type: 'number' },
    findings: { type: 'string', description: 'the main defects / problems, one short line' },
    summary: { type: 'string', description: 'one or two plain sentences for the buyer' },
    invoice_no: { type: 'string' }, invoice_amount: { type: 'number' }, invoice_currency: { type: 'string' }, invoice_due: { type: 'string', description: 'YYYY-MM-DD' },
    documents: { type: 'array', items: { type: 'object', properties: { file_name: { type: 'string' }, type: { type: 'string', enum: ['report', 'invoice', 'photos', 'other'] } } } },
  } },
};
const AI_FILE = /\.(pdf|png|jpe?g|webp|gif)$/i;
async function readEmail({ text, files = [], hint = '' }) {
  const content = [];
  for (const f of files.slice(0, 5)) {
    if (!f.buffer?.length || f.buffer.length > 12 * 1024 * 1024 || !AI_FILE.test(f.name || '')) continue;
    const ext = (String(f.name).toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1];
    content.push(ext === 'pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.buffer.toString('base64') } } : { type: 'image', source: { type: 'base64', media_type: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg', data: f.buffer.toString('base64') } });
  }
  content.push({ type: 'text', text: `Today is ${PL.today()}. ${hint}\nAttachments: ${files.map((f) => f.name).join(', ') || 'none'}.\n\nEMAIL:\n${String(text || '').slice(0, 15000)}` });
  const { result } = await AI.callTool({ tool: TOOL, content, maxTokens: 1500 });
  return result || {};
}
const isSig = (f) => /^image\//i.test(f.type || '') && ((f.buffer?.length || 0) < 30 * 1024 || /logo|signature|image0\d\d|outlook|icon/i.test(f.name || ''));

async function handleInspectionEmail({ db, config, from = '', subject = '', text = '', files = [], forId = null, by: byIn = null }) {
  const { rows, companies, missing } = await loadAll(db);
  if (missing) return { matched: false, missing: true };
  const kept = files.filter((f) => f.buffer?.length && !isSig(f));
  const m = String(subject).match(REF_RE) || String(text).match(REF_RE);
  let i = forId ? rows.find((x) => x.id === forId) : m ? rows.find((x) => x.ref.toUpperCase() === `LBI-${m[1].toUpperCase()}`) : null;
  let r = {};
  if (AI.enabled()) { try { r = await readEmail({ text: `Subject: ${subject}\nFrom: ${from}\n\n${text}`, files: kept, hint: i ? `This is about inspection ${i.ref} for PO ${posOf(i).join(', ')} on ${i.inspection_date || 'date tbc'}.${['asked', 'review'].includes(i.status) ? ' We asked the supplier for the earliest date when all goods are finished and packed — put the date they give in booked_date.' : ''}` : '' }); } catch (e) { r = { summary: `Could not read it automatically (${String(e.message).slice(0, 80)}).` }; } }
  // no reference: find the inspection by the PO numbers in the report
  if (!i) {
    const pos = (r.pos || []).map((p) => PL.normPo(p)).filter(Boolean);
    const rank = (x) => (['requested', 'scheduled', 'confirmed', 'report'].includes(x.status) ? 0 : x.status === 'todo' ? 1 : 2);
    const hits = rows.filter((x) => !['cancelled', 'skipped'].includes(x.status) && posOf(x).some((p) => pos.includes(PL.normPo(p)))).sort((a, b) => rank(a) - rank(b) || String(b.created_at).localeCompare(String(a.created_at)));
    i = hits[0] || null;
  }
  if (!i) return { matched: false };
  const fromAddr = String(from).toLowerCase().match(/[^\s<>"]+@[^\s<>"]+/)?.[0] || '';
  const co = companies.find((c) => c.id === i.company_id);
  const sameDomain = (a, b) => a && b && a.split('@')[1] === String(b).toLowerCase().split('@')[1];
  const role = co && (sameDomain(fromAddr, co.email) || String(co.cc || '').toLowerCase().includes(fromAddr)) ? 'inspector' : r.sender_role === 'supplier' ? 'supplier' : r.sender_role === 'inspection_company' ? 'inspector' : byIn ? 'inspector' : 'supplier';
  const by = byIn ? `Added by ${byIn}` : `Email from ${fromAddr || 'unknown'}`;
  const patch = { updated_at: now() }; const notes = [];
  // files: report / invoice / photos — as PO documents on every PO of the inspection
  const docType = (f) => (r.documents || []).find((d) => d.file_name && String(f.name).toLowerCase().includes(String(d.file_name).toLowerCase().replace(/\.[a-z0-9]+$/, '')))?.type
    || (/invoice|inv[-_ ]?\d|debit/i.test(f.name) ? 'invoice' : /report|rpt|inspection|psi|dupro/i.test(f.name) ? 'report' : /^image\//.test(f.type || '') ? 'photos' : ['report', 'report_and_invoice'].includes(r.message_type) ? 'report' : r.message_type === 'invoice' ? 'invoice' : 'other');
  const KIND = { report: 'Inspection report', invoice: 'Inspection invoice', photos: 'Inspection photos', other: 'Inspection document' };
  const stored = [];
  for (const f of kept) { const t = docType(f); const rec = await storeFile(db, i, f, KIND[t], by); if (rec) { stored.push({ t, rec }); if (t === 'invoice' && !i.invoice_file_id) patch.invoice_file_id = rec.id; } }
  const hasReport = stored.some((s) => s.t === 'report') || ['report', 'report_and_invoice'].includes(r.message_type) && stored.length;
  if (hasReport) {
    patch.ai = { result: r.result || 'unknown', critical: num(r.critical), major: num(r.major), minor: num(r.minor), limit_major: num(r.limit_major), limit_minor: num(r.limit_minor), sampled: num(r.sampled), findings: r.findings || '', summary: r.summary || '', pos: r.pos || [], at: now() };
    if (!['passed', 'failed'].includes(i.status)) patch.status = 'report';
    notes.push(`Report received — AI suggests ${String(r.result || 'unknown').toUpperCase()}`);
  }
  if (r.invoice_amount != null || r.invoice_no || stored.some((s) => s.t === 'invoice')) {
    if (r.invoice_no) patch.invoice_no = String(r.invoice_no).slice(0, 60);
    if (r.invoice_amount != null) patch.invoice_amount = num(r.invoice_amount);
    if (PL.isoDay(r.invoice_due)) patch.invoice_due = PL.isoDay(r.invoice_due);
    notes.push(`Invoice${r.invoice_no ? ` ${r.invoice_no}` : ''}${r.invoice_amount != null ? ` · ${usd(r.invoice_amount)}${r.invoice_currency && !/usd/i.test(r.invoice_currency) ? ` (${r.invoice_currency} — check)` : ''}` : ''}`);
  }
  if (!hasReport && ['booking_confirmed', 'date_confirmed'].includes(r.message_type)) {
    const d = PL.isoDay(r.booked_date);
    if (role === 'inspector') {
      if (d && d !== i.inspection_date) patch.inspection_date = d;
      if (i.confirm_sent_at) { patch.inspector_confirm = 'confirmed'; patch.inspector_note = (r.summary || '').slice(0, 300); }
      if (['todo', 'requested'].includes(i.status)) patch.status = 'scheduled';
      notes.push(i.confirm_sent_at ? 'Inspector confirmed the date' : `Inspection company booked ${PL.short(d || i.inspection_date)}${r.inspector ? ` · ${r.inspector}` : ''}`);
    } else { patch.supplier_confirm = 'confirmed'; patch.supplier_note = (r.summary || '').slice(0, 300); notes.push('Supplier confirmed the date'); }
  }
  // supplier first: the supplier's earliest date → your review (24 h), then it goes to the inspection company
  const sd = PL.isoDay(r.booked_date) || PL.isoDay(r.proposed_date);
  if (!hasReport && role === 'supplier' && ['asked', 'review'].includes(i.status) && sd) {
    const past = sd < PL.today();
    Object.assign(patch, { supplier_date: sd, status: 'review', review_until: new Date(Date.now() + ASK.review_hours * 3600e3).toISOString(), ...(past ? { hold: true } : {}) });
    notes.push(past ? `Supplier's date ${PL.short(sd)} has already passed — on hold, not sent; set a new date` : `Supplier's earliest date: ${PL.short(sd)} — your review; it goes to the inspection company automatically in ${ASK.review_hours} h`);
  } else
  // a quote / proposal is not applied: it waits for your answer (Approve · Other date · Decline · Reply)
  if (!hasReport && r.message_type === 'quote') notes.push(`${role === 'inspector' ? 'Inspection company' : 'Supplier'} proposes${PL.isoDay(r.proposed_date || r.booked_date) ? ` ${PL.short(PL.isoDay(r.proposed_date || r.booked_date))}` : ''}${r.fee_amount != null ? ` · ${usd(r.fee_amount)}` : ''} — waiting for your answer`);
  if (r.their_ref && !i.their_ref) patch.their_ref = String(r.their_ref).slice(0, 60);
  if (!hasReport && r.message_type === 'date_issue') {
    patch[`${role}_confirm`] = 'issue'; patch[`${role}_note`] = (r.summary || text).slice(0, 300);
    if (PL.isoDay(r.proposed_date)) patch.proposed_date = PL.isoDay(r.proposed_date);
    notes.push(`${role === 'inspector' ? 'Inspector' : 'Supplier'} has an issue with the date${patch.proposed_date ? ` — proposes ${PL.short(patch.proposed_date)}` : ''}`);
  }
  const next = { ...i, ...patch };
  if (!patch.status) { const s = afterConfirm(next); if (s !== i.status) patch.status = s; }
  if (!notes.length) notes.push(`Email from ${role === 'inspector' ? 'the inspection company' : 'the supplier'}${stored.length ? ` with ${stored.length} file${stored.length > 1 ? 's' : ''}` : ''}${r.summary ? `: ${r.summary}` : ''}`);
  patch.log = withLog(i, notes.join(' · '), by);
  // the message itself, for the Messages thread and your answer
  const type = hasReport ? 'report' : r.message_type || 'other';
  const open = !hasReport && (r.needs_reply === true || ['quote', 'info_request', 'date_issue'].includes(type) || (r.asks || []).length > 0);
  patch.messages = [...(i.messages || []), { id: Math.random().toString(36).slice(2, 10), dir: 'in', at: now(), from: fromAddr || String(from).slice(0, 120), role, subject: String(subject).slice(0, 300), text: String(text).slice(0, 6000), by: byIn || null,
    files: stored.map((x) => ({ id: x.rec.id, name: x.rec.name, kind: x.t })), status: open ? 'open' : 'info',
    ai: { type, summary: String(r.summary || '').slice(0, 600), date: PL.isoDay(r.proposed_date) || PL.isoDay(r.booked_date) || null, fee: num(r.fee_amount), currency: r.fee_currency || null, fee_breakdown: r.fee_breakdown ? String(r.fee_breakdown).slice(0, 200) : null, their_ref: r.their_ref ? String(r.their_ref).slice(0, 60) : null, sample: num(r.sample_size), asks: (r.asks || []).map((x) => String(x).slice(0, 160)).slice(0, 8), result: r.result || null } }].slice(-40);
  try { await db.update('inspections', { id: i.id }, patch); }
  catch (e) { if (!/messages|their_ref|column|schema cache/i.test(e.message)) throw e; delete patch.messages; delete patch.their_ref; await db.update('inspections', { id: i.id }, patch); }   // before supabase/inspection-messages.sql
  await tell(db, config, { ...i, ...patch }, notes.join(' · '));
  return { matched: true, id: i.id, files: stored.length, type: r.message_type || 'other' };
}

async function tell(db, config, i, note, { email = true } = {}) {
  const sup = await db.get('suppliers', i.supplier_id).catch(() => null);
  const link = `${config.publicUrl}/admin/orders/inspections/${i.id}`;
  const title = `${i.ref} · ${sup?.name || 'Supplier'} · PO ${posOf(i).join(', ')}`;
  try {
    const tg = require('./telegram');
    const st = (await db.list('settings', { limit: 1 }).catch(() => []))[0];
    if (tg.enabled() && st?.telegram_chat_id) await tg.sendMessage(st.telegram_chat_id, `🔍 <b>Inspection</b> ${tg.escapeHtml(title)}\n${tg.escapeHtml(note)}\n${link}`);
  } catch (e) { console.error('Inspection Telegram failed:', e.message); }
  if (email) { try { await require('./projects').notifyOwner(config, `[Inspection] ${title}`, `${note}\n\n${link}`, { title: 'Inspection', intro: note, project: title, button: 'Open', link }); } catch { /* best effort */ } }
}

// ── Decisions / invoice ─────────────────────────────────────────────────────
async function decide(db, i, decision, { note = '', by = null } = {}) {
  if (!['pass', 'fail', 'pass_notes'].includes(decision)) throw new Error('Choose Pass, Fail or Pass with notes');
  const patch = { decision, decision_note: String(note || '').slice(0, 1000) || null, decided_at: now(), decided_by: by, status: decision === 'fail' ? 'failed' : 'passed', updated_at: now() };
  patch.log = withLog(i, `${decision === 'fail' ? 'Failed' : decision === 'pass_notes' ? 'Passed with notes' : 'Passed'}${note ? ` — ${note}` : ''}`, by);
  await db.update('inspections', { id: i.id }, patch);
  return { ...i, ...patch };
}

/** Per PO: the latest inspection's state for the booking check. ok = passed. */
function poGate(rows, sid, po) {
  const list = rows.filter((i) => i.status !== 'cancelled' && covers(i, sid, po)).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  if (!list.length) return { need: true, ok: false, text: 'no inspection yet' };
  if (list.some((i) => i.status === 'passed')) return { need: true, ok: true, text: 'passed' };
  if (list.every((i) => i.status === 'skipped')) return { need: false, ok: true, text: 'not needed' };
  const i = list.find((x) => x.status !== 'skipped');
  return { need: true, ok: false, text: STATUS[i.status]?.[0].toLowerCase() || i.status, ref: i.ref, id: i.id };
}

// ── Supplier first: ask → supplier's date → your review → the inspection company ──
/** Open POs by "supplier|PO": { ready, qty, lines }. */
async function readyMap(db) { const m = {}; for (const p of await openPos(db)) m[`${p.supplier_id}|${PL.normPo(p.po)}`] = p; return m; }
/** The earliest ready date of the POs of an inspection. */
const readyOf = (i, rm) => posOf(i).map((p) => rm[`${i.supplier_id}|${PL.normPo(p)}`]?.ready).filter(Boolean).map((d) => String(d).slice(0, 10)).sort()[0] || null;
/** Which inspection company: the one on the inspection, else the supplier's, else the default (or the only active one). */
function companyFor(i, companies, sup) {
  const act = companies.filter((c) => c.active !== false);
  return companies.find((c) => c.id === i.company_id) || act.find((c) => c.id === sup?.inspection_company_id) || act.find((c) => c.is_default) || (act.length === 1 ? act[0] : null);
}
/** The email to the supplier: the earliest date all goods of these POs are finished and packed. */
async function askDraft(db, i, rm, { reminder = false } = {}) {
  const c = await context(db, i); const P = require('./projects');
  const to = await P.supplierRecipients(db, c.sup).catch(() => []);
  const pos = posOf(i); const many = pos.length > 1;
  const facts = [['Reference', i.ref], ...pos.map((p) => [`PO ${p}`, rm[`${i.supplier_id}|${PL.normPo(p)}`]?.ready ? `ready ${longDay(String(rm[`${i.supplier_id}|${PL.normPo(p)}`].ready).slice(0, 10))}` : 'ready date tbc'])];
  const intro = `${reminder ? 'We have not received your answer yet. ' : ''}Your order${many ? 's' : ''} below will be ready soon. We will book ${many ? 'one pre-shipment inspection for all of them' : 'a pre-shipment inspection'}.\n\nPlease reply with the earliest date when all goods are 100% finished and packed, so the inspector can come that day.${many ? ' If one PO will be later, tell us — we can inspect it separately.' : ''}`;
  const m = mail({ title: `${reminder ? 'Reminder: ' : ''}Inspection date — PO ${pos.join(', ')}`, name: c.sup.contact_name || c.sup.name, intro, rows: c.rows, facts, closing: CLOSING });
  return { to, cc: ALWAYS_CC.filter((e) => !to.includes(e)), subject: `${reminder ? 'Reminder: ' : ''}Inspection date — PO ${pos.join(', ')} [${i.ref}]`, ...m };
}
/** Settings: automatic supplier emails (ask 14 days before ready + reminder). Off by default — you ask from the calendar. */
async function autoAsk(db) { const st = (await db.list('settings', { limit: 1 }).catch(() => []))[0]; return !!st?.inspection_auto_ask; }
async function setAutoAsk(db, on) {
  const st = (await db.list('settings', { limit: 1 }).catch(() => []))[0];
  if (st) await db.update('settings', { id: st.id }, { inspection_auto_ask: !!on }); else await db.insert('settings', { inspection_auto_ask: !!on });
}
/** Last email to the supplier about this inspection (ask or reminder). */
const lastAsk = (i) => [i.asked_at, i.asked_reminded_at].filter(Boolean).sort().pop() || null;
async function askSupplier(db, config, i, rm, { reminder = false, by = null } = {}) {
  const ready = readyOf(i, rm);
  if (ready && ready < PL.today()) throw new Error(`The ready date ${PL.short(ready)} has passed — no email sent`);
  const last = lastAsk(i);
  if (last && Date.now() - Date.parse(last) < ASK.remind_after * 24 * 3600e3) throw new Error(`The supplier was emailed ${PL.short(String(last).slice(0, 10))} — wait ${ASK.remind_after} days before writing again`);
  if (reminder && !i.asked_at) throw new Error('Ask the supplier first');
  const d = await askDraft(db, i, rm, { reminder });
  if (!d.to.length) throw new Error('The supplier has no email address');
  await sendEmail(config, { to: d.to, cc: d.cc, subject: d.subject, text: d.text, html: d.html, replyTo: [inspectAddress()] });
  const at = now();
  const patch = reminder ? { asked_reminded_at: at } : { status: 'asked', asked_at: at };
  Object.assign(patch, { updated_at: at, log: withLog(i, `${reminder ? 'Reminder to the supplier' : 'Supplier asked for the earliest inspection date'} — ${d.to.join(', ')}`, by),
    messages: [...(i.messages || []), { id: Math.random().toString(36).slice(2, 10), dir: 'out', at, to: d.to.join(', '), cc: d.cc.join(', '), subject: d.subject, text: d.text.slice(0, 6000), action: reminder ? 'ask_reminder' : 'ask', by }].slice(-40) });
  await db.update('inspections', { id: i.id }, patch);
  return { ...i, ...patch };
}
/** Same supplier, "to request", ready within 7 days of this one → joined into it (one inspection, one email). */
async function joinNear(db, i, rm, rows) {
  const ready = readyOf(i, rm); if (!ready) return i;
  const group = rows.filter((x) => x.id !== i.id && x.status === 'todo' && !x.hold && !x.inspection_date && x.supplier_id === i.supplier_id && readyOf(x, rm) && readyOf(x, rm) >= PL.today() && readyOf(x, rm) >= PL.addDays(ready, -ASK.join_days) && readyOf(x, rm) <= PL.addDays(ready, ASK.join_days));
  if (!group.length) return i;
  const pos = [...new Set([...posOf(i), ...group.flatMap(posOf)])];
  for (const b of group) await db.remove('inspections', { id: b.id });
  const first = [ready, ...group.map((b) => readyOf(b, rm))].sort()[0];
  const patch = { pos, target_date: PL.addDays(first, -LEAD.before_ready), log: withLog(i, `Joined: PO ${pos.join(', ')} — ready within ${ASK.join_days} days, one inspection`) };
  await db.update('inspections', { id: i.id }, patch); return { ...i, ...patch };
}
/** You click "Ask the supplier": joins POs ready within 7 days, then one email. */
async function askNow(db, config, i, { by = null } = {}) {
  const { rows } = await loadAll(db); const rm = await readyMap(db);
  if (!['todo', 'asked'].includes(i.status)) throw new Error('The date is already known');
  const j = i.status === 'todo' ? await joinNear(db, i, rm, rows) : i;
  return askSupplier(db, config, j, rm, { reminder: i.status === 'asked', by });
}
/** After your review (or 24 h without one): the request goes to the inspection company with the supplier's date. */
async function sendToCompany(db, config, i, { by = null, auto = false } = {}) {
  if (!i.inspection_date && i.supplier_date && i.supplier_date < PL.today()) throw new Error(`The supplier's date ${PL.short(i.supplier_date)} has passed — set a new date first`);
  if (i.inspection_date && i.inspection_date < PL.today()) throw new Error(`The inspection date ${PL.short(i.inspection_date)} has passed — set a new date first`);
  const { companies } = await loadAll(db); const sup = await db.get('suppliers', i.supplier_id).catch(() => null);
  const co = companyFor(i, companies, sup);
  if (!co) { await db.update('inspections', { id: i.id }, { hold: true, updated_at: now(), log: withLog(i, 'No inspection company to send it to — choose one (Inspection companies → default)', by) }); throw new Error('Choose an inspection company first (mark one as default under Inspection companies)'); }
  const j = { ...i, company_id: co.id };
  if (i.company_id !== co.id) await db.update('inspections', { id: i.id }, { company_id: co.id });
  const out = await sendRequest(db, config, j, { by });
  const patch = { status: 'requested', hold: false, review_until: null, updated_at: now(), log: withLog(out, `${auto ? 'No review in 24 h — sent' : 'Approved — sent'} to ${co.name}${i.supplier_date ? ` with the supplier's date ${PL.short(i.supplier_date)}` : ''}`, by) };
  await db.update('inspections', { id: i.id }, patch);
  return { ...out, ...patch };
}
/** Your review: approve (send now) · date (change the supplier's date) · hold (stop the 24 h send) · split (one PO on its own) · add (another PO). */
async function review(db, config, i, action, { date = null, po = null, by = null } = {}) {
  const at = now();
  if (action === 'approve') return sendToCompany(db, config, i, { by });
  if (action === 'ask') return askNow(db, config, i, { by });
  if (action === 'date') {
    const d = PL.isoDay(date); if (!d) throw new Error('Choose a date');
    if (d < PL.today()) throw new Error('Choose a date from today on');
    const patch = { supplier_date: d, status: ['todo', 'asked'].includes(i.status) ? 'review' : i.status, review_until: i.review_until || new Date(Date.now() + ASK.review_hours * 3600e3).toISOString(), updated_at: at, log: withLog(i, `Date set to ${PL.short(d)}`, by) };
    await db.update('inspections', { id: i.id }, patch); return { ...i, ...patch };
  }
  if (action === 'hold') { const patch = { hold: !i.hold, updated_at: at, log: withLog(i, i.hold ? 'Released — goes to the company automatically' : 'On hold — not sent automatically', by) }; await db.update('inspections', { id: i.id }, patch); return { ...i, ...patch }; }
  if (action === 'split') {
    const p = posOf(i).find((x) => PL.normPo(x) === PL.normPo(po)); if (!p || posOf(i).length < 2) throw new Error('Choose one of its POs');
    const rest = posOf(i).filter((x) => x !== p);
    const n = await db.insert('inspections', { ref: newRef(), supplier_id: i.supplier_id, pos: [p], type: i.type, status: i.status, target_date: i.target_date, supplier_date: i.supplier_date || null, asked_at: i.asked_at || null, review_until: i.review_until || null, hold: true, company_id: i.company_id || null, log: [logEntry(`Split from ${i.ref} — on hold, set its own date`, by)], created_at: at });
    await db.update('inspections', { id: i.id }, { pos: rest, updated_at: at, log: withLog(i, `PO ${p} split off → ${n.ref}`, by) });
    return n;
  }
  if (action === 'add') {
    const { rows } = await loadAll(db); const rm = await readyMap(db);
    const key = `${i.supplier_id}|${PL.normPo(po)}`; if (!rm[key]) throw new Error('Choose an open PO of this supplier');
    if (posOf(i).some((x) => PL.normPo(x) === PL.normPo(po))) throw new Error('That PO is already in this inspection');
    const other = rows.find((x) => x.id !== i.id && !['cancelled', 'skipped'].includes(x.status) && covers(x, i.supplier_id, po));
    if (other && other.status !== 'todo') throw new Error(`PO ${po} already has inspection ${other.ref} (${STATUS[other.status]?.[0] || other.status})`);
    if (other) await db.remove('inspections', { id: other.id });
    const patch = { pos: [...posOf(i), rm[key].po], updated_at: at, log: withLog(i, `PO ${rm[key].po} added`, by) };
    await db.update('inspections', { id: i.id }, patch); return { ...i, ...patch };
  }
  throw new Error('Unknown action');
}
/** The inspection company sets the day (their login). */
async function schedule(db, config, i, date, { by = null, note = '' } = {}) {
  const d = PL.isoDay(date); if (!d) throw new Error('Choose the inspection day');
  if (d < PL.today()) throw new Error('Choose a day from today on');
  const patch = { inspection_date: d, status: ['report', 'passed', 'failed'].includes(i.status) ? i.status : i.inspection_date && i.inspection_date !== d ? 'scheduled' : ['confirmed'].includes(i.status) ? i.status : 'scheduled', updated_at: now(),
    ...(i.inspection_date && i.inspection_date !== d ? { confirm_sent_at: null, inspector_confirm: null, supplier_confirm: null, reminded_at: null } : {}),
    log: withLog(i, `Inspection day set by the inspection company: ${PL.short(d)}${note ? ` — ${String(note).slice(0, 200)}` : ''}`, by) };
  await db.update('inspections', { id: i.id }, patch);
  await tell(db, config, { ...i, ...patch }, `${by || 'The inspection company'} scheduled the inspection on ${PL.short(d)}${note ? ` — ${note}` : ''}.`, { email: true });
  return { ...i, ...patch };
}
/** Hourly: ask suppliers 14 days before ready (joining POs), remind, tell you, send reviewed dates after 24 h. */
async function runSupplierFirst(db, config, rows) {
  const today = PL.today(); const rm = await readyMap(db); const out = { asked: 0, joined: 0, reminded: 0, sent: 0 };
  const sups = Object.fromEntries((await db.list('suppliers').catch(() => [])).map((s) => [s.id, s]));
  const auto = await autoAsk(db);
  // 1. ask (only when automatic emails are on — otherwise you ask from the calendar): "to request" rows whose earliest ready date is ≤ 14 days away; same supplier, ready within 7 days → one inspection
  // ready date already passed → no email (you book those yourself)
  const todo = !auto ? [] : rows.filter((x) => x.status === 'todo' && !x.hold && !x.inspection_date && readyOf(x, rm) && readyOf(x, rm) >= today).map((x) => ({ x, ready: readyOf(x, rm) })).sort((a, b) => a.ready.localeCompare(b.ready));
  const used = new Set();
  // at most one inspection email per supplier per day
  const mailed = new Set(rows.filter((x) => lastAsk(x) && Date.now() - Date.parse(lastAsk(x)) < 24 * 3600e3).map((x) => x.supplier_id));
  for (const a of todo) {
    if (used.has(a.x.id) || a.ready > PL.addDays(today, ASK.before_ready) || mailed.has(a.x.supplier_id)) continue;
    if ((a.x.log || []).some((l) => String(l.at).slice(0, 10) === today && /Couldn't ask the supplier/.test(l.text))) continue;
    const group = todo.filter((b) => !used.has(b.x.id) && b.x.supplier_id === a.x.supplier_id && b.ready <= PL.addDays(a.ready, ASK.join_days));
    group.forEach((b) => used.add(b.x.id));
    let i = a.x;
    if (group.length > 1) {
      const pos = [...new Set(group.flatMap((b) => posOf(b.x)))];
      for (const b of group.slice(1)) await db.remove('inspections', { id: b.x.id });
      const patch = { pos, target_date: PL.addDays(a.ready, -LEAD.before_ready), log: withLog(i, `Joined: PO ${pos.join(', ')} — ready within ${ASK.join_days} days, one inspection`) };
      await db.update('inspections', { id: i.id }, patch); i = { ...i, ...patch }; out.joined += group.length - 1;
    }
    try { await askSupplier(db, config, i, rm); out.asked++; mailed.add(i.supplier_id); }
    catch (e) { await db.update('inspections', { id: i.id }, { log: withLog(i, `Couldn't ask the supplier: ${e.message}`), updated_at: now() }).catch(() => null); await tell(db, config, i, `Couldn't ask ${sups[i.supplier_id]?.name || 'the supplier'} for the inspection date: ${e.message}`, { email: false }); }
  }
  // 2. no answer: reminder after 2 days, tell you after 4
  for (const i of rows.filter((x) => x.status === 'asked' && x.asked_at && !x.supplier_date && (readyOf(x, rm) || today) >= today)) {
    const day = String(i.asked_at).slice(0, 10);
    if (auto && !i.asked_reminded_at && PL.addDays(day, ASK.remind_after) <= today) { if (mailed.has(i.supplier_id)) continue; try { await askSupplier(db, config, i, rm, { reminder: true }); out.reminded++; mailed.add(i.supplier_id); } catch { /* logged on the next run */ } }
    else if (PL.addDays(String(lastAsk(i)).slice(0, 10), ASK.tell_after) <= today && !(i.log || []).some((l) => /No answer from the supplier/.test(l.text))) {
      await db.update('inspections', { id: i.id }, { log: withLog(i, `No answer from the supplier for ${ASK.tell_after} days`), updated_at: now() });
      await tell(db, config, i, `No answer from ${sups[i.supplier_id]?.name || 'the supplier'} for ${ASK.tell_after} days about the inspection date — call or set the date yourself.`);
    }
  }
  // 3. your review: nothing done in 24 h → to the inspection company
  for (const i of rows.filter((x) => x.status === 'review' && !x.hold && x.review_until && x.review_until <= now())) {
    if (i.supplier_date && i.supplier_date < today) {   // the date passed while waiting: hold it, don't email a past date
      await db.update('inspections', { id: i.id }, { hold: true, updated_at: now(), log: withLog(i, `Not sent: the supplier's date ${PL.short(i.supplier_date)} has passed — set a new date`) });
      await tell(db, config, i, `The supplier's date ${PL.short(i.supplier_date)} for ${i.ref} has passed, so it was not sent to the inspection company — set a new date.`);
      continue;
    }
    try { await sendToCompany(db, config, i, { auto: true }); out.sent++; }
    catch (e) { await tell(db, config, i, `Couldn't send it to the inspection company: ${e.message}`); }
  }
  return out;
}

// ── Hourly run ──────────────────────────────────────────────────────────────
async function runInspections({ db, config }) {
  const { rows, missing } = await loadAll(db);
  if (missing) return { missing: true };
  const today = PL.today();
  let created = 0, confirms = 0, reminders = 0;
  // 1. new POs → a "to request" row + Telegram, once
  for (const p of await needs(db, { rows })) {
    const i = await db.insert('inspections', { ref: newRef(), supplier_id: p.supplier_id, pos: [p.po], type: 'psi', status: 'todo', target_date: p.target, log: [logEntry(`New PO — inspection needed${p.target ? ` around ${PL.short(p.target)}, book by ${PL.short(p.bookBy)}` : ''}`)], created_at: now() });
    rows.push(i); created++;
    await tell(db, config, i, `New PO ${p.po} (${p.supplier}) — schedule the inspection${p.target ? `: inspect around ${PL.short(p.target)}, book by ${PL.short(p.bookBy)}` : ''}.`, { email: false });
  }
  // 1b. supplier first (ask, remind, review → company)
  let sf = {}; try { sf = await runSupplierFirst(db, config, rows); } catch (e) { if (!/column|schema cache|asked_at|supplier_date|review_until|hold/i.test(e.message)) throw e; sf = { missing: true }; }
  // 2. confirmations N days before the inspection day
  for (const i of rows.filter((x) => ['requested', 'scheduled'].includes(x.status) && x.inspection_date && !x.confirm_sent_at)) {
    if (today < PL.addDays(i.inspection_date, -(i.confirm_days ?? 7)) || today > i.inspection_date) continue;
    try { await sendConfirmations(db, config, i); confirms++; } catch (e) { await db.update('inspections', { id: i.id }, { log: withLog(i, `Confirmation emails failed: ${e.message}`), updated_at: now() }).catch(() => null); }
  }
  // 3. no answer in 2 days → reminder to whoever hasn't answered + Telegram
  for (const i of rows.filter((x) => x.confirm_sent_at && !x.reminded_at && ['requested', 'scheduled'].includes(x.status) && x.inspection_date >= today)) {
    if (PL.addDays(String(i.confirm_sent_at).slice(0, 10), LEAD.remind_after) > today) continue;
    const waiting = ['inspector', 'supplier'].filter((s) => i[`${s}_confirm`] === 'asked');
    if (!waiting.length) continue;
    for (const s of waiting) { try { await sendConfirmations(db, config, i, { only: s, reminder: true }); } catch { /* logged in the row */ } }
    await db.update('inspections', { id: i.id }, { reminded_at: now(), updated_at: now() }).catch(() => null);
    await tell(db, config, i, `No answer from the ${waiting.join(' and the ')} about ${PL.short(i.inspection_date)} — reminder sent.`, { email: false });
    reminders++;
  }
  // 4. Monday: what's open (to request, decisions, invoices due this week)
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  const st = (await db.list('settings', { limit: 1 }).catch(() => []))[0];
  if (dow === 1 && st && st.inspections_digest_on !== today && new Date().getUTCHours() >= 16) {
    const todo = rows.filter((x) => x.status === 'todo'); const dec = rows.filter((x) => x.status === 'report');
    const due = rows.filter((x) => x.invoice_amount && !x.paid_at && x.invoice_due && x.invoice_due <= PL.addDays(today, 6));
    if (todo.length || dec.length || due.length) {
      try {
        const tg = require('./telegram');
        if (tg.enabled() && st.telegram_chat_id) await tg.sendMessage(st.telegram_chat_id, [`🔍 <b>Inspections this week</b>`, todo.length ? `To request: ${todo.length} (${todo.slice(0, 6).map((x) => posOf(x).join('+')).join(', ')})` : '', dec.length ? `Reports waiting for your decision: ${dec.length}` : '', due.length ? `Invoices due: ${due.length} · ${usd(due.reduce((a, x) => a + Number(x.invoice_amount), 0))}` : '', `${config.publicUrl}/admin/orders/inspections`].filter(Boolean).join('\n'));
      } catch (e) { console.error('Inspection digest failed:', e.message); }
    }
    await db.update('settings', { id: st.id }, { inspections_digest_on: today }).catch(() => null);
  }
  return { created, confirms, reminders, ...sf };
}

// ── Your answer to a message (Approve · Other date · Decline · Reply) ─────────
const ACTIONS = { approve: 'Approve', date: 'Propose another date', decline: 'Decline', reply: 'Reply / send info' };
const money = (v, cur) => (v == null ? '' : `${cur && !/usd/i.test(cur) ? `${cur} ` : 'USD '}${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
/** Prefilled email for each answer: { to, cc, subject, body } — edited on the page before sending. */
async function replyDraft(db, i, msg, action) {
  const c = await context(db, i); const a = msg.ai || {};
  const toInspector = msg.role !== 'supplier';
  const to = [msg.from].filter((e) => /@/.test(e || '')).concat(toInspector && !/@/.test(msg.from || '') ? [c.co?.email].filter(Boolean) : []);
  const cc = [...new Set([...(toInspector && c.co?.cc ? String(c.co.cc).split(/[,;\s]+/) : []), ...ALWAYS_CC].map((e) => e.toLowerCase()).filter((e) => e && !to.includes(e)))];
  const guess = (() => { const l = String(msg.from || '').split('@')[0].split(/[._-]/)[0]; return /^[a-z]{2,15}$/i.test(l) && !/^(info|sales|booking|service|admin|cs|qc|support|noreply|no|inspection)$/i.test(l) ? l[0].toUpperCase() + l.slice(1).toLowerCase() : ''; })();
  const name = (toInspector ? c.co?.contact : c.sup?.contact_name) || guess;
  const subj = `${/^re:/i.test(msg.subject || '') ? '' : 'Re: '}${String(msg.subject || `Inspection ${i.ref}`).replace(REF_RE, '').replace(/\[\s*\]/g, '').trim()} [${i.ref}]`;
  const pos = posOf(i).join(', '); const d = a.date || i.inspection_date;
  const ask = (a.asks || []).filter((x) => !/approve|confirm|ok\b|accept|t&c|terms|quot/i.test(x));
  const NOUN = { psi: 'pre-shipment inspection (PSI)', dupro: 'during-production inspection (DUPRO)', loading: 'loading check', audit: 'factory audit' };
  const body = {
    approve: [`Thank you. We confirm the ${NOUN[i.type] || 'inspection'} for PO ${pos}${d ? ` on ${longDay(d)}` : ''}${a.fee != null ? `, and the quotation of ${money(a.fee, a.currency)}${a.fee_breakdown ? ` (${a.fee_breakdown})` : ''}` : ''}.`,
      ...(/t&c|terms/i.test((a.asks || []).join(' ') + ' ' + (msg.text || '')) ? ['We accept your general terms and conditions for this service.'] : []),
      ...(ask.length ? [`Attached: ${ask.join(', ')}.`] : []), `AQL: ${i.aql || 'General level II · 2.5 / 4.0'}.`].join('\n\n'),
    date: `Thank you. ${d ? `${PL.short(d)} does not work for us. ` : ''}Could you please arrange the inspection for PO ${pos} on ${'{date}'} instead? Please confirm.`,
    decline: `Thank you for the quotation. We will not go ahead with this booking for PO ${pos}${a.fee != null ? ` at ${money(a.fee, a.currency)}` : ''}. ${'{reason}'}`.trim(),
    reply: ask.length ? `Please find attached: ${ask.join(', ')}.` : '',
  }[action] || '';
  return { to, cc, subject: subj, body: `Dear ${name || 'Sir or Madam'},\n\n${body}\n\nThank you,\nLulyboo Quality`, name };
}
/**
 * Send your answer and apply it: approve → date, fee and their ID on the inspection (status Scheduled);
 * other date → asked; decline / reply → the message is answered. `attach`: plan_files ids; `uploads`: new files.
 */
async function reply(db, config, i, msgId, { action, to = [], cc = [], subject, body, date = null, fee = null, attach = [], uploads = [], by = null }) {
  const msg = (i.messages || []).find((m) => m.id === msgId); if (!msg && action !== 'reply') throw new Error('Message not found');
  const bad = [...to, ...cc].find((e) => !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(e)); if (bad) throw new Error(`Check this email address: ${bad}`);
  if (!to.length) throw new Error('Add who it goes to');
  const files = [];
  for (const f of uploads.filter((x) => x.buffer?.length)) { const rec = await storeFile(db, i, f, 'Inspection document', by); if (rec) files.push(rec); }
  const all = await db.list('plan_files', { filters: { supplier_id: i.supplier_id } }).catch(() => []);
  for (const id of attach) { const f = all.find((x) => x.id === id); if (f && !files.some((x) => x.id === f.id)) files.push(f); }
  const attachments = []; for (const f of files) { try { attachments.push({ filename: f.name, content: await db.docs.download(f.path) }); } catch { /* skip unreadable */ } }
  const text = String(body || '').replace('{date}', date ? longDay(date) : '…').replace('{reason}', '').trim();
  const html = layout({ english: true, preheader: text.slice(0, 90), body: `<tr><td style="padding:24px 0 30px;">${esc(text).split(/\n{2,}/).map((x) => `<p style="margin:0 0 12px;font-size:15px;line-height:24px;">${x.replace(/\n/g, '<br>')}</p>`).join('')}</td></tr>` });
  await sendEmail(config, { to, cc, subject, text, html, replyTo: [inspectAddress()], attachments });
  const at = now();
  const patch = { updated_at: at };
  const a = msg?.ai || {};
  if (action === 'approve') {
    const d = PL.isoDay(date) || a.date;
    if (d && d !== i.inspection_date) Object.assign(patch, { inspection_date: d, confirm_sent_at: null, inspector_confirm: null, supplier_confirm: null, inspector_note: null, supplier_note: null, proposed_date: null, reminded_at: null });
    const f = num(fee) ?? a.fee; if (f != null) patch.fee_quoted = f;
    if (a.their_ref) patch.their_ref = a.their_ref;
    if (['todo', 'requested'].includes(i.status) || (d && d !== i.inspection_date && i.status === 'confirmed')) patch.status = 'scheduled';
  }
  if (action === 'date' && PL.isoDay(date)) patch.proposed_date = PL.isoDay(date);
  const label = { approve: `Approved${patch.inspection_date || a.date ? ` ${PL.short(patch.inspection_date || a.date)}` : ''}${patch.fee_quoted != null ? ` · ${usd(patch.fee_quoted)}` : ''}`, date: `Asked for ${PL.short(PL.isoDay(date))}`, decline: 'Declined', reply: 'Replied' }[action] || 'Replied';
  patch.messages = (i.messages || []).map((m) => (m.id === msgId ? { ...m, status: action === 'approve' ? 'approved' : action === 'decline' ? 'declined' : 'answered', answered_at: at, answer: label } : m))
    .concat([{ id: Math.random().toString(36).slice(2, 10), dir: 'out', at, to: to.join(', '), cc: cc.join(', '), subject, text: text.slice(0, 6000), files: files.map((f) => ({ id: f.id, name: f.name })), action, reply_to: msgId || null, by }]).slice(-40);
  patch.log = withLog(i, `${label} — email to ${to.join(', ')}${files.length ? ` with ${files.length} file${files.length > 1 ? 's' : ''}` : ''}`, by);
  await db.update('inspections', { id: i.id }, patch);
  return { ...i, ...patch, label };
}

module.exports = { autoAsk, setAutoAsk, askNow, joinNear, lastAsk, context, ASK, readyMap, readyOf, companyFor, askDraft, askSupplier, sendToCompany, review, schedule, runSupplierFirst, ACTIONS, replyDraft, reply, REQ_KIND, reqSet, ALWAYS_CC, TYPES, SHORT, AQLS, STATUS, OPEN, LEAD, REF_RE, inspectAddress, newRef, timing, loadAll, openPos, needs, forPo, filesOf, reqVersions, storeFile, requestDraft, sendRequest, sendConfirmations, afterConfirm, readEmail, handleInspectionEmail, decide, poGate, runInspections, withLog, posOf, covers, usd, num, isMissing, longDay, attachmentsFor };
