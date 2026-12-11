'use strict';
// Shipment view for the Warehouse manager role: everything about one container the warehouse needs — route, dates,
// LFD, delivery plan, cargo (no prices) and its shipping / delivery documents — and adding documents. No deleting.
//   GET  /admin/whm/:cid                 the shipment
//   GET  /admin/whm/:cid/f/:src/:ref?/:i? a document (plan file, forwarder file, delivery file) of this shipment
//   POST /admin/whm/:cid/files           add documents (delivery order, POD, receipt, B/L, arrival notice, packing list, photos, other)
const { html } = require('../lib/html');
const { parseForm, flash, takeFlash, HttpError } = require('../lib/http');
const { page, adminNav } = require('../views/layout');
const { guard } = require('./admin');
const PL = require('../planning');
const WH = require('../warehouse');
const { ddSel } = require('./logistics-costs');

const B = '/admin/whm';
const sh = (d) => (d ? PL.short(String(d).slice(0, 10)) : '—');
const fmtN = (n) => Number(n || 0).toLocaleString('en-US');
// money lives in these — the warehouse doesn't see them
const PRICED = /invoice|proforma|^po$|purchase order|quotation|price|payment|bank|slip|7501|customs entry/i;
const KINDS = [['', 'Detect from the file name'], ['Delivery order', 'Delivery order'], ['Proof of delivery', 'Proof of delivery'], ['Warehouse receipt', 'Warehouse receipt'], ['Bill of lading', 'Bill of lading'], ['Arrival notice', 'Arrival notice'], ['Packing list', 'Packing list'], ['Photos', 'Photos'], ['Other', 'Other']];
const ON_PO = ['Bill of lading', 'Arrival notice', 'Packing list'];   // filed to the POs like the office does; the rest stay with the delivery

