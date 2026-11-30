'use strict';
// Warehouse receiving: the warehouse team unloads a container on a phone or tablet.
//   1. Arrival   photos of the container (number / seal) and of the driver's papers (filed as Proof of delivery)
//   2. Unload    per packing-list line: pallets, each with its carton count (and an optional photo); loose cartons too
//   3. Check     counted vs packing list → Submit (with a note + photos on every line that's different)
//   4. Review    the admin reviews and marks the shipment delivered (received quantities go to the PO lines)
// The warehouse role never changes order records: it only writes its own receipt (wh_receipts).
const PL = require('./planning');

const now = () => new Date().toISOString();
const isMissing = (e) => /wh_receipts|does not exist|relation|schema cache/i.test(e?.message || '');
const n0 = (v) => Math.max(0, Math.round(Number(v) || 0));
const safe = (s) => String(s || 'photo').replace(/[^\w.\-]+/g, '_').slice(-80);

/** Cartons counted on a line (pallets + loose). */
const counted = (l) => (l.pallets || []).reduce((a, p) => a + n0(p.ctns), 0);
/** Totals and differences for a receipt. */
function summary(rc) {
  const lines = (rc?.lines || []).map((l) => ({ ...l, got: counted(l), diff: counted(l) - n0(l.expected) }));
  const expected = lines.reduce((a, l) => a + n0(l.expected), 0); const got = lines.reduce((a, l) => a + l.got, 0);
  return { lines, expected, got, pallets: lines.reduce((a, l) => a + (l.pallets || []).filter((p) => !p.loose).length, 0),
    started: lines.filter((l) => l.got > 0).length, diffs: lines.filter((l) => l.diff !== 0), short: lines.filter((l) => l.diff < 0), over: lines.filter((l) => l.diff > 0) };
}

async function forContainer(db, cid) {
  try { return (await db.list('wh_receipts', { filters: { container_id: cid }, order: 'created_at.desc' }))[0] || null; } catch (e) { if (isMissing(e)) return null; throw e; }
}
async function all(db) { try { return await db.list('wh_receipts', { order: 'created_at.desc' }); } catch (e) { if (isMissing(e)) return []; throw e; } }

async function store(db, cid, files, tag) {
  const out = [];
  for (const f of files || []) {
    if (!f?.buffer?.length) continue;
    const path = `receiving/${cid}/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}-${tag}-${safe(f.name)}`;
    await db.docs.upload(path, f.buffer, f.type || 'image/jpeg');
    out.push({ name: String(f.name || 'photo.jpg').slice(0, 160), path, type: f.type || 'image/jpeg', at: now() });
  }
  return out;
}

/** The packing list for a container: one line per PO line, cartons expected. */
function linesFrom(r) {
  return (r.lines || []).map((l) => ({ id: l.id, po: l.po || '', sku: l.sku || '', name: PL.cleanName ? PL.cleanName(l.product || '') || l.product || '' : l.product || '', supplier: l.supplier_name || '',
    expected: n0(l.cartons ?? l.qty), pcs: n0(l.qty), pallets: [], note: '', photos: [] }));
}

/** Step 1: arrival photos → a receipt in "unloading". Driver papers are also filed on the container as Proof of delivery. */
async function start(db, { r, container = [], papers = [], seal = '', by = '' }) {
  const c = r.c; if (!c) throw new Error('No container');
  if (!container.length) throw new Error('Take at least one photo of the container (number / seal)');
  if (!papers.length) throw new Error("Take a photo of the driver's papers (delivery order / POD)");
  const have = await forContainer(db, c.id); if (have && have.status !== 'reopened_new') return have;
  const cp = await store(db, c.id, container, 'container'); const pp = await store(db, c.id, papers, 'papers');
  const rc = await db.insert('wh_receipts', { container_id: c.id, status: 'unloading', title: r.title || c.container_no || '', seal_no: String(seal || '').trim().slice(0, 40) || null,
    arrival: { container: cp, papers: pp, at: now(), by }, lines: linesFrom(r), started_at: now(), started_by: by, log: [{ at: now(), by, text: 'Arrived — photos taken, unloading started' }], created_at: now(), updated_at: now() });
  // the driver's papers count as the proof of delivery
  const fresh = await db.get('plan_containers', c.id).catch(() => c);
  await db.update('plan_containers', { id: c.id }, { delivery_files: [...(fresh.delivery_files || []), ...pp.map((f) => ({ ...f, kind: 'Proof of delivery', by, note: 'Photo at unloading' }))], updated_at: now() }).catch(() => null);
  return rc;
}

