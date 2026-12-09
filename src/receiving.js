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
async function start(db, { r, container = [], papers = [], seal = '', arrived = '', expectedSeal = '', by = '' }) {
  const c = r.c; if (!c) throw new Error('No container');
  if (!container.length) throw new Error('Take at least one photo of the container (number / seal)');
  if (!papers.length) throw new Error("Take a photo of the driver's papers (delivery order / POD)");
  const have = await forContainer(db, c.id); if (have && have.status !== 'reopened_new') return have;
  const cp = await store(db, c.id, container, 'container'); const pp = await store(db, c.id, papers, 'papers');
  const norm = (v) => String(v || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const sealOff = !!(norm(seal) && norm(expectedSeal) && norm(seal) !== norm(expectedSeal));
  const rc = await db.insert('wh_receipts', { container_id: c.id, status: 'unloading', title: r.title || c.container_no || '', seal_no: String(seal || '').trim().slice(0, 40) || null, seal_off: sealOff,
    arrival: { container: cp, papers: pp, at: now(), by, time: /^\d{1,2}:\d{2}$/.test(String(arrived || '')) ? String(arrived) : null }, lines: linesFrom(r), started_at: now(), started_by: by,
    log: [{ at: now(), by, text: `Arrived${/^\d{1,2}:\d{2}$/.test(String(arrived || '')) ? ` ${arrived}` : ''} — photos taken, unloading started` }, ...(sealOff ? [{ at: now(), by, text: `Seal ${String(seal).trim()} — should be ${expectedSeal}` }] : [])], created_at: now(), updated_at: now() });
  await announce(db, null, rc, 'start').catch((e) => console.error('Receiving start notice failed:', e.message));
  if (sealOff) await require('./placement').notify(db, { kind: 'receiving', ref: rc.id, link: `/admin/warehouse/receipts/${rc.id}`, title: `${r.title || c.container_no || 'Container'}: seal number doesn't match`, body: `The warehouse read ${String(seal).trim()}, the shipping documents say ${expectedSeal}. Check the seal photo.` });
  // the driver's papers count as the proof of delivery
  const fresh = await db.get('plan_containers', c.id).catch(() => c);
  await db.update('plan_containers', { id: c.id }, { delivery_files: [...(fresh.delivery_files || []), ...pp.map((f) => ({ ...f, kind: 'Proof of delivery', by, note: 'Photo at unloading' }))], updated_at: now() }).catch(() => null);
  return rc;
}

/** Add arrival photos after unloading started (container or driver's papers). New papers are filed as Proof of delivery too. */
const ARR = { container: 'container', papers: "driver's papers" };
async function addArrival(db, rc, { kind, files = [], by = '' }) {
  if (!ARR[kind]) throw new Error('Unknown photo type');
  if (rc.status === 'reviewed') throw new Error('This receiving is closed');
  const got = await store(db, rc.container_id, files, kind); if (!got.length) throw new Error('No photo received');
  const arrival = { ...(rc.arrival || {}), [kind]: [...(rc.arrival?.[kind] || []), ...got.map((f) => ({ ...f, by, late: true }))] };
  const log = [...(rc.log || []), { at: now(), by, text: `Added ${got.length} ${ARR[kind]} photo${got.length > 1 ? 's' : ''}` }];
  await db.update('wh_receipts', { id: rc.id }, { arrival, log, updated_at: now() });
  if (kind === 'papers') {
    const c = await db.get('plan_containers', rc.container_id).catch(() => null);
    if (c) await db.update('plan_containers', { id: c.id }, { delivery_files: [...(c.delivery_files || []), ...got.map((f) => ({ ...f, kind: 'Proof of delivery', by, note: 'Photo added during unloading' }))], updated_at: now() }).catch(() => null);
  }
  return got;
}
/** Remove one arrival photo (Admin). The last photo of a kind stays — every container keeps at least one of each. */
async function removeArrival(db, rc, { path, by = '' }) {
  const kind = Object.keys(ARR).find((k) => (rc.arrival?.[k] || []).some((f) => f.path === path)); if (!kind) throw new Error('Photo not found');
  if ((rc.arrival[kind] || []).length < 2) throw new Error(`Keep at least one ${ARR[kind]} photo`);
  const arrival = { ...rc.arrival, [kind]: rc.arrival[kind].filter((f) => f.path !== path) };
  await db.update('wh_receipts', { id: rc.id }, { arrival, log: [...(rc.log || []), { at: now(), by, text: `Removed a ${ARR[kind]} photo` }], updated_at: now() });
  if (kind === 'papers') {
    const c = await db.get('plan_containers', rc.container_id).catch(() => null);
    if (c) await db.update('plan_containers', { id: c.id }, { delivery_files: (c.delivery_files || []).filter((f) => f.path !== path), updated_at: now() }).catch(() => null);
  }
  await Promise.resolve(db.docs.remove([path])).catch(() => null);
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
async function removePallet(db, rc, lineId, idx, by = '') {
  if (rc.status !== 'unloading') throw new Error('This receiving is already submitted');
  const l0 = lineOf(rc, lineId); const p0 = (l0.pallets || [])[Number(idx)];
  const lines = rc.lines.map((l) => {
    if (String(l.id) !== String(lineId)) return l;
    let k = 0; return { ...l, pallets: (l.pallets || []).filter((_, i) => i !== Number(idx)).map((p) => (p.loose ? p : { ...p, n: ++k })) };
  });
  // removals are kept in the pallet log (not the main history)
  const log = p0 ? [...(rc.log || []), { at: now(), by, type: 'pallet', line: l0.id, text: `Removed ${p0.loose ? 'loose cartons' : `pallet ${p0.n}`} (${p0.ctns} ctns) — ${l0.sku || l0.name}` }] : rc.log;
  await db.update('wh_receipts', { id: rc.id }, { lines, log, updated_at: now() });
}

/**
 * Tell the team: unloading started (bell + Telegram) / unloading finished (bell + Telegram + email to the owners and Jess).
 * Container no., what's expected, who, when — and when finished: how long it took and whether the count matches.
 */
const tm = (v) => (v ? new Date(v).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }) : '');
const took = (a, b) => { const m = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60000)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
async function announce(db, config, rc, phase) {
  const c = await db.get('plan_containers', rc.container_id).catch(() => null);
  const no = String(c?.container_no || c?.fwd?.container_no || '').replace(/^([A-Z]{4})(\d+)$/, '$1 $2');
  const name = [rc.title, no && !String(rc.title || '').replace(/\s/g, '').includes(no.replace(/\s/g, '')) ? no : ''].filter(Boolean).join(' · ') || 'Container';
  const s = summary(rc); const link = `/admin/warehouse/receipts/${rc.id}`; const P = require('./placement');
  if (phase === 'start') {
    const items = rc.lines.length;
    await P.notify(db, { kind: 'receiving', ref: rc.id, link, action: false, icon: '🚚', title: `${name} — unloading started`,
      body: `${tm(rc.started_at)}${rc.started_by ? ` by ${rc.started_by}` : ''} · ${s.expected} cartons on the packing list, ${items} item${items === 1 ? '' : 's'}${rc.seal_no ? ` · seal ${rc.seal_no}${rc.seal_off ? " (doesn't match the documents)" : ''}` : ''}` });
    return;
  }
  const result = s.diffs.length ? `${s.diffs.length} item${s.diffs.length > 1 ? 's' : ''} different` : 'all cartons match';
  const dur = rc.started_at && rc.submitted_at ? took(rc.started_at, rc.submitted_at) : '';
  const title = `${name} — unloading finished, ${result}`;
  const facts = `${s.got} of ${s.expected} cartons on ${s.pallets} pallet${s.pallets === 1 ? '' : 's'}${dur ? ` · ${tm(rc.started_at)}–${tm(rc.submitted_at)} (${dur})` : ''}${rc.submitted_by ? ` · ${rc.submitted_by}` : ''}`
    + (s.diffs.length ? `\n${s.diffs.slice(0, 6).map((l) => `${l.sku || l.name}: ${l.got} of ${l.expected} (${l.diff > 0 ? '+' : ''}${l.diff})${l.note ? ` — ${l.note}` : ''}`).join('\n')}` : '');
  await P.notify(db, { kind: 'receiving', ref: rc.id, link, icon: s.diffs.length ? '⚠️' : '✅', title, body: `${facts}\nReview the count and mark delivered.` });
  // email: the owners and Jess
  if (!config) return;
  try {
    const { sendEmail, layout, esc } = require('./email');
    const to = [...new Set([...require('./projects').ownerEmails(), 'jess@lulyboo.com'])];
    const text = `${title}.\n\n${facts}\n\nReview the count and mark delivered:\n${process.env.PUBLIC_URL || ''}${link}`;
    await sendEmail(config, { to, subject: `${name} unloaded — ${result}`, text,
      html: layout({ english: true, preheader: `${s.got} of ${s.expected} cartons · ${result}`, body: `<tr><td style="padding:24px 0 30px;">${esc(text).split(/\n{2,}/).map((x) => `<p style="margin:0 0 12px;font-size:15px;line-height:24px;">${x.replace(/\n/g, '<br>')}</p>`).join('')}</td></tr>` }) });
  } catch (e) { console.error('Receiving done email failed:', e.message); }
}