module.exports = function whmRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const by = (req) => req.staff?.name || 'warehouse';

  async function load(cid) {
    const rows = await WH.board(db); const x = rows.find((y) => y.r.c.id === cid);
    if (x) return x;
    const SH = require('./shipments'); const r = ((await SH.load(db).catch(() => null))?.list || []).find((y) => y.c && y.c.id === cid);
    if (!r) throw new HttpError(404, 'Shipment not found');
    const k = WH.contNo(r); r.c = { ...r.c, container_no: k.no || null, seal_no: k.seal || null };
    return { r, d: r.c.delivery || {}, docs: WH.docsOf(r.c), lfd: (r.c.delivery || {}).lfd || r.lfd || null };
  }
  // Warehouse lead: delivery-side documents and the arrival notice only — no supplier documents, no supplier names
  const lead = () => !require('../staff').seesSuppliers(require('../staff').current()?.role);
  const LEAD_KINDS = ['Delivery order', 'Proof of delivery', 'Warehouse receipt', 'Photos', 'Other'];
  const leadOk = (src, kind) => (src === 'del' ? true : kind === 'Arrival notice');
  async function docsOf(x) {
    const r = x.r; const c = r.c;
    const mine = new Set(r.lines.map((l) => `${l.supplier_id}|${PL.normPo(l.po)}`));
    const pf = (await db.list('plan_files').catch(() => [])).filter((f) => !PRICED.test(f.kind || '') && ((r.scs || []).some((s) => s.id === f.shipment_id) || (!f.shipment_id && (f.pos || []).some((p) => mine.has(`${f.supplier_id}|${PL.normPo(p)}`)))));
    const ups = (await db.list('fwd_updates', { filters: { container_id: c.id } }).catch(() => [])).filter((u) => ['accepted', 'logged'].includes(u.status));
    const out = [];
    const seen = new Set(); const add = (o) => { const k = `${o.name}|${o.kind}`; if (seen.has(k)) return; seen.add(k); out.push(o); };
    for (const f of pf) add({ name: f.name, kind: f.kind || 'Other', at: f.created_at, by: f.uploaded_by || f.by || '', url: `${B}/${c.id}/f/plan/${f.id}`, type: f.content_type, src: 'plan' });
    for (const u of ups) (u.files || []).forEach((f, i) => { const k = /arrival/i.test(u.facts?.doc_type || f.name) ? 'Arrival notice' : /bill|\bbl\b|b\/l/i.test(u.facts?.doc_type || f.name) ? 'Bill of lading' : 'Forwarder document'; if (!PRICED.test(`${u.facts?.doc_type || ''} ${f.name}`)) add({ name: f.name, kind: k, at: u.created_at, by: 'Forwarder', url: `${B}/${c.id}/f/fwd/${u.id}/${i}`, type: f.type, src: 'fwd' }); });
    (c.delivery_files || []).forEach((f, i) => add({ name: f.name, kind: f.kind || 'Proof of delivery', at: f.at, by: f.by || '', url: `${B}/${c.id}/f/del/x/${i}`, type: f.type, src: 'del' }));
    const order = ['Packing list', 'Bill of lading', 'Arrival notice', 'Delivery order', 'Proof of delivery', 'Warehouse receipt'];
    if (lead()) { const keep = out.filter((o) => leadOk(o.src, o.kind)); keep.hidden = out.length - keep.length; return keep.sort((a, b) => ((order.indexOf(a.kind) + 1 || 99) - (order.indexOf(b.kind) + 1 || 99)) || String(b.at || '').localeCompare(String(a.at || ''))); }
    return out.sort((a, b) => ((order.indexOf(a.kind) + 1 || 99) - (order.indexOf(b.kind) + 1 || 99)) || String(b.at || '').localeCompare(String(a.at || '')));
  }

  router.get(`${B}/:cid`, G(async (req, res) => {
    const x = await load(req.params.cid); const r = x.r; const c = r.c; const f = r.f || c.fwd || {}; const d = x.d || {};
    const docs = await docsOf(x);
    const RV = require('../receiving'); const rc = await RV.forContainer(db, c.id);
    const L = lead(); const sups = {}; if (!L) for (const s of await db.list('suppliers').catch(() => [])) sups[s.id] = s.name;
    const kinds = L ? KINDS.filter(([k]) => !k || LEAD_KINDS.includes(k)) : KINDS;
    const fact = (k, v) => (v ? html`<div class="wm-f"><span>${k}</span><b>${v}</b></div>` : '');
    const ext = (n) => (String(n).split('.').pop() || '').slice(0, 4).toUpperCase();
    const pos = [...new Map(r.lines.map((l) => [`${l.supplier_id}|${PL.normPo(l.po)}`, l])).values()];
    res.html(page({ title: c.container_no || r.title, req, nav: adminNav('warehouse'), flash: takeFlash(req, res), body: html`
      <p class="crumbs"><a href="/admin/warehouse">Warehouse</a></p>
      <div class="head-row"><div><h1>${c.container_no || r.title}</h1><p class="muted">${[c.name, c.box, f.pol || '', f.pod || ''].filter(Boolean).join(' · ')}${r.delivered ? ` · delivered ${sh(r.delivered)}` : ''}</p></div>
        <div class="cp-acts">${rc ? html`<a class="btn ghost small" href="${`/admin/warehouse/receipts/${rc.id}`}">Receiving count</a>` : ''}<a class="btn small" href="${`/admin/wh/${c.id}`}">${rc ? 'Open receiving' : 'Receive'}</a></div></div>
      <div class="wm-grid">
        <section class="card"><h2 class="sec">Shipment</h2><div class="wm-fs">
          ${fact('Forwarder', f.forwarder || r.forwarder)}${fact('Carrier', [f.carrier, [f.vessel, f.voyage].filter(Boolean).join(' ')].filter(Boolean).join(' · '))}
          ${fact('MBL', f.mbl_no)}${fact('HBL', f.hbl_no)}${fact('Seal', f.seal_no || c.seal_no)}
          ${fact('Sailed', f.atd ? sh(f.atd) : f.etd ? `ETD ${sh(f.etd)}` : '')}${fact('Arrived', f.ata ? sh(f.ata) : f.eta ? `ETA ${sh(f.eta)}` : '')}
          ${fact('Last free day', x.lfd ? sh(x.lfd) : '')}</div></section>
        <section class="card"><h2 class="sec">Delivery</h2><div class="wm-fs">
          ${fact('Day', d.date ? `${sh(d.date)}${d.time ? ` · ${d.time}` : ''}` : 'Not booked')}${fact('Trucker', d.trucker)}${fact('Warehouse', d.warehouse)}${fact('Port appointment', d.port_appt ? sh(d.port_appt) : '')}${fact('Receives it', d.resp_name)}
          ${fact('Status', d.status === 'confirmed' ? 'Confirmed' : d.status === 'to_confirm' ? 'To confirm' : d.date ? 'Planned' : '')}</div>
          <div class="wm-docs">${WH.DOCS.map(([k, s]) => html`<span class="wr-doc ${x.docs[k].length ? 'ok' : ''}" title="${`${k}: ${WH.DOC_INFO[k]}`}">${x.docs[k].length ? '✓ ' : ''}${s}</span>`)}</div></section>
      </div>
      <section class="card"><h2 class="sec">Cargo <span class="sub">${fmtN(r.cartons)} cartons · ${(Number(r.cbm) || 0).toFixed(1)} m³</span></h2><div class="ss-wrap"><table class="ss-t"><thead><tr><th>PO</th>${L ? '' : html`<th>Supplier</th>`}<th>SKU</th><th>Product</th><th class="r">Cartons</th><th class="r">Pieces</th><th class="r">m³</th></tr></thead><tbody>
        ${r.lines.map((l) => html`<tr><td>${l.po}</td>${L ? '' : html`<td class="sub">${sups[l.supplier_id] || ''}</td>`}<td><b>${l.sku || ''}</b></td><td>${l.product || ''}</td><td class="r">${fmtN(l.cartons)}</td><td class="r">${fmtN(l.qty)}</td><td class="r">${l.cbm != null ? Number(l.cbm).toFixed(1) : ''}</td></tr>`)}
      </tbody></table></div></section>
      <section class="card" id="docs"><h2 class="sec">Documents <span class="sub">${docs.length}</span></h2>
        <div class="wm-dgrid"><div class="dc-list">${docs.length ? docs.map((o) => html`<div class="dc-row"><span class="cp-ficon">${ext(o.name)}</span><a class="dc-n" href="${o.url}" target="_blank" rel="noopener">${o.name}</a><span class="dc-tc"><span class="dc-tg">${PL.kindLabel ? PL.kindLabel(o.kind) : o.kind}</span></span><span class="sub">${sh(o.at)}${o.by ? ` · ${o.by}` : ''}</span></div>`) : html`<p class="muted">No documents yet.</p>`}${docs.hidden ? html`<p class="wm-hid">🔒 ${docs.hidden} supplier document${docs.hidden === 1 ? ' is' : 's are'} not shown for the Warehouse lead (packing lists, B/L, files on the POs). Ask the office if you need one.</p>` : ''}</div>
        <form method="post" action="${`${B}/${c.id}/files`}" enctype="multipart/form-data" data-busy class="wm-up"><div class="mdrop" data-filebox><div class="mdrop-box"><input type="file" name="file" multiple aria-label="Add documents"><span class="dz-main" data-main><b>Drop files here</b> or paste</span><span class="sub">${L ? 'Delivery order, POD, warehouse receipt, photos' : 'Delivery order, POD, B/L, arrival notice, packing list, photos'}</span></div><ul class="dz-list" data-list></ul></div>
          <label class="dc-k"><span>Type</span>${ddSel('kind', '', kinds, { cls: 'dc-ksel' })}</label>
          ${pos.length > 1 && !L ? html`<label class="dc-k"><span>Packing list for PO</span>${ddSel('po', '', [['', 'All POs'], ...pos.map((l) => [`${l.supplier_id}|${l.po}`, `PO ${l.po} · ${sups[l.supplier_id] || ''}`])], { cls: 'dc-ksel' })}</label>` : ''}
          <button class="btn">Add documents</button></form></div></section>` }));
  }));

  router.get(`${B}/:cid/f/:src/:ref/:i?`, G(async (req, res) => {
    const x = await load(req.params.cid); const c = x.r.c; const { src, ref, i } = req.params; let f = null; let path = null;
    if (src === 'plan') {
      const pf = await db.get('plan_files', ref).catch(() => null);
      const mine = new Set(x.r.lines.map((l) => `${l.supplier_id}|${PL.normPo(l.po)}`));
      if (pf && !PRICED.test(pf.kind || '') && ((x.r.scs || []).some((s) => s.id === pf.shipment_id) || (pf.pos || []).some((p) => mine.has(`${pf.supplier_id}|${PL.normPo(p)}`)))) { f = { name: pf.name, type: pf.content_type }; path = pf.path; }
    } else if (src === 'fwd') {
      const u = await db.get('fwd_updates', ref).catch(() => null); const fl = u && u.container_id === c.id ? (u.files || [])[Number(i)] : null;
      if (fl && !PRICED.test(`${u.facts?.doc_type || ''} ${fl.name}`)) { f = fl; path = fl.path; }
    } else if (src === 'del') { const fl = (c.delivery_files || [])[Number(i)]; if (fl) { f = fl; path = fl.path; } }
    if (f && lead() && !leadOk(src, src === 'plan' ? (await db.get('plan_files', ref).catch(() => null))?.kind : src === 'fwd' ? (/arrival/i.test(`${(await db.get('fwd_updates', ref).catch(() => null))?.facts?.doc_type || ''} ${f.name}`) ? 'Arrival notice' : 'x') : '')) f = null;
    if (!f || !path) throw new HttpError(404, 'Document not found');
    const buf = await db.docs.download(path);
    const type = f.type || 'application/octet-stream'; const inline = /^(image\/(png|jpeg|webp|gif)|application\/pdf)$/.test(type);
    res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name || 'file')}`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(buf);
  }));

  router.post(`${B}/:cid/files`, G(async (req, res) => {
    const x = await load(req.params.cid); const c = x.r.c;
    const { fields: f, files } = await parseForm(req, { limitBytes: 60 * 1024 * 1024 });
    const ups = (files.file || []).filter((u) => u.buffer?.length); if (!ups.length) { flash(res, 'warn', 'Drop a file first'); return res.redirect(`${B}/${c.id}#docs`); }
    const pick = String(f.po || ''); const added = [];
    const kindFor = (u) => (KINDS.some(([k]) => k && k === f.kind) ? f.kind : /packing|\bpl\b/i.test(u.name) ? 'Packing list' : /arrival/i.test(u.name) ? 'Arrival notice' : /\bb\/?l\b|lading|\bhbl|\bmbl/i.test(u.name) ? 'Bill of lading' : /\.(jpe?g|png|heic|webp)$/i.test(u.name) ? 'Photos' : WH.kindOf(u.name));
    const dFiles = [];
    for (const u of ups) {
      const kind = kindFor(u);
      if (PRICED.test(kind)) throw new HttpError(400, 'Invoices and price documents are added by the office');
      if (lead() && !LEAD_KINDS.includes(kind)) throw new HttpError(400, `${kind}: supplier documents are added by the office or the Warehouse manager`);
      if (ON_PO.includes(kind) && x.r.lines.length) {
        // like the office: a B/L or arrival notice to every supplier's POs on the container; a packing list to the chosen PO(s)
        const groups = {}; for (const l of x.r.lines) { if (kind === 'Packing list' && pick && pick !== `${l.supplier_id}|${l.po}`) continue; (groups[l.supplier_id] ||= new Set()).add(PL.normPo(l.po)); }
        for (const [sid, ps] of Object.entries(groups)) { const out = await PL.storeFiles(db, sid, [u], { pos: [...ps], kind, by: by(req), setKind: true }); if (out.errors.length) throw new HttpError(400, out.errors.join(' · ')); }
      } else {
        const path = `delivery/${c.id}/${Date.now().toString(36)}-${String(u.name).replace(/[^\w.\-]+/g, '_').slice(-80)}`; await db.docs.upload(path, u.buffer, u.type || 'application/octet-stream');
        dFiles.push({ name: String(u.name).slice(0, 160), path, type: u.type || '', kind, by: by(req), at: new Date().toISOString() });
      }
      added.push(kind);
    }
    if (dFiles.length) { const fresh = await db.get('plan_containers', c.id); await db.update('plan_containers', { id: c.id }, { delivery_files: [...(fresh.delivery_files || []), ...dFiles], updated_at: new Date().toISOString() }); }
    flash(res, 'ok', `Added ${[...new Set(added)].join(', ')}`); res.redirect(`${B}/${c.id}#docs`);
  }));
};
