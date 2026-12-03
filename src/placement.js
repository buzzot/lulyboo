'use strict';
// PO placement — from "PO sent" to "order confirmed", before anything reaches Purchase orders.
//   1. You send the PO from po@lulyboo.com with orders@<inbound> in Bcc (or an Exchange rule copies po@'s mail there).
//      The portal reads the PO (lines, prices, quantities, ready dates) → a placement "Waiting for supplier".
//   2. The supplier's reply (same PO number in the subject or text, or their address) is read by AI against our
//      lines: confirmed as sent → "Ready to approve"; any change in qty / price / ready date → "Changes" (highlighted).
//      Signed PO and PI attachments are recognised and kept.
//   3. You approve → the lines go to Purchase orders (with the signed PO / PI filed). Changes: accept them (all or some)
//      and send the updated PO back — a new version — or reply / reject.
//   Every email in both directions is kept as the placement's history (hidden until you open it).
//   Notifications: bell in the menu + Telegram. Daily 9:00 (LA): no reply after 2 days, or signed PO / PI missing.

const AI = require('./ai');
const PL = require('./planning');
const { sendEmail, layout, esc } = require('./email');

const now = () => new Date().toISOString();
const low = (s) => String(s || '').trim().toLowerCase();
const PO_FROM = () => low(process.env.PO_EMAIL || 'po@lulyboo.com');
const OURS = (addr) => { const a = low(addr).match(/[^\s<>"]+@[^\s<>"]+/)?.[0] || ''; return a === PO_FROM() || /@lulyboo\.(com|space)$/.test(a); };
const ORDER_FILE = /\.(xlsx|xls|csv|pdf|png|jpe?g|webp)$/i;
const isLogo = (f) => /^image\//i.test(f.type || '') && ((f.buffer?.length || 0) < 30 * 1024 || /logo|signature|image0\d\d|outlook|icon/i.test(f.name || ''));
const isMissing = (e) => /po_placements|notifications|PGRST205|relation .* does not exist/i.test(String(e?.message || e));
const FIELDS = [['qty', 'Qty'], ['unit_price', 'Price'], ['ready_date', 'Ready date']];
const OPEN = ['awaiting', 'confirmed', 'changes', 'replied'];
const total = (lines) => lines.reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.unit_price) || 0), 0);
const key = (l) => low(l.sku || l.product).replace(/[^a-z0-9]/g, '');

// ── notifications: bell + Telegram ──────────────────────────────────────────
async function notify(db, { kind, title, body = '', link = '', ref = null, action = true, telegram = true, icon = '🧾' }) {
  try { await db.insert('notifications', { kind, title: String(title).slice(0, 200), body: String(body).slice(0, 600), link, ref, action, created_at: now() }); } catch (e) { if (!isMissing(e)) console.error('Notification:', e.message); }
  if (!telegram) return;
  try {
    const T = require('./telegram'); const st = (await db.list('settings', { limit: 1 }).catch(() => []))[0];
    if (T.enabled() && st?.telegram_chat_id) await T.sendMessage(st.telegram_chat_id, `${icon} <b>${T.escapeHtml(title)}</b>${body ? `\n${T.escapeHtml(body)}` : ''}${link ? `\n${process.env.PUBLIC_URL || ''}${link}` : ''}`);
  } catch (e) { console.error('Placement Telegram failed:', e.message); }
}
/** Mark the notifications about one placement done (it no longer needs you). */
async function clearFor(db, ref) {
  try { for (const n of await db.list('notifications', { filters: { ref } })) if (!n.done_at) await db.update('notifications', { id: n.id }, { done_at: now(), read_at: n.read_at || now() }); } catch { /* table missing */ }
}