const lineOf = (rc, id) => { const l = (rc.lines || []).find((x) => String(x.id) === String(id)); if (!l) throw new Error('Item not found'); return l; };
async function addPallet(db, rc, lineId, { ctns, loose = false, photo = [], by = '' }) {
  if (rc.status !== 'unloading') throw new Error('This receiving is already submitted');
  const q = n0(ctns); if (!q) throw new Error('Enter the cartons');
  const ph = await store(db, rc.container_id, photo, 'pallet');
  const lines = rc.lines.map((l) => {
    if (String(l.id) !== String(lineId)) return l;
    const ps = l.pallets || []; const n = loose ? null : ps.filter((p) => !p.loose).length + 1;
    return { ...l, pallets: [...ps, { n, ctns: q, loose: !!loose, photo: ph[0] || null, at: now(), by }] };
  });
  lineOf(rc, lineId);
  await db.update('wh_receipts', { id: rc.id }, { lines, updated_at: now() });
  return { ...rc, lines };
}
async function removePallet(db, rc, lineId, idx) {
  if (rc.status !== 'unloading') throw new Error('This receiving is already submitted');
  const lines = rc.lines.map((l) => {
    if (String(l.id) !== String(lineId)) return l;
    let k = 0; return { ...l, pallets: (l.pallets || []).filter((_, i) => i !== Number(idx)).map((p) => (p.loose ? p : { ...p, n: ++k })) };
  });
  await db.update('wh_receipts', { id: rc.id }, { lines, updated_at: now() });
}

/** Step 3: submit. Lines that are different need a note; photos optional. Files a receiving report as the Warehouse receipt. */
async function submit(db, { rc, notes = {}, photos = {}, note = '', by = '' }) {
  if (rc.status !== 'unloading') throw new Error('Already submitted');
  const s = summary(rc);
  const miss = s.diffs.find((l) => !String(notes[l.id] || '').trim());
  if (miss) throw new Error(`Add a note for ${miss.sku || miss.name} — counted ${miss.got}, packing list ${miss.expected}`);
  const lines = [];
  for (const l of rc.lines) {
    const ph = await store(db, rc.container_id, photos[l.id] || [], 'diff');
    lines.push({ ...l, note: String(notes[l.id] || '').trim().slice(0, 1000), photos: [...(l.photos || []), ...ph] });
  }
  const done = { ...rc, lines };
  const sm = summary(done);
  const report = { at: now(), by, note: String(note || '').trim().slice(0, 2000), expected: sm.expected, got: sm.got, pallets: sm.pallets,
    diffs: sm.diffs.map((l) => ({ id: l.id, po: l.po, sku: l.sku, name: l.name, expected: l.expected, got: l.got, diff: l.diff, note: l.note, photos: l.photos })) };
  await db.update('wh_receipts', { id: rc.id }, { lines, status: 'submitted', report, submitted_at: now(), submitted_by: by, log: [...(rc.log || []), { at: now(), by, text: `Submitted — ${sm.got} of ${sm.expected} cartons${sm.diffs.length ? `, ${sm.diffs.length} item${sm.diffs.length > 1 ? 's' : ''} different` : ', all match'}` }], updated_at: now() });
  // the receiving report is our warehouse receipt
  try {
    const pdf = await reportPdf(db, { ...done, report });
    const path = `receiving/${rc.container_id}/${Date.now().toString(36)}-receiving-report.pdf`; await db.docs.upload(path, pdf, 'application/pdf');
    const c = await db.get('plan_containers', rc.container_id);
    await db.update('plan_containers', { id: c.id }, { delivery_files: [...(c.delivery_files || []), { name: `Receiving report ${rc.title || ''} ${PL.today()}.pdf`.replace(/\s+/g, ' '), path, type: 'application/pdf', kind: 'Warehouse receipt', by, at: now(), note: 'Made from the warehouse count' }], updated_at: now() });
  } catch (e) { console.error('Receiving report PDF failed:', e.message); }
  const P = require('./placement');
  await P.notify(db, { kind: 'receiving', ref: rc.id, link: `/admin/warehouse/receipts/${rc.id}`,
    title: `${rc.title || 'Container'} received — ${sm.diffs.length ? `${sm.diffs.length} item${sm.diffs.length > 1 ? 's' : ''} different` : 'all cartons match'}`,
    body: `${sm.got} of ${sm.expected} cartons on ${sm.pallets} pallets${sm.diffs.length ? ` · ${sm.diffs.slice(0, 4).map((l) => `${l.sku || l.name} ${l.diff > 0 ? '+' : ''}${l.diff}`).join(', ')}` : ''}. Review and mark delivered.` });
  return { ...done, status: 'submitted', report };
}
/** Admin: back to unloading (recount). */
async function reopen(db, rc, by = '') {
  await db.update('wh_receipts', { id: rc.id }, { status: 'unloading', log: [...(rc.log || []), { at: now(), by, text: 'Sent back for a recount' }], updated_at: now() });
}
async function reviewed(db, rc, by = '') {
  await db.update('wh_receipts', { id: rc.id }, { status: 'reviewed', reviewed_at: now(), reviewed_by: by, log: [...(rc.log || []), { at: now(), by, text: 'Reviewed — shipment marked delivered' }], updated_at: now() });
  await require('./placement').clearFor(db, rc.id);
}

