'use strict';
// Admin: categories, logistics (options + calculator), pricing, AI, settings, CSV export.
const { html, raw, fmt } = require('../lib/html');
const { HttpError, parseForm, flash, takeFlash } = require('../lib/http');
const { page, adminNav, statusPill } = require('../views/layout');
const { renderAnalysis } = require('../views/ai');
const F = require('../fields');
const { MODES, analyzeProduct } = require('../calc');
const S = require('../services');
const ST = require('../staff');
const Duty = require('../duty');
const Freight = require('../freight');
const AI = require('../ai');
const { guard, applyFilters, filterBar, dutyHelp } = require('./admin');

const num = (v) => { const n = F.parseNumber(v); return Number.isNaN(n) ? null : n; };
const csvCell = (v) => { if (v === null || v === undefined) return ''; const s = Array.isArray(v) ? v.join('; ') : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

module.exports = function toolRoutes(router, { db, config }) {
  const G = (fn) => guard(config, fn);
  const SCR = require('./schedules');

  // AI failures should say why (bad key, wrong model, no credit, busy) instead of a generic 500.
  function friendlyAi(msg) {
    msg = String(msg || '');
    if (/Claude API 401|authentication|invalid x-api-key/i.test(msg)) return 'The Anthropic API key was rejected. Check ANTHROPIC_API_KEY in Railway (no spaces or quotes).';
    if (/Claude API 404|model/i.test(msg) && /not.?found|model/i.test(msg)) return 'Anthropic does not know the model name. Check ANTHROPIC_MODEL in Railway, or delete that variable to use the default.';
    if (/credit|billing|balance/i.test(msg)) return 'The Anthropic account is out of credit. Add credit at console.anthropic.com → Billing.';
    if (/Claude API (429|529|500|503)|overloaded|rate/i.test(msg)) return 'Claude is busy or rate-limited. Wait a minute and try again.';
    return msg.slice(0, 300) || 'Unknown error';
  }
  const AIG = (fn) => G(async (req, res) => {
    try { return await fn(req, res); } catch (e) {
      if (e instanceof HttpError || res.headersSent) throw e;
      console.error(new Date().toISOString(), 'AI request failed', req.method, req.pathname, e.message);
      flash(res, 'error', `AI request failed: ${friendlyAi(e.message)}`);
      res.redirect(req.params?.id ? `/admin/products/${req.params.id}` : '/admin/ai');
    }
  });


  // ── Categories
  router.get('/admin/categories', G(async (req, res) => {
    const [ctx, products] = await Promise.all([S.getCtx(db), db.list('products', { select: 'id,category' })]);
    const count = (n) => products.filter((p) => p.category === n).length;
    const orphan = [...new Set(products.map((p) => p.category).filter((c) => c && !ctx.categoryNames.includes(c)))];
    res.html(page({
      title: 'Categories', nav: adminNav('categories'), flash: takeFlash(req, res), wide: true,
      body: html`<h1>Categories</h1>
      <p class="muted">Default duty % and HS code apply to products without their own. Target margin drives the suggested wholesale price. Check duty rates on <a href="https://hts.usitc.gov" target="_blank" rel="noopener">hts.usitc.gov</a>, plus any Section 301 tariff for China-origin goods.</p>
      <form method="post" action="/admin/categories"><div class="table-wrap"><table class="list edit">
        <thead><tr><th>Name</th><th>Default HS code</th><th>Default duty %</th><th>Target margin %</th><th>Notes</th><th>Factory checklist</th><th>Order</th><th class="r">Products</th><th>Delete</th></tr></thead>
        <tbody>${ctx.categories.map((c) => html`<tr>
          <td><input name="name_${c.id}" value="${c.name}" required></td>
          <td><input name="hs_${c.id}" value="${c.default_hs_code || ''}" size="10"></td>
          <td><input name="duty_${c.id}" type="number" step="0.01" min="0" value="${c.default_duty_pct ?? ''}"></td>
          <td><input name="margin_${c.id}" type="number" step="0.1" min="0" max="95" value="${c.target_margin_pct ?? ''}"></td>
          <td><input name="notes_${c.id}" value="${c.notes || ''}"></td>
          <td><a class="ck-link" href="/admin/categories/${c.id}/checklist">${c.checklist_file ? `Excel · v${c.checklist_version || 0}` : 'Import'}</a></td>
          <td><input name="sort_${c.id}" type="number" step="1" value="${c.sort}" class="tiny"></td>
          <td class="r">${count(c.name)}</td>
          <td>${count(c.name) ? '' : html`<input type="checkbox" name="del" value="${c.id}">`}</td></tr>`)}
          <tr class="new"><td><input name="name_new" placeholder="New category"></td><td><input name="hs_new" size="10"></td><td><input name="duty_new" type="number" step="0.01" min="0"></td><td><input name="margin_new" type="number" step="0.1" min="0" max="95"></td><td><input name="notes_new"></td><td></td><td><input name="sort_new" type="number" class="tiny" value="${ctx.categories.length + 1}"></td><td></td><td></td></tr>
        </tbody></table></div><div class="form-actions"><button class="btn">Save categories</button></div></form>
      <section class="card mt"><h2 class="sec">Import factory checklists</h2>
        <form method="post" enctype="multipart/form-data" action="/admin/categories/import" class="ck-drop"><div class="mdrop small" data-filebox><div class="mdrop-box"><input type="file" name="files" accept=".xlsx" multiple required title="" aria-label="Factory checklist Excel"><span class="dz-main" data-main>Drop the Excel files here, paste (⌘V) or <u>choose</u></span><span class="dz-hint">Several at once · one per category</span></div><ul class="dz-list" data-list></ul><p class="dz-note" data-note role="status"></p></div><div class="form-actions"><button class="btn small" data-busy>Import</button></div></form>
        <p class="sub">Choose one or more "Factory Checklist - &lt;Category&gt;.xlsx" files. Each one sets that category's checklist (the category is created if it is missing). Suppliers in that category's development projects download it, fill it in and upload it back.</p></section>
      ${orphan.length ? html`<p class="muted">Used by products but not in this list: ${orphan.join(', ')}</p>` : ''}`,
    }));
  }));

  router.post('/admin/categories', G(async (req, res) => {
    const { fields } = await parseForm(req);
    const ctx = await S.getCtx(db);
    const del = new Set([].concat(fields.del || []));
    for (const c of ctx.categories) {
      if (del.has(c.id)) { await db.remove('categories', { id: c.id }); continue; }
      const name = String(fields[`name_${c.id}`] || '').trim();
      if (!name) continue;
      const patch = { name, default_hs_code: fields[`hs_${c.id}`] || null, default_duty_pct: num(fields[`duty_${c.id}`]), target_margin_pct: num(fields[`margin_${c.id}`]), notes: fields[`notes_${c.id}`] || null, sort: Math.round(num(fields[`sort_${c.id}`]) || 0) };
      await db.update('categories', { id: c.id }, patch);
      if (name !== c.name) await db.update('products', { category: c.name }, { category: name });
    }
    const newName = String(fields.name_new || '').trim();
    if (newName && !ctx.categoryNames.includes(newName)) {
      await db.insert('categories', { name: newName, default_hs_code: fields.hs_new || null, default_duty_pct: num(fields.duty_new), target_margin_pct: num(fields.margin_new), notes: fields.notes_new || null, sort: Math.round(num(fields.sort_new) || 0) });
    }
    S.invalidate('ctx');
    flash(res, 'ok', 'Categories saved');
    res.redirect('/admin/categories');
  }));

  // ── Logistics → Costs & rates (page, one-rate dialogs, quotes comparison, calculator)
  require('./logistics-costs')(router, { db, config, G, AIG, needAi: () => needAi(), friendlyAi });

  // Market-rate check: AI finds the current benchmark online and PROPOSES a rate; nothing changes until the admin confirms.
  router.post('/admin/logistics/:id/check-rate', AIG(async (req, res) => {
    needAi();
    await parseForm(req, { limitBytes: 1_000_000 }).catch(() => null);
    const o = await db.get('logistics_options', req.params.id);
    if (!o) throw new HttpError(404, 'Option not found');
    let r;
    try { r = await Freight.researchRate(o); } catch (e) {
      console.error('Freight rate check failed:', e.message);
      flash(res, 'error', `Market rate check failed: ${e.message}`);
      return res.redirect('/admin/logistics');
    }
    await db.update('logistics_options', { id: o.id }, { market: { rate: r.rate_usd, low: r.low_usd ?? null, high: r.high_usd ?? null, at: new Date().toISOString(), as_of: r.as_of || null, basis: String(r.basis || '').slice(0, 160), confidence: r.confidence || null, source: String(r.sources?.[0]?.title || '').slice(0, 120) } }).catch(() => null);
    S.invalidate('ctx');
    const safe = (u) => /^https?:\/\//i.test(u);
    res.html(page({
      title: 'Market rate check', nav: adminNav('logistics'), flash: takeFlash(req, res),
      body: html`<h1>Market rate check</h1>
      <section class="card">
        <h2>${o.name}</h2>
        <dl class="kv">
          <dt>Current rate in portal</dt><dd>${fmt.money(r.current_rate_usd)} <span class="sub">${r.unit}</span></dd>
          <dt class="strong">Proposed rate</dt><dd class="strong">${r.rate_usd === null ? 'No usable figure found' : html`${fmt.money(r.rate_usd)} ${r.change_pct !== null ? html`<span class="${r.change_pct > 0 ? 'neg' : 'pos'}">${r.change_pct > 0 ? '+' : ''}${r.change_pct}%</span>` : ''}`} <span class="pill ${r.confidence === 'high' ? 's-selected' : r.confidence === 'low' ? 's-rejected' : 's-reviewing'}">${r.confidence} confidence</span></dd>
          ${r.low_usd !== null && r.low_usd !== undefined && r.high_usd !== null && r.high_usd !== undefined ? html`<dt>Range found</dt><dd>${fmt.money(r.low_usd)} – ${fmt.money(r.high_usd)}</dd>` : ''}
          <dt>Basis</dt><dd>${r.basis}${r.as_of ? ` · as of ${r.as_of}` : ''}${r.lane ? ` · ${r.lane}` : ''}</dd>
          ${r.includes_fees ? html`<dt>Includes</dt><dd>${r.includes_fees}</dd>` : ''}
        </dl>
        <p>${r.explanation}</p>
        ${r.warnings.length ? html`<div class="flash warn"><strong>Check before applying:</strong><ul class="plain">${r.warnings.map((w) => html`<li>${w}</li>`)}</ul></div>` : ''}
        ${r.sources.length ? html`<p><strong>Sources</strong></p><ul class="plain">${r.sources.filter((x) => safe(x.url)).map((x) => html`<li><a href="${x.url}" target="_blank" rel="noopener noreferrer">${x.title}</a> <span class="sub">${x.url}</span></li>`)}</ul>` : ''}
        ${r.rate_usd === null ? html`<div class="flash warn"><strong>No usable figure found.</strong> Index sites are often hidden from search. You can look it up yourself and type it into the Rate field on the Logistics page: <a href="https://www.drewry.co.uk/supply-chain-advisors/supply-chain-expertise/world-container-index-assessed-by-drewry" target="_blank" rel="noopener noreferrer">Drewry WCI</a> · <a href="https://fbx.freightos.com/" target="_blank" rel="noopener noreferrer">Freightos FBX</a> · <a href="https://www.sse.net.cn/" target="_blank" rel="noopener noreferrer">Shanghai Shipping Exchange (SCFI)</a>, or ask your Chinese forwarder for a quote. Read what the search found below.</div>` : ''}
        <details ${r.rate_usd === null ? raw('open') : ''}><summary>Research notes</summary><p class="muted" style="white-space:pre-wrap">${r.notes_text}</p></details>
        <div class="form-actions">
          ${r.rate_usd !== null && r.rate_usd > 0 ? html`<form method="post" action="/admin/logistics/${o.id}/apply-rate" class="inline-form">
            <label><span class="lbl">Rate to apply (USD, ${r.unit}): edit if your forwarder quoted differently</span><input name="rate" type="number" step="0.01" min="0.01" value="${r.rate_usd}" required></label>
            <input type="hidden" name="source" value="${(r.sources[0]?.title || r.basis || '').slice(0, 120)}">
            <input type="hidden" name="as_of" value="${r.as_of || ''}">
            <button class="btn">Confirm &amp; update rate</button></form>` : ''}
          <a class="btn ghost" href="/admin/logistics">Cancel: keep current rate</a>
        </div>
      </section>`,
    }));
  }));

  router.post('/admin/logistics/:id/apply-rate', G(async (req, res) => {
    const { fields } = await parseForm(req);
    const rate = num(fields.rate);
    const o = await db.get('logistics_options', req.params.id);
    if (!o) throw new HttpError(404, 'Option not found');
    if (rate === null || !(rate > 0) || rate > 100000) { flash(res, 'error', 'Enter a valid rate'); return res.redirect('/admin/logistics'); }
    const today = new Date().toISOString().slice(0, 10);
    const until = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const note = `Rate ${o.rate_usd} → ${rate} confirmed ${today} from market check (${String(fields.source || 'web').slice(0, 120)}${fields.as_of ? `, as of ${String(fields.as_of).slice(0, 40)}` : ''})`;
    await db.update('logistics_options', { id: o.id }, { rate_usd: rate, valid_until: until, notes: note });
    await require('./logistics-costs').logRate(db, o, { rate, from: 'market', note: String(fields.source || 'market check').slice(0, 120) });
    S.invalidate('ctx');
    flash(res, 'ok', `${o.name}: rate updated to ${rate} (valid until ${until}). Costs on all products now use it.`);
    res.redirect('/admin/logistics');
  }));

  // ── Pricing
  const chinaOrigin = (p) => { const o = String(p.country_of_origin || '').trim().toLowerCase(); return !o || ['china', 'cn', 'prc', "people's republic of china", '中国'].includes(o); };
  const needsDutyResearch = (p) => chinaOrigin(p) && !p.duty_ai_checked_at && [p.duty_rate_pct, p.duty_paid_pct, p.hts_declare_pct].every((v) => v === null || v === undefined) && !p.is_draft;   // a rate paid on a 7501 or a checked code counts as checked

  router.post('/admin/pricing/research-duty', AIG(async (req, res) => {
    needAi();
    const { items } = await S.loadAnalyzed(db);
    const todo = items.map((i) => i.product).filter(needsDutyResearch).slice(0, 6);
    let ok = 0; const failed = [];
    for (let i = 0; i < todo.length; i += 2) {
      await Promise.all(todo.slice(i, i + 2).map(async (p) => {
        try { const r = await Duty.researchDuty(p); await db.update('products', { id: p.id }, Duty.productPatch(r)); ok++; }
        catch (e) { console.error('Duty research failed for', p.id, e.message); failed.push(`${p.product_name || p.id}: ${e.message}`); }
      }));
    }
    flash(res, failed.length ? 'warn' : 'ok', `Duty & China tariff checked for ${ok} product(s).${failed.length ? ` Failed: ${failed.slice(0, 3).join(' | ')}` : ''} Review each result on the product page.`);
    res.redirect('/admin/pricing');
  }));

  router.get('/admin/pricing', G(async (req, res) => {
    const { ctx, items, suppliers } = await S.loadAnalyzed(db);
    const { ddSel } = require('./logistics-costs');
    const q = { sort: 'margin', ...req.query };
    const m = (v, d = 2) => fmt.money(v, 'USD', d);
    const pc = (v) => (v === null || v === undefined ? '—' : `${Math.round(Number(v) * 10) / 10}%`);
    // quick views (counted on the filtered list, so the tiles follow search / category / supplier)
    const below = ({ analysis: a }) => a.margin_pct !== null && a.margin_pct < a.pricing.target_margin_pct;
    const VIEWS = { below, noprice: ({ product: p, analysis: a }) => a.landed_cost !== null && !(Number(p.our_wholesale_usd) > 0), nocost: ({ analysis: a }) => a.landed_cost === null, duty: ({ product: p }) => needsDutyResearch(p) };
    const filtered = applyFilters(items, q);
    const view = VIEWS[q.view] ? q.view : '';
    const list = (view ? filtered.filter(VIEWS[view]) : filtered).slice(0, 300);
    const n = Object.fromEntries(Object.entries(VIEWS).map(([k, f]) => [k, filtered.filter(f).length]));
    const priced = filtered.filter(({ analysis: a }) => a.margin_pct !== null);
    const avgM = priced.length ? priced.reduce((t, { analysis: a }) => t + a.margin_pct, 0) / priced.length : null;
    const avgT = priced.length ? priced.reduce((t, { analysis: a }) => t + a.pricing.target_margin_pct, 0) / priced.length : null;
    const pendingResearch = items.filter(({ product: p }) => needsDutyResearch(p));
    const imgs = await S.imagesFor(db, list.map((i) => i.product.id)).catch(() => ({}));
    const urls = await db.storage.signedUrls(list.map((i) => imgs[i.product.id]?.[0]?.thumb_path).filter(Boolean)).catch(() => ({}));
    const qs = (patch) => { const u = new URLSearchParams(Object.entries({ ...q, ...patch }).filter(([k, v]) => v && !(k === 'sort' && v === 'margin'))); const t = u.toString(); return `/admin/pricing${t ? `?${t}` : ''}`; };
    const editable = (ST.current()?.role || 'admin') !== 'manager';   // managers see pricing read-only

    // ── cells
    const pic = (p) => { const src = urls[imgs[p.id]?.[0]?.thumb_path]; return src ? html`<span class="pr-pic" tabindex="0" data-popcard data-wide><img src="${src}" alt="" loading="lazy"><span class="or-pc-card pr-picc"><img src="${src}" alt="${p.product_name}"><b>${p.product_name}</b></span></span>` : html`<span class="pr-pic none" aria-hidden="true">${p.product_name ? String(p.product_name).trim()[0].toUpperCase() : '·'}</span>`; };
    const issues = (a) => (a.issues.length ? html`<span class="pr-iss" tabindex="0" data-popcard>⚠ ${a.issues.length}<span class="or-pc-card" data-wide><b>To fix</b>${a.issues.map((x) => html`<span>• ${x}</span>`)}</span></span>` : '');
    const factory = (p, a) => html`<span class="pr-cell" tabindex="0" data-popcard><b>${m(a.unit_price_usd)}</b><span class="sub">${a.incoterm}${p.moq ? ` · MOQ ${fmt.num(p.moq)}` : ''}</span>
      <span class="or-pc-card"><b>Factory price</b>
        <span class="pr-kv"><i>Quoted</i><em>${p.unit_price != null ? fmt.money(p.unit_price, a.currency) : '—'} ${a.incoterm}</em></span>
        ${a.currency !== 'USD' && a.unit_price_usd != null ? html`<span class="pr-kv"><i>In USD</i><em>${m(a.unit_price_usd)}</em></span>` : ''}
        <span class="pr-kv"><i>MOQ</i><em>${p.moq ? `${fmt.num(p.moq)} pcs${a.moq_cartons ? ` · ${fmt.num(a.moq_cartons)} ctns · ${a.moq_cbm} m³` : ''}` : '—'}</em></span>
        <span class="pr-kv"><i>Carton</i><em>${p.units_per_carton ? `${p.units_per_carton} pcs · ${a.carton_cbm ?? '—'} m³${p.carton_gw_kg ? ` · ${p.carton_gw_kg} kg` : ''}` : '—'}</em></span>
        ${p.quote_valid_until ? html`<span class="pr-kv"><i>Quote valid</i><em class="${String(p.quote_valid_until) < new Date().toISOString().slice(0, 10) ? 'neg' : ''}">${String(p.quote_valid_until).slice(0, 10)}</em></span>` : ''}</span></span>`;
    const SEG = [['price', 'Factory'], ['freight', 'Freight'], ['duty', 'Duty'], ['tariff', 'China tariff'], ['fees', 'MPF/HMF + ins.']];
    const parts = (x, a) => ({ price: a.unit_price_usd || 0, freight: x.freight_per_unit || 0, duty: x.duty_per_unit || 0, tariff: x.tariff_per_unit || 0, fees: (x.customs_fees_per_unit || 0) + (x.insurance_per_unit || 0) });
    const landed = (a) => {
      const x = a.primary; if (!x || a.landed_cost == null) return html`<span class="pr-cell"><span class="pr-na">Can't cost</span><span class="sub">${a.issues.find((i) => /^Missing|^No unit price|^Needs/.test(i)) || 'data missing'}</span></span>`;
      const pt = parts(x, a); const tot = a.landed_cost || 1;
      const ch = a.cheapest && a.cheapest.option_id !== x.option_id && a.cheapest.landed_cost < a.landed_cost * 0.99 ? a.cheapest : null;
      const opts = a.scenarios.filter((o) => o.landed_cost != null).sort((u, v) => u.landed_cost - v.landed_cost).slice(0, 5);
      return html`<span class="pr-cell" tabindex="0" data-popcard><b class="pr-big">${m(a.landed_cost, 3)}</b>
        <span class="pr-bar" aria-hidden="true">${SEG.map(([k]) => (pt[k] > 0 ? html`<i class="${`pb-${k}`}" style="${`width:${Math.max(2, (pt[k] / tot) * 100).toFixed(1)}%`}"></i>` : ''))}</span>
        <span class="sub">${x.mode_label || ''}${ch ? html` · <span class="pos">↓${m(a.landed_cost - ch.landed_cost, 3)} ${ch.mode_label}</span>` : ''}</span>
        <span class="or-pc-card pr-lc" data-wide><b>Landed cost per unit · ${x.mode_label || ''}</b>
          ${SEG.map(([k, l]) => html`<span class="pr-kv"><i><s class="${`pb-${k}`}"></s>${l}${k === 'duty' ? ` ${pc(a.base_duty_pct)}` : k === 'tariff' && a.tariff_pct ? ` ${pc(a.tariff_pct)}` : ''}</i><em>${m(pt[k], 3)}</em><u>${Math.round((pt[k] / tot) * 100)}%</u></span>`)}
          <span class="pr-kv tot"><i>Landed</i><em>${m(a.landed_cost, 3)}</em><u></u></span>
          ${x.units_per_container ? html`<span class="sub">${fmt.num(x.units_per_container)} pcs per container${x.containers > 1 ? ` · ${x.containers} containers` : ''}</span>` : x.shipment_cbm ? html`<span class="sub">${x.shipment_cbm} m³ shipment · ${fmt.num(x.shipment_qty)} pcs</span>` : ''}
          ${(x.notes || []).map((t) => html`<span class="sub">• ${t}</span>`)}
          ${opts.length > 1 ? html`<b class="pr-h2">Shipping options</b>${opts.map((o) => html`<span class="pr-kv ${o.option_id === x.option_id ? 'on' : ''}"><i>${o.mode_label}${o.option_id === x.option_id ? ' · used' : o === opts[0] ? ' · cheapest' : ''}</i><em>${m(o.landed_cost, 3)}</em><u>${o.option_id === x.option_id ? '' : `${o.landed_cost > a.landed_cost ? '+' : '−'}${m(Math.abs(o.landed_cost - a.landed_cost), 3)}`}</u></span>`)}<span class="sub">Change the option on the product page.</span>` : ''}
        </span></span>`;
    };
    const DSRC = { manual: ['Manual', 'ok'], 'HTS to declare': ['To declare', 'ok'], 'customs entry': ['Paid', 'ok'], 'AI / USITC': ['AI · USITC', ''], category: ['Category default', 'est'], default: ['Default', 'est'] };
    const duty = (p, a) => {
      const todo = needsDutyResearch(p); const [lab, cls] = todo ? ['To check', 'est'] : DSRC[a.duty_source] || [a.duty_source, ''];
      const hts = p.hts_declare_code || p.hts_verified_code || p.hs_code || '';
      const d = p.duty_ai_detail && typeof p.duty_ai_detail === 'object' ? p.duty_ai_detail : null;
      return html`<span class="pr-cell" tabindex="0" data-popcard><b>${pc(a.duty_pct)}</b><span class="${`pr-src ${cls}`}">${lab}</span>
        <span class="or-pc-card"><b>Duty ${pc(a.duty_pct)} of factory price</b>
          <span class="pr-kv"><i>HTS</i><em class="cu-mono">${hts || '—'}</em></span>
          <span class="pr-kv"><i>Base duty</i><em>${pc(a.base_duty_pct)}</em></span>
          <span class="pr-kv"><i>China tariffs</i><em>${a.tariff_pct ? `${pc(a.tariff_pct)}${a.blanket_tariff_pct ? ` (${pc(a.blanket_tariff_pct)} blanket)` : ''}` : a.duty_source === 'customs entry' || a.duty_source === 'manual' ? 'in the rate' : '0%'}</em></span>
          <span class="pr-kv"><i>Source</i><em>${a.duty_source === 'customs entry' ? `paid on entry ${p.duty_paid_entry || ''} ${p.duty_paid_at ? String(p.duty_paid_at).slice(0, 10) : ''}` : a.duty_source === 'AI / USITC' ? `AI · USITC ${p.duty_ai_checked_at ? String(p.duty_ai_checked_at).slice(0, 10) : ''}` : todo ? 'not researched yet — estimate' : a.duty_source}</em></span>
          ${d?.flags?.length ? html`<span class="sub">⚠ ${d.flags[0]}</span>` : ''}
          ${['category', 'default'].includes(a.duty_source) ? html`<span class="sub warn-text">An estimate — research it or add the rate from a 7501.</span>` : ''}
          <a href="${`/admin/products/${p.id}#duty`}">Duty details →</a></span></span>`;
    };
    const row = ({ product: p, analysis: a }) => {
      const tg = a.pricing.target_margin_pct; const sw = a.pricing.suggested_wholesale;
      return html`<tr data-pr data-landed="${a.landed_cost ?? ''}" data-target="${tg}">
      <td><div class="pr-prod">${pic(p)}<div><a href="${`/admin/products/${p.id}`}" class="pr-name">${p.product_name}</a> ${issues(a)}<div class="sub">${[p.supplier_name, p.supplier_sku, p.category].filter(Boolean).join(' · ')}</div></div></div></td>
      <td class="r">${factory(p, a)}</td>
      <td class="r">${landed(a)}</td>
      <td class="r">${duty(p, a)}</td>
      <td><div class="pr-in"><span class="pr-money"><i>$</i><input name="${`wh_${p.id}`}" type="number" step="0.01" min="0" value="${p.our_wholesale_usd ?? ''}" aria-label="${`Wholesale for ${p.product_name}`}" data-pr-wh ${editable ? '' : raw('disabled')}></span>${sw ? html`<button type="button" class="pr-sug" data-pr-sug="${sw}" title="${`Landed ÷ (1 − ${tg}% target)`}">sugg. ${m(sw)}</button>` : ''}</div></td>
      <td class="r"><span class="pr-mg" data-pr-mg>${a.margin_pct == null ? html`<span class="sub">—</span>` : html`<b class="${a.margin_pct >= tg ? 'ok' : a.margin_pct >= tg - 5 ? 'near' : 'bad'}">${pc(a.margin_pct)}</b>`}</span><span class="sub">target ${tg}%</span></td>
      <td><div class="pr-in"><span class="pr-money"><i>$</i><input name="${`rt_${p.id}`}" type="number" step="0.01" min="0" value="${p.our_retail_usd ?? ''}" aria-label="${`Retail for ${p.product_name}`}" data-pr-rt ${editable ? '' : raw('disabled')}></span><span class="sub" data-pr-rm>${a.pricing.retailer_margin_pct !== undefined ? `store margin ${pc(a.pricing.retailer_margin_pct)}` : ''}</span></div></td>
      <td>${statusPill(p.status)}</td></tr>`;
    };
    const tile = (k, big, label, cls = '', extra = '') => html`<a class="${`pr-kpi ${cls} ${view === k ? 'on' : ''}`}" href="${qs({ view: view === k ? '' : k })}"><b>${big}</b><span>${label}</span>${extra}</a>`;
    const SORTS = [['margin', 'Margin ↓'], ['landed', 'Landed ↑'], ['price', 'Factory price ↑'], ['newest', 'Newest'], ['score', 'Score ↓'], ['moq', 'MOQ ↑']];

    res.html(page({
      title: 'Pricing', nav: adminNav('pricing'), flash: takeFlash(req, res), wide: true,
      body: html`<div class="pr-head"><div><h1>Pricing</h1><p class="sub">Factory price → landed cost per unit → our wholesale → store retail. Hover a number for its breakdown.</p></div>
        <div class="pr-hacts"><span class="pr-how" tabindex="0" data-popcard>How it's worked out<span class="or-pc-card" data-wide><b>Landed cost</b><span>Factory price + freight (the product's shipping option, or the default) + duty + China tariffs + MPF/HMF + insurance, per unit.</span><b>Duty</b><span>First that exists: manual rate → HTS to declare → rate paid on the last 7501 → AI / USITC research → category default → default. A manual or paid rate already includes the China tariffs.</span><b>Suggested wholesale</b><span>Landed ÷ (1 − the category's target margin).</span></span></span>${dutyHelp()}</div></div>
      <div class="pr-kpis">
        ${tile('', fmt.num(filtered.length), 'products', '', html`<em>${priced.length} with a price</em>`)}
        <span class="pr-kpi plain"><b class="${avgM != null && avgT != null && avgM < avgT ? 'neg' : ''}">${avgM == null ? '—' : pc(avgM)}</b><span>average margin</span><em>${avgT != null ? `target ${pc(avgT)}` : 'no prices yet'}</em></span>
        ${tile('below', n.below, 'below target', n.below ? 'bad' : '')}
        ${tile('noprice', n.noprice, 'no wholesale yet', n.noprice ? 'warn' : '')}
        ${tile('nocost', n.nocost, "can't cost", n.nocost ? 'warn' : '', html`<em>missing carton or price</em>`)}
        ${tile('duty', n.duty, 'duty to check', n.duty ? 'warn' : '')}
        ${pendingResearch.length ? html`<form method="post" action="/admin/pricing/research-duty" class="pr-rsch" data-busy><button class="btn small">Research duty with AI</button><span class="sub">${Math.min(6, pendingResearch.length)} of ${pendingResearch.length} per run · USITC + Section 301</span></form>` : ''}
      </div>
      <form class="pr-filters" method="get" action="/admin/pricing" data-pr-filter>
        ${view ? html`<input type="hidden" name="view" value="${view}">` : ''}
        <span class="pr-search">${raw('<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>')}<input type="search" name="q" placeholder="Name, SKU, material, supplier" value="${q.q || ''}"></span>
        ${ddSel('category', q.category || '', [['', 'All categories'], ...ctx.categoryNames.map((c) => [c, c])], { cls: 'pr-dd' })}
        ${ddSel('supplier', q.supplier || '', [['', 'All suppliers'], ...suppliers.map((x) => [x.id, x.name]).sort((u, v) => String(u[1]).localeCompare(String(v[1])))], { cls: 'pr-dd' })}
        ${ddSel('store', q.store || '', [['', 'Any store'], ...F.STORES.map((x) => [x, x])], { cls: 'pr-dd' })}
        ${ddSel('status', q.status || '', [['', 'All statuses'], ...F.STATUSES.map((x) => [x, x])], { cls: 'pr-dd' })}
        <span class="pr-sort">Sort ${ddSel('sort', q.sort || 'margin', SORTS, { cls: 'pr-dd' })}</span>
        ${['q', 'category', 'supplier', 'store', 'status', 'view'].some((k) => q[k]) ? html`<a class="link small" href="/admin/pricing">Clear</a>` : ''}
        <noscript><button class="btn small">Apply</button></noscript>
      </form>
      <form method="post" action="/admin/pricing" data-pr-form><div class="table-wrap pr-wrap"><table class="list pr-tbl">
        <thead><tr><th>Product</th><th class="r">Factory</th><th class="r">Landed / unit</th><th class="r">Duty</th><th>Our wholesale</th><th class="r">Margin</th><th>Store retail</th><th>Status</th></tr></thead>
        <tbody>${list.length ? list.map(row) : html`<tr><td colspan="8" class="pr-empty">Nothing here${view ? html` — <a href="${qs({ view: '' })}">show all</a>` : ''}.</td></tr>`}</tbody></table></div>
        ${list.length === 300 ? html`<p class="sub">First 300 shown — narrow the filters to see the rest.</p>` : ''}
        <input type="hidden" name="ids" value="${list.map((i) => i.product.id).join(',')}">
        ${editable ? html`<div class="pr-save" data-pr-save><span class="sub" data-pr-count>Edit wholesale or retail, then save all at once.</span><button class="btn ghost small" name="fill" value="1" title="Empty wholesale prices get the suggested one">Fill empty with suggested</button><button class="btn">Save prices</button></div>` : ''}
      </form>
      <p class="pr-legend">${SEG.map(([k, l]) => html`<span><s class="${`pb-${k}`}"></s>${l}</span>`)}</p>`,
    }));
  }));

  router.post('/admin/pricing', G(async (req, res) => {
    const { fields } = await parseForm(req, { limitBytes: 2_000_000 });
    const ids = String(fields.ids || '').split(',').filter(Boolean);
    const { items } = await S.loadAnalyzed(db, { filters: { id: ['in', ids] }, archived: 'include' });
    let changed = 0;
    for (const { product: p, analysis: a } of items) {
      let wh = num(fields[`wh_${p.id}`]);
      const rt = num(fields[`rt_${p.id}`]);
      if (fields.fill && wh === null && a.pricing.suggested_wholesale) wh = a.pricing.suggested_wholesale;
      const cur = (v) => (v === null || v === undefined ? null : Number(v));
      if (wh !== cur(p.our_wholesale_usd) || rt !== cur(p.our_retail_usd)) {
        await db.update('products', { id: p.id }, { our_wholesale_usd: wh, our_retail_usd: rt });
        changed++;
      }
    }
    flash(res, 'ok', `${changed} product price(s) updated`);
    const back = req.headers.referer && req.headers.referer.includes('/admin/pricing') ? new URL(req.headers.referer).search : '';
    res.redirect(`/admin/pricing${back}`);
  }));

  // ── AI
  async function coverImages(ids) {
    const out = {};
    if (process.env.AI_INCLUDE_IMAGES === 'false') return out;
    const imgs = await S.imagesFor(db, ids);
    await Promise.all(ids.map(async (id) => {
      const t = imgs[id]?.[0]?.thumb_path;
      if (t) { try { out[id] = await db.storage.download(t); } catch { /* skip */ } }
    }));
    return out;
  }
  const namesOf = (items) => Object.fromEntries(items.map(({ product: p }) => [p.id, { name: p.product_name, supplier: p.supplier_name }]));
  async function save(kind, { title, productIds, category, run, names }) {
    const result = { ...run.result, _names: names };
    return db.insert('ai_analyses', {
      kind, title, product_ids: productIds, category: category || null, model: run.model, result,
      input_tokens: run.usage.input_tokens || null, output_tokens: run.usage.output_tokens || null,
    });
  }
  function needAi() { if (!AI.enabled()) throw new HttpError(400, 'AI is not configured. Add ANTHROPIC_API_KEY in Railway variables.'); }

  // ── Duty & HTS (USITC + AI); manual override and test mode live in admin.js / calc.js
  router.post('/admin/products/:id/duty/research', AIG(async (req, res) => {
    needAi();
    const { fields } = await parseForm(req);
    const p = await db.get('products', req.params.id);
    if (!p) throw new HttpError(404, 'Product not found');
    try {
      const r = await Duty.researchDuty(p, { hts: fields.hts });
      await db.update('products', { id: p.id }, Duty.productPatch(r));
      flash(res, r.total_pct === null ? 'warn' : 'ok', r.total_pct === null ? 'HTS found but no percentage rate could be read: enter the duty manually.' : `Duty researched: ${r.total_pct}% for ${r.hts_code}. Review the notes below.`);
    } catch (e) {
      console.error('Duty research failed:', e.message);
      flash(res, 'error', `Duty research failed: ${e.message}`);
    }
    res.redirect(`/admin/products/${p.id}#duty`);
  }));
  router.post('/admin/products/:id/duty/apply-override', G(async (req, res) => {
    const { fields } = await parseForm(req);
    const n = F.parseNumber(fields.duty);
    if (n === null || Number.isNaN(n) || n < 0 || n > 500) { flash(res, 'error', 'Enter a duty % between 0 and 500'); return res.redirect(`/admin/products/${req.params.id}#duty`); }
    await db.update('products', { id: req.params.id }, { duty_rate_pct: n });
    flash(res, 'ok', `Manual duty override set to ${n}%`);
    res.redirect(`/admin/products/${req.params.id}#duty`);
  }));
  router.post('/admin/products/:id/duty/clear-override', G(async (req, res) => {
    await db.update('products', { id: req.params.id }, { duty_rate_pct: null });
    flash(res, 'ok', 'Manual override cleared');
    res.redirect(`/admin/products/${req.params.id}#duty`);
  }));

  router.post('/admin/products/:id/ai-review', AIG(async (req, res) => {
    needAi();
    const { items, ctx } = await S.loadAnalyzed(db, { filters: { id: req.params.id }, archived: 'include' });
    const it = items[0];
    if (!it) throw new HttpError(404, 'Product not found');
    const imgs = await coverImages([it.product.id]);
    const run = await AI.reviewProduct({ product: it.product, analysis: it.analysis, supplierName: it.product.supplier_name, category: ctx.categories.find((c) => c.name === it.product.category), image: imgs[it.product.id] });
    await save('product_review', { title: `Review: ${it.product.product_name}`, productIds: [it.product.id], category: it.product.category, run, names: namesOf(items) });
    flash(res, 'ok', 'AI review ready (see AI analyses below)');
    res.redirect(`/admin/products/${it.product.id}`);
  }));

  router.post('/admin/products/:id/ai-similar', AIG(async (req, res) => {
    needAi();
    const { items } = await S.loadAnalyzed(db);
    const target = items.find((i) => i.product.id === req.params.id);
    if (!target) throw new HttpError(404, 'Product not found');
    const cands = AI.rankCandidates(target.product, items.map((i) => i.product), { limit: 12 });
    if (!cands.length) { flash(res, 'warn', 'No products from other suppliers look similar yet'); return res.redirect(`/admin/products/${target.product.id}`); }
    const candItems = cands.map((p) => items.find((i) => i.product.id === p.id));
    const imgs = await coverImages([target.product.id, ...cands.slice(0, 7).map((p) => p.id)]);
    const run = await AI.findSimilar({ target: target.product, targetAnalysis: target.analysis, candidates: candItems, images: imgs });
    await save('similar', { title: `Similar to: ${target.product.product_name}`, productIds: [target.product.id, ...(run.result.matches || []).map((m) => m.product_id).filter((id) => candItems.some((c) => c.product.id === id))], category: target.product.category, run, names: namesOf([target, ...candItems]) });
    flash(res, 'ok', `AI checked ${cands.length} candidates from other suppliers`);
    res.redirect(`/admin/products/${target.product.id}`);
  }));

  router.post('/admin/ai/compare', AIG(async (req, res) => {
    needAi();
    await parseForm(req, { limitBytes: 1_000_000 }).catch(() => null);
    const ids = String(req.query.ids || '').split(',').filter(Boolean).slice(0, 8);
    if (ids.length < 2) { flash(res, 'warn', 'Select 2–8 products to compare'); return res.redirect('/admin/products'); }
    const { items } = await S.loadAnalyzed(db, { filters: { id: ['in', ids] }, archived: 'include' });
    const imgs = await coverImages(ids);
    const run = await AI.compareProducts({ items, images: imgs });
    const an = await save('compare', { title: `Compare: ${items.map((i) => i.product.product_name).join(' vs ').slice(0, 200)}`, productIds: ids, run, names: namesOf(items) });
    res.redirect(`/admin/ai/${an.id}`);
  }));

  router.post('/admin/ai/category', AIG(async (req, res) => {
    needAi();
    const { fields } = await parseForm(req);
    const category = String(fields.category || '');
    const { items } = await S.loadAnalyzed(db, { filters: { category } });
    const pool = items.filter((i) => i.product.status !== 'Rejected').slice(0, 80);
    if (new Set(pool.map((i) => i.product.supplier_id)).size < 2) { flash(res, 'warn', 'Need products from at least 2 suppliers in this category'); return res.redirect('/admin/ai'); }
    const run = await AI.matchCategory({ category, items: pool });
    const ids = [...new Set((run.result.groups || []).flatMap((g) => g.product_ids))].filter((id) => pool.some((i) => i.product.id === id));
    const an = await save('category_match', { title: `Matches in ${category}`, productIds: ids, category, run, names: namesOf(pool) });
    res.redirect(`/admin/ai/${an.id}`);
  }));

  router.get('/admin/ai', G(async (req, res) => {
    const [ctx, analyses] = await Promise.all([S.getCtx(db), db.list('ai_analyses', { order: 'created_at.desc', limit: 100, select: 'id,kind,title,created_at,model,input_tokens,output_tokens' })]);
    res.html(page({
      title: 'AI', nav: adminNav('ai'), flash: takeFlash(req, res), wide: true,
      body: html`<h1>AI analysis</h1>
      ${AI.enabled() ? html`<p class="muted">Model: <code>${AI.model()}</code>. Calculations are done by the system; AI reviews, matches and explains. Verify HS codes and duty before acting.</p>`
        : html`<div class="flash warn">AI is off. Add <code>ANTHROPIC_API_KEY</code> (and optionally <code>ANTHROPIC_MODEL</code>) in Railway → Variables.</div>`}
      <div class="cols">
        <section class="card"><h2>Match products across suppliers</h2>
          <p>Groups the same or equivalent items from different factories in a category and explains the price spread.</p>
          <form method="post" action="/admin/ai/category" class="inline-form"><select name="category">${ctx.categoryNames.map((c) => html`<option>${c}</option>`)}</select><button class="btn" data-busy ${AI.enabled() ? '' : 'disabled'}>Run</button></form></section>
        <section class="card"><h2>Other AI tools</h2><ul>
          <li><b>AI review</b> and <b>Find similar</b>: on any product page.</li>
          <li><b>AI compare</b>: select 2–8 products in <a href="/admin/products">Products</a>.</li></ul></section>
      </div>
      <section class="card"><h2>History</h2>
        <table class="list compact"><thead><tr><th>When</th><th>Type</th><th>Title</th><th class="r">Tokens</th></tr></thead>
        <tbody>${analyses.map((a) => html`<tr><td>${fmt.date(a.created_at)}</td><td>${a.kind.replace('_', ' ')}</td><td><a href="/admin/ai/${a.id}">${a.title || a.kind}</a></td><td class="r">${fmt.num((a.input_tokens || 0) + (a.output_tokens || 0))}</td></tr>`)}</tbody></table></section>`,
    }));
  }));

  router.get('/admin/ai/:id', G(async (req, res) => {
    const an = await db.get('ai_analyses', req.params.id);
    if (!an) throw new HttpError(404, 'Analysis not found');
    res.html(page({ title: an.title || 'AI analysis', nav: adminNav('ai'), wide: true, body: html`<h1>${an.title || an.kind}</h1><p class="muted">${fmt.date(an.created_at)}</p><section class="card">${renderAnalysis(an)}</section>` }));
  }));

  // ── Settings
  router.get('/admin/settings', G(async (req, res) => {
    const [ctx, usageRows] = await Promise.all([S.getCtx(db), db.list('storage_usage', { limit: 1 })]);
    const s = ctx.settings;
    const usage = usageRows[0] || { image_count: 0, total_bytes: 0 };
    const avgPerImage = usage.image_count ? usage.total_bytes / usage.image_count : 300 * 1024;
    const capacity = Math.floor((config.storagePlanGb * 1024 ** 3) / avgPerImage);
    res.html(page({
      title: 'Settings', nav: adminNav('settings'), flash: takeFlash(req, res),
      body: html`<h1>Settings</h1>
      <form method="post" action="/admin/settings" class="card">
        <h2>Costing defaults</h2>
        <div class="grid">
          <label><span class="lbl">Default duty % (if category has none)</span><input name="default_duty_pct" type="number" step="0.01" min="0" value="${s.default_duty_pct}"></label>
          <label><span class="lbl">Default target margin %</span><input name="default_target_margin_pct" type="number" step="0.1" min="0" max="95" value="${s.default_target_margin_pct}"></label>
          <label><span class="lbl">Blanket extra tariff % on China-made goods</span><input name="china_extra_tariff_pct" type="number" step="0.01" min="0" max="500" value="${s.china_extra_tariff_pct ?? 0}"></label>
          <p class="sub" style="grid-column:1/-1;margin:0">Added to every China-made product's landed cost (country of origin China or blank), except products with a manual duty. Use it for measures that apply to all Chinese goods (check the current rate on cbp.gov or with your broker). If AI web research already counts the same measure, leave this at 0 to avoid double counting.</p>
          <label><span class="lbl">Cargo insurance % of goods value</span><input name="insurance_pct" type="number" step="0.01" min="0" value="${s.insurance_pct}"></label>
        </div>
        <h2>Exchange rates (1 unit → USD)</h2>
        <div class="grid">${Object.entries(s.fx_to_usd || {}).map(([c, r]) => html`<label><span class="lbl">${c}</span><input name="fx_${c}" type="number" step="any" min="0" value="${r}" ${c === 'USD' ? 'readonly' : ''}></label>`)}
          <label><span class="lbl">Add currency (code=rate)</span><input name="fx_new" placeholder="GBP=1.27"></label></div>
        <p class="muted">Update the rates when you finalise orders; quotes in other currencies are converted with them.</p>
        <div class="form-actions"><button class="btn">Save settings</button></div>
      </form>
      <section class="card" id="storage"><h2>Image storage</h2>
        <dl class="kv"><dt>Photos stored</dt><dd>${fmt.num(usage.image_count)}</dd><dt>Space used</dt><dd>${fmt.bytes(usage.total_bytes)} of ${config.storagePlanGb} GB plan</dd>
          <dt>Average per photo</dt><dd>${fmt.bytes(avgPerImage)} (full size + thumbnail)</dd><dt>Room for about</dt><dd>${fmt.num(capacity)} photos</dd></dl>
        <p class="muted">Uploads are converted to WebP (≤1600 px plus a 400 px thumbnail) and originals are discarded. Set <code>STORAGE_PLAN_GB</code> to match your Supabase plan (Free = 1, Pro = 100).</p>
      </section>`,
    }));
  }));

  router.post('/admin/settings', G(async (req, res) => {
    const { fields } = await parseForm(req);
    const ctx = await S.getCtx(db);
    const fx = { ...(ctx.settings.fx_to_usd || {}), USD: 1 };
    for (const c of Object.keys(fx)) { const v = num(fields[`fx_${c}`]); if (c !== 'USD' && v !== null && v > 0) fx[c] = v; }
    const m = String(fields.fx_new || '').match(/^\s*([A-Za-z]{3})\s*=\s*([\d.]+)\s*$/);
    if (m && Number(m[2]) > 0) fx[m[1].toUpperCase()] = Number(m[2]);
    await db.update('settings', { id: 1 }, {
      default_duty_pct: num(fields.default_duty_pct) ?? 0, default_target_margin_pct: Math.min(95, num(fields.default_target_margin_pct) ?? 40),
      insurance_pct: num(fields.insurance_pct) ?? 0,
      ...((num(fields.china_extra_tariff_pct) ?? 0) !== Number(ctx.settings.china_extra_tariff_pct ?? 0) ? { china_extra_tariff_pct: Math.min(500, num(fields.china_extra_tariff_pct) ?? 0) } : {}),
      fx_to_usd: fx, updated_at: new Date().toISOString(),
    });
    S.invalidate('ctx');
    flash(res, 'ok', 'Settings saved');
    res.redirect('/admin/settings');
  }));

  // ── CSV export
  router.get('/admin/export.csv', G(async (req, res) => {
    const { items } = await S.loadAnalyzed(db);
    const list = applyFilters(items, req.query);
    const cols = [
      ['Supplier', (p) => p.supplier_name], ...F.PRODUCT_FIELDS.map((f) => [f.csv, (p) => p[f.key]]),
      ['Status', (p) => p.status], ['Target Stores', (p) => p.target_stores], ['Score', (p) => p.score],
      ['Unit Price USD', (p, a) => a.unit_price_usd], ['Carton CBM', (p, a) => a.carton_cbm], ['Unit CBM', (p, a) => a.unit_cbm],
      ['Units/20GP', (p, a) => a.fits['20GP']?.units], ['Units/40GP', (p, a) => a.fits['40GP']?.units], ['Units/40HQ', (p, a) => a.fits['40HQ']?.units],
      ['Costing Option', (p, a) => a.primary?.name], ['Freight/Unit', (p, a) => a.primary?.freight_per_unit], ['Duty %', (p, a) => a.duty_pct],
      ['Landed Cost', (p, a) => a.landed_cost], ['Target Margin %', (p, a) => a.pricing.target_margin_pct], ['Suggested Wholesale', (p, a) => a.pricing.suggested_wholesale],
      ['Our Wholesale', (p) => p.our_wholesale_usd], ['Our Retail', (p) => p.our_retail_usd], ['Our Margin %', (p, a) => a.margin_pct],
      ['Issues', (p, a) => a.issues], ['Review Notes', (p) => p.review_notes], ['Created', (p) => p.created_at],
    ];
    const lines = [cols.map((c) => csvCell(c[0])).join(',')];
    for (const { product: p, analysis: a } of list) lines.push(cols.map((c) => csvCell(c[1](p, a))).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="lulyboo-products-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.end('﻿' + lines.join('\r\n'));
  }));
};
