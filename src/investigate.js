'use strict';
// Missing cartons on a received container: ask the supplier (email + packing list), the warehouse manager and
// lead (email + item photo), or the whole warehouse team (a card in their Receiving app: Found them / Not found).
// Each request is kept on the receipt line as `inv` (rc.lines is jsonb — no new column).
const PL = require('./planning');

const now = () => new Date().toISOString();
const n0 = (v) => Number(v) || 0;
const nsku = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const day = (v) => (v ? PL.short(String(v).slice(0, 10)) : '');
const WHO = { sup: 'Supplier', mgr: 'Warehouse manager + lead', team: 'Warehouse team' };

/** Everything the three drafts need for one short line. `x` is the warehouse board row of the container. */
async function context(db, rc, x, lineId, pre = {}) {
  const RV = require('./receiving');
  const l = RV.summary(rc).lines.find((y) => y.id === lineId); if (!l) throw new Error('Item not found');
  const missing = Math.max(0, n0(l.expected) - l.got);
  const c = x?.r?.c || {};
  const cont = c.container_no || x?.r?.title || '';
  const delivered = x?.r?.delivered || String(rc.arrival?.at || rc.started_at || '').slice(0, 10) || '';
  // supplier + packing list of the PO
  const docs = pre.docs || await require('./podocs').check(db, c).catch(() => ({ pos: [] }));
  const p = (docs.pos || []).find((y) => PL.normPo(y.po) === PL.normPo(l.po)) || null;
  // item photo (product by supplier SKU)
  const products = pre.products || await db.list('products').catch(() => []);
  const prod = products.find((y) => nsku(y.supplier_sku) && nsku(y.supplier_sku) === nsku(l.sku)) || null;
  let img = null;
  if (prod) { const im = (await require('./services').imagesFor(db, [prod.id]).catch(() => ({})))[prod.id]?.[0]; if (im) img = { path: im.path || im.thumb_path, thumb: im.thumb_path || im.path }; }
  const staff = pre.staff || await db.list('staff_users').catch(() => []);
  const live = (u) => u.status !== 'disabled';
  const mgrs = staff.filter((u) => ['whmanager', 'whlead'].includes(u.role) && live(u) && /@/.test(u.email || ''));
  const team = staff.filter((u) => u.role === 'warehouse' && live(u));
  return { l, missing, cont, delivered, po: l.po, sup: p ? { name: p.supplier, email: p.email || '' } : null, pl: p ? p.pl || [] : [], img, mgrs, team };
}

function drafts(k, me = 'Lulyboo') {
  const { l, missing, cont, delivered, po } = k; const item = [l.sku, l.name].filter(Boolean).join(' ');
  const ct = (n) => `${n} carton${n === 1 ? '' : 's'}`;
  return {
    sup: { to: k.sup?.email || '', cc: 'marsel@lulyboo.com', subject: `PO ${po} — ${ct(missing)} of ${l.sku || l.name} missing`,
      body: `Hello,\n\nWe received the goods for PO ${po}. For ${item} your packing list shows ${l.expected} cartons, but we counted ${l.got} — ${ct(missing)} ${missing === 1 ? 'is' : 'are'} missing.\n\nPlease check your loading records and let us know whether ${missing === 1 ? 'this carton was' : `these ${missing} cartons were`} loaded.${k.pl.length ? ' The packing list is attached.' : ''}\n\nBest regards,\n${me}\nLulyboo` },
    mgr: { to: k.mgrs.map((u) => u.email).join(', '), cc: 'jess@lulyboo.com', subject: `${cont ? `${cont} — ` : ''}${ct(missing)} of ${l.sku || l.name} missing, please check`,
      body: `Hi,\n\nContainer ${cont || '—'}${delivered ? ` (delivered ${day(delivered)})` : ''} — PO ${po}, ${item}: ${l.got} of ${l.expected} cartons counted, ${ct(missing)} missing.\n\nPlease check the warehouse: on another item's pallet, in a different spot, or still in the container.${k.img ? ' Item photo attached.' : ''}\n\nThanks` },
    team: { body: `Container ${cont || '—'}${delivered ? ` (delivered ${day(delivered)})` : ''}: ${ct(missing)} of ${l.sku || l.name} ${missing === 1 ? 'is' : 'are'} missing — counted ${l.got} of ${l.expected}. Please look for them and tell us if you find them.` },
  };
}

async function save(db, rc, lineId, fn) {
  const fresh = await db.get('wh_receipts', rc.id).catch(() => rc) || rc;
  const lines = (fresh.lines || []).map((y) => (y.id === lineId ? { ...y, inv: fn([...(y.inv || [])]) } : y));
  await db.update('wh_receipts', { id: rc.id }, { lines });
  return { ...fresh, lines };
}