/** Step 3: submit. Lines that are different need a note; photos optional. Files a receiving report as the Warehouse receipt. */
async function submit(db, { rc, notes = {}, photos = {}, note = '', by = '', config = null }) {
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
  // the receiving report is our warehouse receipt — made again on every submit, replacing the earlier one
  await fileReport(db, await db.get('wh_receipts', rc.id).catch(() => ({ ...done, report, status: 'submitted' })), by);
  await announce(db, config, { ...done, status: 'submitted', report, submitted_at: now(), submitted_by: by }, 'done').catch((e) => console.error('Receiving done notice failed:', e.message));
  // the largest single-item pallet per SKU → the product's actual cartons per pallet
  await require('./pallets').recordActual(db, { ...done, lines, submitted_at: now() }).catch((e) => console.error('Pallet actuals failed:', e.message));
  return { ...done, status: 'submitted', report };
}
// the receiving report(s) this receipt filed on the container (not a receipt the trucker / warehouse sent)
const isAuto = (cid) => (f) => f.kind === 'Warehouse receipt' && String(f.path || '').startsWith(`receiving/${cid}/`) && /receiving-report\.pdf$/.test(f.path);
async function dropReports(db, cid) {
  const c = await db.get('plan_containers', cid).catch(() => null); if (!c) return null;
  const old = (c.delivery_files || []).filter(isAuto(cid));
  if (old.length) {
    await db.update('plan_containers', { id: c.id }, { delivery_files: (c.delivery_files || []).filter((f) => !isAuto(cid)(f)), updated_at: now() });
    await Promise.resolve(db.docs.remove(old.map((f) => f.path))).catch(() => null);
  }
  return old.length;
}
/** (Re)make the receiving report from the current count and file it as the Warehouse receipt — the earlier version goes. */
async function fileReport(db, rc, by = '') {
  try {
    const rev = (rc.log || []).filter((g) => /^Submitted/.test(g.text || '')).length || 1;
    const pdf = await reportPdf(db, { ...rc, rev });
    await dropReports(db, rc.container_id);
    const path = `receiving/${rc.container_id}/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}-receiving-report.pdf`; await db.docs.upload(path, pdf, 'application/pdf');
    const c = await db.get('plan_containers', rc.container_id);
    const name = `Receiving report ${rc.title || ''} ${PL.today()}${rev > 1 ? ` rev ${rev}` : ''}.pdf`.replace(/\s+/g, ' ');
    await db.update('plan_containers', { id: c.id }, { delivery_files: [...(c.delivery_files || []), { name, path, type: 'application/pdf', kind: 'Warehouse receipt', by, at: now(), rev, note: rc.status === 'reviewed' ? 'Made from the warehouse count · reviewed' : 'Made from the warehouse count' }], updated_at: now() });
    return true;
  } catch (e) { console.error('Receiving report PDF failed:', e.message); return false; }
}