// ── reading ─────────────────────────────────────────────────────────────────
const TOOL = {
  name: 'read_po_reply',
  description: "Compare a supplier's reply to our purchase order.",
  input_schema: { type: 'object', properties: {
    agrees: { type: 'boolean', description: 'true when they confirm the PO as sent (signed, "confirmed", "OK") with no change' },
    changes: { type: 'array', items: { type: 'object', properties: {
      line: { type: 'string', description: 'our SKU or product name as in OUR LINES' }, field: { type: 'string', enum: ['qty', 'unit_price', 'ready_date'] },
      to: { type: 'string', description: 'their value: number, or YYYY-MM-DD for ready_date' }, note: { type: 'string' } } }, description: 'only real differences from OUR LINES' },
    general_ready_date: { type: 'string', description: 'YYYY-MM-DD when they give one new date for the whole order' },
    docs: { type: 'array', items: { type: 'object', properties: { file_name: { type: 'string' }, type: { type: 'string', enum: ['signed_po', 'pi', 'other'] } } } },
    questions: { type: 'array', items: { type: 'string' }, description: 'what they ask us, short' },
    summary: { type: 'string', description: 'one sentence in English' },
  }, required: ['summary'] },
};
const AI_DOC = /\.(pdf|png|jpe?g|webp)$/i;
async function readReply({ lines, text, files }) {
  if (!AI.enabled()) return { summary: 'Reply received (AI is off — check it yourself).' };
  const content = [];
  for (const f of files.filter((x) => AI_DOC.test(x.name || '')).slice(0, 4)) {
    const ext = (String(f.name).toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1];
    content.push(ext === 'pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.buffer.toString('base64') } } : { type: 'image', source: { type: 'base64', media_type: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg', data: f.buffer.toString('base64') } });
  }
  const ours = lines.map((l) => `- ${l.sku || ''} ${l.product || ''} | qty ${l.qty ?? '?'} | price ${l.unit_price ?? '?'} ${l.currency || 'USD'} | ready ${l.ready_date || '?'}`).join('\n');
  content.push({ type: 'text', text: `Today is ${PL.today()}. OUR LINES (as we sent the PO):\n${ours}\n\nAttachments: ${files.map((f) => f.name).join(', ') || 'none'}\n\nTHEIR REPLY:\n${String(text || '').slice(0, 12000)}` });
  return (await AI.callTool({ tool: TOOL, content, maxTokens: 1200 })).result || {};
}
const poNumbers = (s) => [...new Set((String(s || '').match(/\b(?:PO|P\.O\.)?\s*#?\s*(\d{4,8})\b/gi) || []).map((x) => x.replace(/\D/g, '')))];

async function storeOn(db, p, files, dir) {
  const out = [];
  for (const f of files) {
    const path = `placements/${p.id}/${Date.now().toString(36)}-${String(f.name || 'file').replace(/[^\w.\-()]+/g, '_').slice(-120)}`;
    try { await db.docs.upload(path, f.buffer, f.type || 'application/octet-stream'); out.push({ name: String(f.name).slice(0, 200), path, type: f.type || '', size: f.buffer.length, dir }); } catch { /* skip */ }
  }
  return out;
}
const msg = (o) => ({ id: Math.random().toString(36).slice(2, 10), at: now(), ...o });

/** orders@ email → a placement event. Returns { handled } — false lets the old "Import orders" path take it. */
async function handleEmail({ db, config, from = '', to = '', subject = '', text = '', files = [] }) {
  const docs = files.filter((f) => f.buffer?.length && ORDER_FILE.test(f.name || '') && !isLogo(f));
  let open = [];
  try { open = (await db.list('po_placements', { order: 'created_at.desc' })).filter((p) => p.status !== 'cancelled'); } catch (e) { if (isMissing(e)) return { handled: false }; throw e; }
  const nums = poNumbers(`${subject}\n${text}\n${docs.map((f) => f.name).join(' ')}`);
  const fromAddr = low(from).match(/[^\s<>"]+@[^\s<>"]+/)?.[0] || '';

  // ours going out: from po@…, or from any of our addresses TO a supplier (orders@ in Bcc). A forward to orders@
  // only ("Fwd: PO …") is not a PO being placed — it stays the Import orders path.
  const toOutside = (String(to).match(/[^\s<>",;]+@[^\s<>",;]+/g) || []).map(low).some((a) => !/@lulyboo\.(com|space)$|@in\./.test(a));
  if (OURS(from) && (low(from).includes(PO_FROM()) || toOutside)) {
    // our PO going out (new, or an updated version)
    let lines = []; let aiName = null;
    for (const f of docs) { try { const r = await PL.readOrders({ name: f.name, buffer: f.buffer }); lines = lines.concat(r.orders); aiName = aiName || r.supplierName; } catch { /* unreadable */ } }
    if (!lines.length) {   // a reply from us inside a thread (no PO file): just history
      const p = open.find((x) => nums.some((n) => PL.normPo(n) === PL.normPo(x.po)) && x.status !== 'approved');
      if (!p) return { handled: false };
      await db.update('po_placements', { id: p.id }, { thread: [...(p.thread || []), msg({ dir: 'out', from: fromAddr, to: String(to).slice(0, 300), subject, text: String(text).slice(0, 8000), files: await storeOn(db, p, docs, 'out') })].slice(-60), updated_at: now() });
      return { handled: true, id: p.id };
    }
    const OI = require('./order-inbox');
    const sups = await db.list('suppliers', { select: 'id,name,email' }).catch(() => []);
    const sup = OI.matchSupplier(sups, { aiName, text: `${to}\n${text}`, from: to }).supplier;
    const out = [];
    for (const po of [...new Set(lines.map((l) => PL.normPo(l.po)))]) {
      const ls = lines.filter((l) => PL.normPo(l.po) === po).map((l) => ({ po: l.po, sku: l.sku || null, product: l.product || null, qty: l.qty ?? null, unit_price: l.unit_price ?? null, currency: l.currency || 'USD', ready_date: l.ready_date || null, cbm: l.cbm ?? null, cartons: l.cartons ?? null }));
      let p = open.find((x) => PL.normPo(x.po) === po && x.status !== 'approved' && (!sup || x.supplier_id === sup.id));
      if (p) {   // updated PO → next version, waiting again
        const files2 = await storeOn(db, p, docs, 'out');
        const versions = [...(p.versions || []), { v: (p.version || 1), lines: p.lines, at: p.updated_at }];
        await db.update('po_placements', { id: p.id }, { lines: ls, version: (p.version || 1) + 1, versions, status: 'awaiting', proposed: null, sent_at: now(), reminders: 0,
          thread: [...(p.thread || []), msg({ dir: 'out', from: fromAddr, to: String(to).slice(0, 300), subject, text: String(text).slice(0, 8000), files: files2, summary: `Updated PO sent (version ${(p.version || 1) + 1})` })].slice(-60), updated_at: now() });
        await clearFor(db, p.id);
      } else {
        p = await db.insert('po_placements', { po: lines.find((l) => PL.normPo(l.po) === po).po, supplier_id: sup?.id || null, supplier_name: sup?.name || aiName || null, status: 'awaiting', version: 1, versions: [], lines: ls, docs: {}, thread: [], sent_at: now(), reminders: 0, created_at: now(), updated_at: now() });
        const files2 = await storeOn(db, p, docs, 'out');
        await db.update('po_placements', { id: p.id }, { thread: [msg({ dir: 'out', from: fromAddr, to: String(to).slice(0, 300), subject, text: String(text).slice(0, 8000), files: files2, summary: `PO sent — ${ls.length} line${ls.length === 1 ? '' : 's'}` })], docs: { po: files2[0] || null } });
      }
      out.push(p.id);
      await notify(db, { kind: 'po_sent', title: `PO ${po} sent — ${sup?.name || aiName || 'supplier?'}`, body: `${ls.length} line${ls.length === 1 ? '' : 's'} · waiting for confirmation`, link: `/admin/orders/placement/${p.id}`, ref: p.id, action: !sup, telegram: false });
    }
    return { handled: true, ids: out };
  }

  if (OURS(from)) return { handled: false };   // forwarded by us to orders@ → Import orders
  // the supplier's answer: by PO number, else the only open placement for that sender's company
  const dom = fromAddr.split('@')[1] || '';
  let p = open.filter((x) => OPEN.includes(x.status)).find((x) => nums.some((n) => PL.normPo(n) === PL.normPo(x.po)));
  if (!p && dom && !/gmail|qq\.com|163\.com|126\.com|outlook|hotmail|yahoo|foxmail|sina/.test(dom)) {
    const sups = await db.list('suppliers', { select: 'id,email' }).catch(() => []);
    const sid = sups.find((s) => low(s.email).endsWith(`@${dom}`))?.id;
    const xs = open.filter((x) => OPEN.includes(x.status) && x.supplier_id === sid);
    if (xs.length === 1) p = xs[0];
  }
  if (!p) return { handled: false };
  let r = {};
  try { r = await readReply({ lines: p.lines, text: `Subject: ${subject}\n\n${text}`, files: docs }); } catch (e) { r = { summary: `Could not read it automatically (${String(e.message).slice(0, 80)}).` }; }
  const stored = await storeOn(db, p, docs, 'in');
  const typed = (f) => (r.docs || []).find((d) => d.file_name && low(f.name).includes(low(d.file_name).replace(/\.[a-z0-9]+$/, '')))?.type
    || (/\b(pi|proforma|pro-forma|形式发票)\b/i.test(f.name) ? 'pi' : /sign|confirm|盖章|回签/i.test(f.name) || /\bpo\b/i.test(f.name) ? 'signed_po' : 'other');
  const docsP = { ...(p.docs || {}) };
  for (const f of stored) { const t = typed(f); f.kind = t; if (t === 'signed_po') docsP.signed_po = f; if (t === 'pi') docsP.pi = f; }
  // changes, per our line
  const proposed = p.lines.map((l) => ({ ...l, changes: [] }));
  for (const c of r.changes || []) {
    const i = proposed.findIndex((l) => key(l) && (key(l) === low(c.line).replace(/[^a-z0-9]/g, '') || low(c.line).replace(/[^a-z0-9]/g, '').includes(key(l)) || key(l).includes(low(c.line).replace(/[^a-z0-9]/g, ''))));
    const targets = i >= 0 ? [proposed[i]] : proposed.length === 1 ? proposed : [];
    for (const l of targets) {
      const to = c.field === 'ready_date' ? PL.isoDay(c.to) : Number(String(c.to).replace(/[^0-9.\-]/g, ''));
      if (to == null || (typeof to === 'number' && !Number.isFinite(to)) || String(to) === String(l[c.field] ?? '')) continue;
      l.changes.push({ field: c.field, from: l[c.field] ?? null, to, note: c.note || null });
    }
  }
  const gd = PL.isoDay(r.general_ready_date);
  if (gd) for (const l of proposed) if (l.ready_date !== gd && !l.changes.some((c) => c.field === 'ready_date')) l.changes.push({ field: 'ready_date', from: l.ready_date, to: gd });
  const n = proposed.reduce((a, l) => a + l.changes.length, 0);
  const status = n ? 'changes' : r.agrees ? 'confirmed' : 'replied';
  await db.update('po_placements', { id: p.id }, { status, proposed: n ? proposed : null, docs: docsP, last_reply_at: now(), summary: String(r.summary || '').slice(0, 400), questions: (r.questions || []).slice(0, 6),
    thread: [...(p.thread || []), msg({ dir: 'in', from: fromAddr, subject, text: String(text).slice(0, 8000), files: stored, summary: r.summary || null })].slice(-60), updated_at: now() });
  await clearFor(db, p.id);
  const sname = p.supplier_name || 'Supplier';
  await notify(db, { kind: `po_${status}`, ref: p.id, link: `/admin/orders/placement/${p.id}`,
    title: status === 'changes' ? `PO ${p.po}: ${sname} proposes ${n} change${n === 1 ? '' : 's'}` : status === 'confirmed' ? `PO ${p.po} confirmed by ${sname} — approve it` : `PO ${p.po}: ${sname} replied`,
    body: [r.summary, docsP.signed_po ? 'signed PO ✓' : '', docsP.pi ? 'PI ✓' : ''].filter(Boolean).join(' · ') });
  return { handled: true, id: p.id, status };
}

// ── your decisions ──────────────────────────────────────────────────────────
/** Approve → lines into Purchase orders, PO / signed PO / PI filed with them. */
async function approve(db, p, { by = null } = {}) {
  if (!p.supplier_id) throw new Error('Choose the supplier first');
  if (p.status === 'changes') throw new Error('Accept or reject the changes first');
  const batch = `plc-${Date.now().toString(36)}`;
  const lines = p.lines.map(({ changes, ...l }) => ({ ...l }));
  const r = await PL.save(db, p.supplier_id, lines, { batch, sourceName: `PO ${p.po} (placement)` });
  const files = [];
  for (const [k, kind] of [['signed_po', 'PO'], ['pi', 'PI'], ['po', 'PO']]) { const f = p.docs?.[k]; if (f && !files.some((x) => x.path === f.path)) { try { files.push({ name: f.name, type: f.type, buffer: await db.docs.download(f.path), kind }); } catch { /* gone */ } } }
  for (const f of files) await PL.storeFiles(db, p.supplier_id, [{ ...f, pos: [p.po] }], { batch, by, kind: f.kind }).catch(() => null);
  await db.update('po_placements', { id: p.id }, { status: 'approved', approved_at: now(), approved_by: by, thread: [...(p.thread || []), msg({ dir: 'note', summary: `Approved by ${by || 'you'} — ${r.added} line${r.added === 1 ? '' : 's'} added to Purchase orders` })], updated_at: now() });
  await clearFor(db, p.id);
  return r;
}
/** Accept the supplier's changes (all, or the ones ticked) → our lines become the new version. */
async function acceptChanges(db, p, picks = null, { by = null } = {}) {
  const prop = p.proposed || []; let n = 0;
  const lines = p.lines.map((l, i) => { const x = { ...l }; for (const [j, c] of (prop[i]?.changes || []).entries()) if (!picks || picks.includes(`${i}:${j}`)) { x[c.field] = c.to; n++; } return x; });
  const versions = [...(p.versions || []), { v: p.version || 1, lines: p.lines, at: p.updated_at }];
  await db.update('po_placements', { id: p.id }, { lines, version: (p.version || 1) + 1, versions, proposed: null, status: 'revised', thread: [...(p.thread || []), msg({ dir: 'note', summary: `${n} change${n === 1 ? '' : 's'} accepted by ${by || 'you'} — version ${(p.version || 1) + 1}` })], updated_at: now() });
  return { n, lines };
}
/** Email to the supplier (updated PO attached / reply / rejection), kept in the history. */
async function sendToSupplier(db, config, p, { to = [], cc = [], subject, body, attachPdf = false, status = null, by = null }) {
  if (!to.length) throw new Error('Add who it goes to');
  const text = String(body || '').trim();
  const attachments = [];
  if (attachPdf) attachments.push({ filename: `PO ${p.po} v${p.version || 1}.pdf`, content: await poPdf(db, p) });
  await sendEmail(config, { to, cc, subject, text, replyTo: [PO_FROM()], attachments, html: layout({ english: true, preheader: text.slice(0, 90), body: `<tr><td style="padding:24px 0 30px;">${esc(text).split(/\n{2,}/).map((x) => `<p style="margin:0 0 12px;font-size:15px;line-height:24px;">${x.replace(/\n/g, '<br>')}</p>`).join('')}</td></tr>` }) });
  const files = attachments.length ? await storeOn(db, p, attachments.map((a) => ({ name: a.filename, buffer: a.content, type: 'application/pdf' })), 'out') : [];
  await db.update('po_placements', { id: p.id }, { ...(status ? { status } : {}), ...(attachPdf ? { sent_at: now(), reminders: 0 } : {}), thread: [...(p.thread || []), msg({ dir: 'out', from: PO_FROM(), to: to.join(', '), subject, text: text.slice(0, 8000), files, by, summary: attachPdf ? `Updated PO v${p.version || 1} sent` : null })].slice(-60), updated_at: now() });
  if (status === 'awaiting') await clearFor(db, p.id);
}
/** A plain PO document for an updated version (the original PO file stays the reference). */
async function poPdf(db, p) {
  const PDF = require('./pdf'); const d = PDF.doc();
  const sup = p.supplier_id ? await db.get('suppliers', p.supplier_id).catch(() => null) : null;
  d.text(40, 50, `PURCHASE ORDER ${p.po}`, { size: 18, bold: true });
  d.text(40, 76, `Version ${p.version || 1} - ${PL.today()}`, { size: 10, color: '#666666' });
  d.text(40, 96, `Lulyboo LLC  ->  ${sup?.name || p.supplier_name || ''}`, { size: 11 });
  let y = 130; const cols = [[40, 'Item', 250], [300, 'Qty', 50], [360, 'Unit price', 70], [440, 'Amount', 60], [510, 'Ready', 60]];
  d.rect(36, y - 4, 540, 18, { fill: '#f3efec' });
  for (const [x, h] of cols) d.text(x, y, h, { size: 9, bold: true }); y += 20;
  for (const l of p.lines) {
    d.text(40, y, PDF.fit(`${l.sku ? `${l.sku} ` : ''}${l.product || ''}`, 250, 9), { size: 9 }); d.text(300, y, String(l.qty ?? ''), { size: 9 });
    d.text(360, y, l.unit_price != null ? `$${Number(l.unit_price).toFixed(3)}` : '', { size: 9 }); d.text(440, y, l.qty != null && l.unit_price != null ? `$${(l.qty * l.unit_price).toFixed(2)}` : '', { size: 9 }); d.text(510, y, l.ready_date ? PL.short(l.ready_date) : '', { size: 9 });
    d.line(36, y + 14, 576, y + 14); y += 18;
    if (y > 720) { d.page(); y = 50; }
  }
  d.text(440, y + 8, `Total  $${total(p.lines).toFixed(2)}`, { size: 10, bold: true });
  return d.end();
}
function replyDraft(p, kind, supEmail = '') {
  const last = [...(p.thread || [])].reverse().find((m) => m.dir === 'in') || {};
  const subj = `${/^re:/i.test(last.subject || '') ? '' : 'RE: '}${last.subject || `PO ${p.po}`}`;
  const chg = (p.lines || []).length ? '' : '';
  const body = {
    updated: `Dear ${p.supplier_name || 'supplier'},\n\nThank you. Please find attached the updated PO ${p.po} (version ${p.version || 1}) with the changes agreed.\n\nPlease sign and return it together with the PI.\n\nBest regards,\nMarsel${chg}`,
    reject: `Dear ${p.supplier_name || 'supplier'},\n\nThank you for your reply. We cannot accept the changes to PO ${p.po}. Please keep the order as sent: \n\nBest regards,\nMarsel`,
    reply: `Dear ${p.supplier_name || 'supplier'},\n\n\n\nBest regards,\nMarsel`,
    docs: `Dear ${p.supplier_name || 'supplier'},\n\nThank you for confirming PO ${p.po}. Please send us the ${[!p.docs?.signed_po ? 'signed PO' : '', !p.docs?.pi ? 'PI' : ''].filter(Boolean).join(' and ')}.\n\nBest regards,\nMarsel`,
  }[kind];
  return { to: [last.from || supEmail].filter((e) => /@/.test(e || '')), cc: [PO_FROM()], subject: subj, body };
}

// ── daily reminders (9:00 Los Angeles) ──────────────────────────────────────
async function runPlacement({ db, config, at = new Date() }) {
  const WH = require('./warehouse'); const la = WH.laNow(at);
  if (la.hour < 9) return { waiting: true };
  let ps = []; try { ps = await db.list('po_placements'); } catch (e) { if (isMissing(e)) return {}; throw e; }
  let n = 0;
  for (const p of ps) {
    const key2 = `rem:${la.day}`; if ((p.reminded || []).includes(key2)) continue;
    const days = p.sent_at ? Math.floor((Date.parse(`${la.day}T12:00:00Z`) - Date.parse(`${String(p.sent_at).slice(0, 10)}T12:00:00Z`)) / 864e5) : 0;
    let title = null;
    if (p.status === 'awaiting' && days >= 2 && days % 2 === 0) title = `PO ${p.po}: no reply from ${p.supplier_name || 'the supplier'} for ${days} days`;
    if (p.status === 'approved' && (!p.docs?.signed_po || !p.docs?.pi) && p.approved_at && PL.addDays(String(p.approved_at).slice(0, 10), 2) <= la.day && (p.reminded || []).filter((x) => x.startsWith('rem:')).length < 3) title = `PO ${p.po}: ${[!p.docs?.signed_po ? 'signed PO' : '', !p.docs?.pi ? 'PI' : ''].filter(Boolean).join(' + ')} still missing`;
    if (['changes', 'confirmed', 'replied'].includes(p.status) && p.last_reply_at && PL.addDays(String(p.last_reply_at).slice(0, 10), 1) <= la.day) title = `PO ${p.po} is waiting for your decision`;
    if (!title) continue;
    await notify(db, { kind: 'po_reminder', title, body: p.summary || '', link: `/admin/orders/placement/${p.id}`, ref: p.id });
    await db.update('po_placements', { id: p.id }, { reminded: [...(p.reminded || []), key2].slice(-20) }); n++;
  }
  return { reminded: n };
}

module.exports = { FIELDS, OPEN, total, notify, clearFor, handleEmail, readReply, approve, acceptChanges, sendToSupplier, replyDraft, poPdf, runPlacement, isMissing, PO_FROM, poNumbers };