async function reportPdf(db, rc) {
  const PDF = require('./pdf'); const d = PDF.doc(); const s = summary(rc);
  d.text(40, 50, 'RECEIVING REPORT', { size: 18, bold: true });
  d.text(40, 76, `${rc.title || ''}${rc.seal_no ? `  ·  seal ${rc.seal_no}` : ''}  ·  ${PL.short(String(rc.report?.at || now()).slice(0, 10))}  ·  counted by ${rc.report?.by || rc.started_by || ''}`, { size: 10, color: '#666666' });
  d.text(40, 96, `${s.got} of ${s.expected} cartons  ·  ${s.pallets} pallets  ·  ${s.diffs.length ? `${s.diffs.length} item(s) different` : 'all items match the packing list'}`, { size: 11 });
  let y = 130; const cols = [[40, 'PO', 60], [100, 'SKU', 90], [190, 'Item', 210], [405, 'Packing list', 60], [470, 'Counted', 50], [525, 'Diff', 40]];
  d.rect(36, y - 4, 540, 18, { fill: '#f3efec' }); for (const [x, h] of cols) d.text(x, y, h, { size: 9, bold: true }); y += 20;
  for (const l of s.lines) {
    d.text(40, y, String(l.po), { size: 9 }); d.text(100, y, PDF.fit(l.sku, 88, 9), { size: 9 }); d.text(190, y, PDF.fit(l.name, 210, 9), { size: 9 });
    d.text(405, y, String(l.expected), { size: 9 }); d.text(470, y, String(l.got), { size: 9 }); d.text(525, y, l.diff ? `${l.diff > 0 ? '+' : ''}${l.diff}` : '-', { size: 9, bold: !!l.diff });
    if (l.note) { y += 13; d.text(190, y, PDF.fit(`Note: ${l.note}`, 380, 8), { size: 8, color: '#8a4b14' }); }
    d.line(36, y + 14, 576, y + 14); y += 18; if (y > 720) { d.page(); y = 50; }
  }
  if (rc.report?.note) d.text(40, y + 10, PDF.fit(`Note: ${rc.report.note}`, 530, 9), { size: 9 });
  return d.end();
}

/** Hourly (from runWarehouse): unloading not submitted by 17:00, submitted but not reviewed for a day. */
async function remind(db, la) {
  const out = { open: 0, review: 0 }; const P = require('./placement');
  for (const rc of await all(db)) {
    const key = `${rc.status}:${la.day}`; const sent = rc.reminded || [];
    if (sent.includes(key)) continue;
    if (rc.status === 'unloading' && la.hour >= 17 && String(rc.started_at || '').slice(0, 10) <= la.day) {
      await P.notify(db, { kind: 'receiving', ref: rc.id, link: `/admin/warehouse/receipts/${rc.id}`, title: `${rc.title || 'Container'} — counting not submitted yet`, body: `Started ${PL.short(String(rc.started_at).slice(0, 10))} by ${rc.started_by || 'the warehouse'}. ${summary(rc).got} cartons counted so far.` }); out.open++;
    } else if (rc.status === 'submitted' && rc.submitted_at && Date.parse(rc.submitted_at) < Date.now() - 864e5 && la.hour >= 9) {
      await P.notify(db, { kind: 'receiving', ref: rc.id, link: `/admin/warehouse/receipts/${rc.id}`, title: `Review ${rc.title || 'the receiving'} and mark it delivered`, body: `Submitted ${PL.short(String(rc.submitted_at).slice(0, 10))}.` }); out.review++;
    } else continue;
    await db.update('wh_receipts', { id: rc.id }, { reminded: [...sent, key].slice(-30) }).catch(() => null);
  }
  return out;
}

module.exports = { counted, summary, forContainer, all, start, addPallet, removePallet, submit, reopen, reviewed, reportPdf, remind, linesFrom, isMissing };