/**
 * Keep the filed receiving report in step with the count: exactly one, made after the last submit / review, marked
 * with its revision and FINAL once reviewed. Reports filed before this rule (several, or without the revision and
 * status) are replaced the next time the receipt is looked at.
 */
async function ensureReport(db, rc, c = null) {
  if (!rc || !['submitted', 'reviewed'].includes(rc.status)) return false;
  c = c || await db.get('plan_containers', rc.container_id).catch(() => null); if (!c) return false;
  const autos = (c.delivery_files || []).filter(isAuto(rc.container_id));
  const last = autos[autos.length - 1];
  const since = String((rc.status === 'reviewed' ? rc.reviewed_at : rc.submitted_at) || '');
  const stale = autos.length !== 1 || !last.rev || String(last.at || '') < since || (rc.status === 'reviewed') !== /reviewed/.test(last.note || '');
  if (!stale) return false;
  return fileReport(db, rc, rc.reviewed_by || rc.submitted_by || '');
}

/** Admin: back to unloading (recount). */
async function reopen(db, rc, by = '') {
  // the receipt from the earlier count no longer holds — it is made again when the recount is submitted
  const n = await dropReports(db, rc.container_id);
  await db.update('wh_receipts', { id: rc.id }, { status: 'unloading', log: [...(rc.log || []), { at: now(), by, text: `Sent back for a recount${n ? ' — the receiving report is withdrawn until it is submitted again' : ''}` }], updated_at: now() });
}
/** Admin: start receiving again — the receipt, its counts and the files it filed on the container are removed. */
async function reset(db, rc) {
  if (rc.status === 'reviewed') throw new Error('Already marked delivered — this count is final');
  const c = await db.get('plan_containers', rc.container_id).catch(() => null);
  if (c) {
    const mine = (f) => String(f.path || '').startsWith(`receiving/${rc.container_id}/`);
    const gone = (c.delivery_files || []).filter(mine);
    if (gone.length) await db.update('plan_containers', { id: c.id }, { delivery_files: (c.delivery_files || []).filter((f) => !mine(f)), updated_at: now() });
  }
  // the stored files go too (photos, the receiving report)
  const paths = [...((c?.delivery_files || []).filter((f) => String(f.path || '').startsWith(`receiving/${rc.container_id}/`))), ...(rc.arrival?.container || []), ...(rc.arrival?.papers || []), ...(rc.lines || []).flatMap((l) => [...(l.pallets || []).map((p) => p.photo).filter(Boolean), ...(l.photos || [])])].map((f) => f.path).filter(Boolean);
  if (paths.length) await Promise.resolve(db.docs.remove([...new Set(paths)])).catch(() => null);
  await db.remove('wh_receipts', { id: rc.id });
  await require('./placement').clearFor(db, rc.id).catch(() => null);
}
async function reviewed(db, rc, by = '') {
  await db.update('wh_receipts', { id: rc.id }, { status: 'reviewed', reviewed_at: now(), reviewed_by: by, log: [...(rc.log || []), { at: now(), by, text: 'Reviewed — shipment marked delivered' }], updated_at: now() });
  // the final receipt: the same count, now marked reviewed
  await fileReport(db, await db.get('wh_receipts', rc.id).catch(() => ({ ...rc, status: 'reviewed', reviewed_at: now(), reviewed_by: by })), by);
  await require('./placement').clearFor(db, rc.id);
}