/** Send one request. to = 'sup' | 'mgr' | 'team'. */
async function send(db, config, rc, k, { to, mailTo = '', cc = '', subject = '', body = '', by = '' }) {
  if (!WHO[to]) throw new Error('Pick who to ask');
  if (!k.missing) throw new Error('No cartons missing on this item');
  const text = String(body || '').trim(); if (!text) throw new Error('Write the message');
  const rec = { to, at: now(), by, missing: k.missing, status: 'open' };
  if (to === 'team') {
    rec.text = text.slice(0, 600); rec.custom = text.replace(/\s+/g, ' ') !== drafts(k).team.body.replace(/\s+/g, ' '); rec.img = k.img?.thumb || null; rec.cont = k.cont; rec.delivered = k.delivered; rec.sku = k.l.sku || k.l.name;
  } else {
    const list = String(mailTo || '').split(/[,;\s]+/).filter((e) => /@/.test(e));
    if (!list.length) throw new Error(to === 'sup' ? 'No supplier email — add it on the supplier' : 'No warehouse manager or lead with an email');
    const { sendEmail, layout, esc } = require('./email');
    const att = [];
    const get = (b, p) => Promise.resolve(b?.download?.(p)).catch(() => null);
    if (to === 'sup') for (const f of k.pl.slice(0, 2)) { const buf = await get(db.docs, f.path); if (buf?.length) att.push({ filename: f.name || 'packing-list.pdf', content: buf }); }
    if (to === 'mgr' && k.img) { const buf = await get(db.storage, k.img.path) || await get(db.storage, k.img.thumb); if (buf?.length) att.push({ filename: `${(k.l.sku || 'item').replace(/[^\w.-]+/g, '_')}.jpg`, content: buf }); }
    const ccs = String(cc || '').split(/[,;\s]+/).filter((e) => /@/.test(e));
    await sendEmail(config, { to: list, cc: ccs, subject: String(subject || '').slice(0, 200), text,
      html: layout({ english: true, preheader: subject, body: `<tr><td style="padding:24px 0 30px;">${esc(text).split(/\n{2,}/).map((x) => `<p style="margin:0 0 12px;font-size:15px;line-height:24px;">${x.replace(/\n/g, '<br>')}</p>`).join('')}</td></tr>` }), attachments: att });
    rec.mail = { to: list.join(', '), subject, files: att.map((a) => a.filename) }; rec.status = 'sent';
  }
  return save(db, rc, k.l.id, (inv) => [...inv, rec]);
}

/** The warehouse team answers: found | notfound. The first answer closes it for everyone. */
async function answer(db, rc, lineId, i, { ans, note = '', by = '' }) {
  if (!['found', 'notfound'].includes(ans)) throw new Error('Pick an answer');
  const line = (rc.lines || []).find((y) => y.id === lineId); const r = line?.inv?.[i];
  if (!r || r.to !== 'team') throw new Error('Request not found');
  if (r.status !== 'open') throw new Error(`Already answered by ${r.answer_by || 'someone'}`);
  const next = await save(db, rc, lineId, (inv) => inv.map((x, j) => (j === Number(i) ? { ...x, status: ans, answer_by: by, answer_at: now(), answer_note: String(note || '').trim().slice(0, 300) } : x)));
  await require('./placement').notify(db, { kind: 'receiving', ref: rc.id, link: `/admin/warehouse/receipts/${rc.id}`, icon: ans === 'found' ? '✓' : '🔍',
    title: `${r.sku}: ${ans === 'found' ? 'missing cartons found' : 'missing cartons not found'} — ${r.cont || ''}`.trim(), body: `${by}${note ? ` · ${note}` : ''}`, action: false, telegram: false }).catch(() => null);
  return next;
}

/** Open team requests across receipts (for the Receiving home). */
function openTeam(rcs) {
  return rcs.flatMap((rc) => (rc.lines || []).flatMap((l) => (l.inv || []).map((r, i) => ({ rc, l, r, i })).filter((x) => x.r.to === 'team' && x.r.status === 'open')));
}

/** The short label of the last request on a line, e.g. "✉ Supplier asked · Dec 15 · Marsel". */
function tag(r) {
  if (!r) return '';
  const d = day(r.answer_at || r.at);
  if (r.to === 'team') return r.status === 'open' ? `🔍 Warehouse team looking · ${day(r.at)} · ${r.by}` : `${r.status === 'found' ? '✓ Found' : '✗ Not found'} by ${r.answer_by} · ${d}${r.answer_note ? ` · ${r.answer_note}` : ''}`;
  return `✉ ${r.to === 'sup' ? 'Supplier' : 'Warehouse manager + lead'} asked · ${d} · ${r.by}`;
}

module.exports = { WHO, context, drafts, send, answer, openTeam, tag };