async function reportPdf(db, rc) {
  // laid out like the warehouse's paper tally sheet: item, a box per pallet (CS), total — plus packing list and difference
  const PDF = require('./pdf'); const d = PDF.doc(); const s = summary(rc);
  const c = await db.get('plan_containers', rc.container_id).catch(() => null);
  const t = (v) => (v ? new Date(v).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }) : '');
  d.text(40, 46, 'RECEIVING REPORT', { size: 18, bold: true });
  d.text(40, 72, `Container ${c?.container_no || c?.fwd?.container_no || rc.title || ''}${rc.seal_no ? `    Seal ${rc.seal_no}` : ''}`, { size: 11, bold: true });
  d.text(40, 88, `Date ${PL.short(String(rc.report?.at || now()).slice(0, 10))}    Arrived ${rc.arrival?.time || t(rc.arrival?.at)}    Finished ${t(rc.report?.at || now())}`, { size: 10, color: '#555555' });
  d.text(576, 46, rc.status === 'reviewed' ? `FINAL · reviewed ${PL.short(String(rc.reviewed_at || now()).slice(0, 10))}${rc.reviewed_by ? ` by ${rc.reviewed_by}` : ''}` : 'SUBMITTED · to review', { size: 9, bold: true, color: rc.status === 'reviewed' ? '#1d7a43' : '#8a5a00', align: 'right' });
  if (rc.rev > 1) d.text(576, 60, `Revision ${rc.rev} — replaces the earlier report (recounted)`, { size: 8, color: '#777777', align: 'right' });
  d.text(40, 104, `${s.got} of ${s.expected} cartons  ·  ${s.pallets} pallets  ·  ${s.diffs.length ? `${s.diffs.length} item(s) different` : 'all items match the packing list'}`, { size: 10 });
  const per = 10; let y = 132; const X = { item: 40, ps: 150, tot: 455, list: 495, diff: 540 }; const w = (X.tot - X.ps - 6) / per;
  const head = () => { d.rect(36, y - 4, 540, 18, { fill: '#f3efec' }); d.text(X.item, y, 'ITEM', { size: 8, bold: true }); for (let k = 0; k < per; k++) d.text(X.ps + k * w + 4, y, 'CS', { size: 8, bold: true }); d.text(X.tot, y, 'TOTAL', { size: 8, bold: true }); d.text(X.list, y, 'LIST', { size: 8, bold: true }); d.text(X.diff, y, 'DIFF', { size: 8, bold: true }); y += 20; };
  head();
  for (const l of s.lines) {
    const ps = l.pallets || []; const rows = Math.max(1, Math.ceil(ps.length / per));
    for (let r = 0; r < rows; r++) {
      if (r === 0) { d.text(X.item, y, PDF.fit(l.sku || l.name, 104, 9), { size: 9, bold: true }); d.text(X.item, y + 11, PDF.fit(`PO ${l.po}`, 104, 7), { size: 7, color: '#777777' }); }
      ps.slice(r * per, r * per + per).forEach((p, k) => d.text(X.ps + k * w + 4, y, `${p.ctns}${p.loose ? 'L' : ''}`, { size: 9 }));
      for (let k = 0; k <= per; k++) d.line(X.ps + k * w, y - 5, X.ps + k * w, y + 19);
      if (r === 0) { d.text(X.tot, y, String(l.got), { size: 10, bold: true }); d.text(X.list, y, String(l.expected), { size: 9 }); d.text(X.diff, y, l.diff ? `${l.diff > 0 ? '+' : ''}${l.diff}` : 'OK', { size: 9, bold: !!l.diff }); }
      d.line(36, y + 19, 576, y + 19); y += 25; if (y > 700) { d.page(); y = 50; head(); }
    }
    if (l.note) { d.text(X.ps, y - 4, PDF.fit(`Note: ${l.note}`, 420, 8), { size: 8, color: '#8a4b14' }); y += 10; }
  }
  d.text(X.item, y + 4, 'TOTAL', { size: 9, bold: true }); d.text(X.tot, y + 4, String(s.got), { size: 10, bold: true }); d.text(X.list, y + 4, String(s.expected), { size: 9 });
  if (rc.report?.note) { y += 24; d.text(40, y, PDF.fit(`Note: ${rc.report.note}`, 530, 9), { size: 9 }); }
  y = Math.max(y + 50, 640); if (y > 740) { d.page(); y = 80; }
  d.text(40, y, `NAME:  ${rc.report?.by || rc.started_by || ''}`, { size: 10 }); d.line(80, y + 12, 280, y + 12);
  d.text(320, y, 'SIGNATURE:', { size: 10 }); d.line(390, y + 12, 570, y + 12);
  d.text(40, y + 26, 'L = loose cartons (not on a pallet). Counted on the Lulyboo portal; photos of the container, the driver\'s papers and any differences are on file.', { size: 7, color: '#777777' });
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

module.exports = { counted, summary, forContainer, all, start, ensureReport, announce, addArrival, removeArrival, addPallet, removePallet, submit, reopen, reset, reviewed, reportPdf, remind, linesFrom, isMissing };
