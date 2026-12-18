'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const sharp = require('sharp');

const calc = require('../src/calc');
const { parseUpload, parseCsv } = require('../src/importer');
const { processImage } = require('../src/images');
const { createApp, buildConfig } = require('../src/server');
const { seedDb } = require('./memory-db');
const AI = require('../src/ai');
const A = require('../src/auth');

const FIX = path.join(__dirname, 'fixtures');
const PUB = path.join(__dirname, '..', 'public');

// ── Calculations ──────────────────────────────────────────────
test('container fit: 50×35×30 carton', () => {
  assert.equal(calc.cartonsFit({ l: 50, w: 35, h: 30 }, '20GP').cartons, 462);
  assert.equal(calc.cartonsFit({ l: 50, w: 35, h: 30 }, '40GP').cartons, 1008);
  const hq = calc.cartonsFit({ l: 50, w: 35, h: 30, gw: 10.6 }, '40HQ');
  assert.equal(hq.cartons, 1200);
  assert.equal(hq.limitedBy, 'dimensions');
});

test('container fit is capped by weight', () => {
  const f = calc.cartonsFit({ l: 30, w: 30, h: 30, gw: 40 }, '40HQ');
  assert.equal(f.limitedBy, 'weight');
  assert.equal(f.cartons, 500); // 20000 / 40
});

test('landed cost, CNY conversion, LCL and air', () => {
  const db = seedDb();
  const ctx = { settings: db.tables.settings[0], categories: db.tables.categories, options: db.tables.logistics_options };
  const p = { id: 'p', category: 'Infant/Toddler', currency: 'CNY', unit_price: 23, units_per_carton: 24, carton_l_cm: 50, carton_w_cm: 35, carton_h_cm: 30, carton_gw_kg: 10.6, moq: 1000, our_wholesale_usd: 7, certifications: 'CPSIA' };
  const a = calc.analyzeProduct(p, ctx);
  assert.equal(a.unit_price_usd, 3.22);
  assert.equal(a.primary.name, '40HQ FCL');
  assert.equal(a.primary.freight_per_unit, 0.184); // 5300 / 28800
  assert.equal(a.duty_pct, 7);
  assert.ok(Math.abs(a.landed_cost - 3.6543) < 0.0005);
  assert.equal(a.pricing.suggested_wholesale, 6.64);
  const lcl = a.scenarios.find((s) => s.mode === 'LCL');
  assert.equal(lcl.freight_per_unit, 0.8595);
  const air = a.scenarios.find((s) => s.mode === 'AIR');
  assert.equal(air.chargeable, 445.2);
  assert.deepEqual(a.issues, []);
});

test('DDP price excludes freight and duty; missing data flagged', () => {
  const db = seedDb();
  const ctx = { settings: db.tables.settings[0], categories: db.tables.categories, options: db.tables.logistics_options };
  const a = calc.analyzeProduct({ id: 'x', unit_price: 5, incoterm: 'DDP', units_per_carton: 10, carton_l_cm: 40, carton_w_cm: 40, carton_h_cm: 40, carton_gw_kg: 5 }, ctx);
  assert.equal(a.landed_cost, 5);
  const b = calc.analyzeProduct({ id: 'y', product_name: 'x' }, ctx);
  assert.equal(b.landed_cost, null);
  assert.ok(b.issues.includes('No unit price'));
  assert.ok(b.issues.includes('Missing carton dimensions'));
});

// ── Importers ─────────────────────────────────────────────────
test('imports the Lulyboo Excel template: header terms apply to every product row', () => {
  const r = parseUpload({ name: 'template_filled.xlsx', buffer: fs.readFileSync(path.join(FIX, 'template_filled.xlsx')) });
  assert.equal(r.products.length, 2);
  assert.equal(r.skipped, 2); // Chinese header row + example row
  assert.deepEqual(r.unknownColumns, []);
  const [a, b] = r.products.map((x) => x.row);
  assert.equal(r.products[0].rowNumber, 17);
  assert.equal(a.product_name, 'Rubber bath duck set');
  assert.equal(a.supplier_sku, 'MW-01');
  assert.equal(a.unit_price, 8.5);
  assert.equal(a.moq, 2000);
  assert.equal(a.carton_l_cm, 60); assert.equal(a.carton_gw_kg, 9.2);
  // From the "terms for all products" block, entered once
  for (const p of [a, b]) {
    assert.equal(p.currency, 'CNY'); assert.equal(p.incoterm, 'FOB'); assert.equal(p.fob_port, 'Shenzhen');
    assert.equal(p.payment_terms, '30% deposit, 70% before shipment'); assert.equal(p.quote_valid_until, '2026-12-31');
    assert.equal(p.country_of_origin, 'China'); assert.equal(p.sample_lead_days, 7);
  }
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].rowNumber, 19);
  assert.match(r.errors[0].messages[0], /Unit Price/);
});

test('imports a flat CSV (UTF-8 BOM), one product per row', () => {
  const csv = '\uFEFFProduct Name,Unit Price,Currency,MOQ (units)\r\nExample: thing,1,USD,1\r\nBib,"1,250.50",CNY,500\r\n';
  const r = parseUpload({ name: 't.csv', buffer: Buffer.from(csv, 'utf8') });
  assert.equal(r.skipped, 1);
  assert.equal(r.products.length, 1);
  assert.equal(r.products[0].row.unit_price, 1250.5);
  assert.equal(r.products[0].row.currency, 'CNY');
});

test('imports the Factory Quotation Request form, with terms and split cells', () => {
  const r = parseUpload({ name: 'q.xlsx', buffer: fs.readFileSync(path.join(FIX, 'factory_quotation_filled.xlsx')) });
  assert.equal(r.products.length, 2);
  assert.equal(r.errors.length, 1); // row 17 has only an item number
  assert.equal(r.errors[0].rowNumber, 17);
  assert.equal(r.products[0].rowNumber, 15);
  const [a, b] = r.products.map((x) => x.row);
  assert.equal(a.supplier_sku, 'NB-01');
  assert.equal(a.product_name, 'Muslin swaddle blanket 2-pack');
  assert.equal(a.unit_price, 3.15);
  assert.equal(a.carton_l_cm, 50); assert.equal(a.carton_h_cm, 30);
  assert.equal(a.carton_nw_kg, 9.6); assert.equal(a.carton_gw_kg, 10.6);
  assert.equal(a.currency, 'USD'); assert.equal(a.incoterm, 'FOB'); assert.equal(a.fob_port, 'Ningbo');
  assert.equal(a.moq, 1000); assert.equal(a.production_lead_days, 45); assert.equal(a.sample_lead_days, 7);
  assert.equal(a.quote_valid_until, '2026-12-31');
  assert.equal(a.supplier_qty_40hq, 28000);
  assert.equal(b.production_lead_days, 30); // row value beats header term
  assert.equal(b.carton_w_cm, 32); assert.equal(b.carton_gw_kg, 7);
});

test('csv parser handles quotes, commas and newlines', () => {
  const rows = parseCsv('a,b,c\n"x, y","multi\nline","q""uote"\n');
  assert.deepEqual(rows[1], ['x, y', 'multi\nline', 'q"uote']);
});

// ── Images ────────────────────────────────────────────────────
test('images are converted to WebP ≤1600px with a 400px thumbnail', async () => {
  const big = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#d9776a' } }).jpeg({ quality: 95 }).toBuffer();
  const out = await processImage(big);
  assert.equal(out.width, 1600);
  assert.equal(out.height, 1200);
  const meta = await sharp(out.thumb).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 400);
});

// ── HTTP end-to-end ───────────────────────────────────────────
process.env.EMAIL_DEV_LOG = 'true';
process.on('exit', () => {}); // keep console tidy
function startServer(db) {
  const config = { ...buildConfig({ ADMIN_PASSWORD: 'pw-test', SESSION_SECRET: 's', PORT: '0', SUPABASE_URL: 'https://x.supabase.co' }), publicUrl: 'http://test', showDevCodes: true };
  const server = http.createServer(createApp({ db, config }));
  return new Promise((resolve) => server.listen(0, () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}
async function req(base, method, p, { body, cookie, form } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let payload = body;
  if (form) { payload = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
  const res = await fetch(base + p, { method, headers, body: payload, redirect: 'manual' });
  return { status: res.status, location: res.headers.get('location'), cookies: res.headers.getSetCookie(), text: await res.text() };
}

test('end-to-end: admin creates supplier, supplier submits, admin reviews and analyses', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());

  // Admin pages require login
  assert.equal((await req(base, 'GET', '/admin')).status, 303);
  assert.equal((await req(base, 'POST', '/admin/login', { form: { password: 'wrong' } })).location, '/admin/login');
  const login = await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } });
  assert.equal(login.location, '/admin');
  const cookie = login.cookies.map((c) => c.split(';')[0]).join('; ');

  // Create supplier + invitation
  const created = await req(base, 'POST', '/admin/suppliers', { cookie, form: { invite_email: 'Lily@Example.com', crm_status: 'Quoting', send_email: '1' } });
  assert.equal(created.status, 303);
  const flashOf = (r) => { const c = r.cookies.find((x) => x.startsWith('lb_flash=')); return c ? decodeURIComponent(c.split(';')[0].slice(9)) : ''; };
  const link = flashOf(created).match(/http:\/\/test(\/s\/[\w-]+)/)[1];
  const supplierPage = await req(base, 'GET', created.location, { cookie: cookie + '; lb_flash=' + encodeURIComponent(flashOf(created)) });
  assert.match(supplierPage.text, /Email is not configured/);
  assert.match(supplierPage.text, /lily@example.com/);
  assert.equal(db.tables.supplier_users[0].email, 'lily@example.com');
  assert.ok(!JSON.stringify(db.tables).includes(link.split('/')[2]), 'invite token stored only as hash');
  assert.equal((await req(base, 'POST', '/admin/suppliers', { cookie, form: { invite_email: 'lily@example.com' } })).status, 303);
  assert.equal(db.tables.supplier_users.length, 1, 'duplicate email rejected');

  // Invite landing → email code
  assert.equal((await req(base, 'GET', '/s/not-a-valid-token-xxxxxxxx')).status, 404);
  const landing = await req(base, 'GET', link);
  assert.equal(landing.status, 200);
  assert.match(landing.text, /li•+@example\.com/);
  const sent = await req(base, 'POST', `${link}/send-code`, { form: {} });
  const code = flashOf(sent).match(/code (\d{6})/)[1];
  assert.equal(db.tables.auth_codes.length, 1);
  assert.notEqual(db.tables.auth_codes[0].code_hash, code);
  assert.equal((await req(base, 'POST', `${link}/send-code`, { form: {} })).status, 429, 'resend throttled');
  const wrong = await req(base, 'POST', `${link}/verify`, { form: { code: code === '000000' ? '111111' : '000000' } });
  assert.equal(wrong.location, `${link}?sent=1`);
  assert.equal(db.tables.auth_codes[0].attempts, 1);
  const ok = await req(base, 'POST', `${link}/verify`, { form: { code } });
  assert.equal(ok.location, '/register');
  const regCookie = ok.cookies.map((c) => c.split(';')[0]).join('; ');

  // Not signed in → /portal redirects to /login; register page needs verification
  assert.equal((await req(base, 'GET', '/portal')).location, '/login');
  assert.equal((await req(base, 'GET', '/register')).status, 403);
  const regPage = await req(base, 'GET', '/register', { cookie: regCookie });
  assert.match(regPage.text, /Company registration/);

  // Registration: validation, then success
  const bad = await req(base, 'POST', '/register', { cookie: regCookie, form: { name: 'Ningbo Happy Baby', user_name: 'Lily', password: 'short', password2: 'short' } });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /required/);
  const reg = await req(base, 'POST', '/register', { cookie: regCookie, form: {
    name: 'Ningbo Happy Baby', phone: '+86 138', address: 'Ningbo', country: 'China',
    user_name: 'Lily Chen', password: 'correct horse battery', password2: 'correct horse battery' } });
  assert.equal(reg.location, '/portal');
  let scookie = reg.cookies.filter((c) => c.startsWith('lb_sup=')).map((c) => c.split(';')[0]).join('; ');
  assert.ok(scookie);
  assert.equal(db.tables.suppliers[0].name, 'Ningbo Happy Baby');
  assert.equal(db.tables.suppliers[0].contact_name, 'Lily Chen');
  assert.equal(db.tables.suppliers[0].email, 'lily@example.com');
  assert.ok(db.tables.suppliers[0].registered_at);
  assert.equal(db.tables.supplier_users[0].status, 'active');
  assert.equal(db.tables.supplier_users[0].invite_token_hash, null);
  assert.match(db.tables.supplier_users[0].password_hash, /^scrypt\$/);
  assert.equal((await req(base, 'GET', link)).status, 404, 'invite link is single-use');

  // Sign in with email + password
  const badLogin = await req(base, 'POST', '/login', { form: { email: 'lily@example.com', password: 'nope-nope-nope' } });
  assert.match(badLogin.location, /^\/login/);
  const login2 = await req(base, 'POST', '/login', { form: { email: ' LILY@example.com ', password: 'correct horse battery' } });
  assert.equal(login2.location, '/portal');
  scookie = login2.cookies.filter((c) => c.startsWith('lb_sup=')).map((c) => c.split(';')[0]).join('; ');
  const dash = await req(base, 'GET', '/portal', { cookie: scookie });
  assert.equal(dash.status, 200);
  assert.match(dash.text, /Ningbo Happy Baby/);

  // Supplier submits a product with a photo (multipart)
  const photo = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: '#88aacc' } }).jpeg().toBuffer();
  const fd = new FormData();
  Object.entries({ product_name: 'Muslin swaddle 2-pack', category: 'Infant/Toddler', currency: 'USD', unit_price: '3.20', incoterm: 'FOB', moq: '1000', units_per_carton: '24', carton_l_cm: '50', carton_w_cm: '35', carton_h_cm: '30', carton_gw_kg: '10.6', certifications: 'CPSIA' })
    .forEach(([k, v]) => fd.append(k, v));
  fd.append('images', new Blob([photo], { type: 'image/jpeg' }), 'photo.jpg');
  const sub = await fetch(`${base}/portal/products`, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie: scookie } });
  assert.equal(sub.status, 303);
  assert.equal(db.tables.products.length, 1);
  assert.equal(db.tables.product_images.length, 1);
  assert.equal(db.files.size, 2);
  const pid = db.tables.products[0].id;

  // Supplier cannot see review fields; can view own product
  const own = await req(base, 'GET', `/portal/products/${pid}`, { cookie: scookie });
  assert.equal(own.status, 200);
  assert.doesNotMatch(own.text, /our_wholesale|review_notes/);

  // Supplier bulk upload (factory quotation form), shown as a drag-and-drop / paste box
  const bulkPage = await req(base, 'GET', '/portal/import', { cookie: scookie });
  assert.equal(bulkPage.status, 200);
  assert.match(bulkPage.text, /data-filedrop/); assert.match(bulkPage.text, /accept="\.xlsx,\.csv,text\/csv"/);
  const fd2 = new FormData();
  fd2.append('file', new Blob([fs.readFileSync(path.join(FIX, 'factory_quotation_filled.xlsx'))]), 'quote.xlsx');
  const imp = await fetch(`${base}/portal/import`, { method: 'POST', body: fd2, headers: { cookie: scookie } });
  const review = await imp.text();
  assert.match(review, /Review before importing/);
  assert.equal(db.tables.products.length, 1); // nothing is saved until the supplier approves
  const rvToken = /name="token" value="([a-f0-9]{24})"/.exec(review)[1];
  const rvRows = [...review.matchAll(/name="use_(\d+)"/g)].map((x) => x[1]);
  assert.equal(rvRows.length, 2);
  const rvForm = new URLSearchParams({ token: rvToken }); rvRows.forEach((rn) => rvForm.append(`use_${rn}`, '1'));
  const approved = await req(base, 'POST', '/portal/import/confirm', { cookie: scookie, form: rvForm });
  assert.match(approved.text, /<strong>2<\/strong> products added/);
  assert.equal(db.tables.products.length, 3);

  // Isolation: another supplier's user cannot read or change these products
  const s2 = await db.insert('suppliers', { name: 'Other Factory', registered_at: new Date().toISOString() });
  await db.insert('supplier_users', { supplier_id: s2.id, email: 'other@example.com', status: 'active', password_hash: await A.hashPassword('other-password-123') });
  const l2 = await req(base, 'POST', '/login', { form: { email: 'other@example.com', password: 'other-password-123' } });
  const c2 = l2.cookies.filter((c) => c.startsWith('lb_sup=')).map((c) => c.split(';')[0]).join('; ');
  assert.equal((await req(base, 'GET', `/portal/products/${pid}`, { cookie: c2 })).status, 404);
  assert.equal((await req(base, 'POST', `/portal/products/${pid}/delete`, { cookie: c2, form: {} })).status, 404);
  assert.doesNotMatch((await req(base, 'GET', '/portal', { cookie: c2 })).text, /Muslin swaddle/);
  assert.equal(db.tables.products.length, 3);

  // Cross-site form posts are blocked
  const csrf = await fetch(`${base}/portal/products/${pid}/delete`, { method: 'POST', headers: { cookie: scookie, origin: 'https://evil.example' }, redirect: 'manual' });
  assert.equal(csrf.status, 403);

  // Forgot password → code → new password; old sessions end
  const fg = await req(base, 'POST', '/forgot', { form: { email: 'lily@example.com' } });
  const rcode = flashOf(fg).match(/code (\d{6})/)[1];
  const rcookie = fg.cookies.filter((c) => c.startsWith('lb_rst=')).map((c) => c.split(';')[0]).join('; ');
  const rs = await req(base, 'POST', '/reset', { cookie: rcookie, form: { code: rcode, password: 'brand new password 1', password2: 'brand new password 1' } });
  assert.equal(rs.location, '/portal');
  assert.equal((await req(base, 'GET', '/portal', { cookie: scookie })).location, '/login', 'old session ended');
  scookie = rs.cookies.filter((c) => c.startsWith('lb_sup=')).map((c) => c.split(';')[0]).join('; ');
  assert.equal((await req(base, 'GET', '/portal', { cookie: scookie })).status, 200);
  const unknown = await req(base, 'POST', '/forgot', { form: { email: 'nobody@example.com' } });
  assert.equal(unknown.location, '/reset', 'same response for unknown email');

  // Another supplier's product for compare/similar
  const other = await db.insert('suppliers', { name: 'Shenzhen Soft Goods' });
  await db.insert('products', { supplier_id: other.id, product_name: 'Organic muslin swaddle blanket 2 pack', category: 'Infant/Toddler', unit_price: 2.9, currency: 'USD', units_per_carton: 30, carton_l_cm: 55, carton_w_cm: 38, carton_h_cm: 32, carton_gw_kg: 12, moq: 2000 });

  // Admin pages render
  for (const p of ['/admin', '/admin/products', '/admin/products?sort=landed&category=Infant%2FToddler', `/admin/products/${pid}`, '/admin/suppliers', `/admin/suppliers/${db.tables.suppliers[0].id}`,
    '/admin/categories', '/admin/logistics', '/admin/logistics?l=50&w=35&h=30&gw=10.6&upc=24&qty=1000&price=3.2', '/admin/pricing', '/admin/ai', '/admin/settings',
    `/admin/compare?ids=${db.tables.products.map((p) => p.id).join(',')}`]) {
    const r = await req(base, 'GET', p, { cookie });
    assert.equal(r.status, 200, `${p} → ${r.status} ${r.text.slice(0, 300)}`);
  }
  const detail = await req(base, 'GET', `/admin/products/${pid}`, { cookie });
  assert.match(detail.text, /Landed cost/);
  assert.match(detail.text, /1,200 cartons/);
  const logi = await req(base, 'GET', '/admin/logistics?l=50&w=35&h=30&gw=10.6&upc=24&qty=1000&price=3.2', { cookie });
  assert.match(logi.text, /28,800 units/);

  // Review + pricing + status
  await req(base, 'POST', `/admin/products/${pid}/review`, { cookie, form: { status: 'Shortlisted', score: '4', our_wholesale_usd: '7.5', our_retail_usd: '16.99', target_stores: 'Ross', review_notes: 'Good' } });
  assert.equal(db.tables.products.find((p) => p.id === pid).status, 'Shortlisted');
  assert.deepEqual(db.tables.products.find((p) => p.id === pid).target_stores, ['Ross']);
  await req(base, 'POST', '/admin/pricing', { cookie, form: { ids: pid, [`wh_${pid}`]: '8', [`rt_${pid}`]: '17.99' } });
  assert.equal(db.tables.products.find((p) => p.id === pid).our_wholesale_usd, 8);

  // Locked once selected: supplier cannot edit
  await req(base, 'POST', '/admin/products/bulk', { cookie, form: { ids: pid, action: 'status', status: 'Selected' } });
  assert.equal((await req(base, 'POST', `/portal/products/${pid}/delete`, { cookie: scookie, form: {} })).status, 403);

  // CRM activity + follow-up appears on dashboard
  const sid = db.tables.suppliers[0].id;
  await req(base, 'POST', `/admin/supplier-users/${db.tables.supplier_users[0].id}/toggle`, { cookie, form: {} });
  assert.equal((await req(base, 'GET', '/portal', { cookie: scookie })).location, '/login', 'disabled user signed out');
  await req(base, 'POST', `/admin/suppliers/${sid}/activities`, { cookie, form: { type: 'Call', summary: 'Asked for CPC', follow_up_date: '2020-01-01' } });
  const dashboard = await req(base, 'GET', '/admin', { cookie });
  assert.match(dashboard.text, /Asked for CPC/);

  // Categories/logistics/settings save
  const catId = db.tables.categories[0].id;
  await req(base, 'POST', '/admin/categories', { cookie, form: { [`name_${catId}`]: 'Infant/Toddler', [`duty_${catId}`]: '6.5', [`margin_${catId}`]: '50', [`sort_${catId}`]: '1', name_new: 'Home', margin_new: '40' } });
  assert.equal(db.tables.categories.find((c) => c.id === catId).default_duty_pct, 6.5);
  assert.ok(db.tables.categories.some((c) => c.name === 'Home'));
  await req(base, 'POST', '/admin/settings', { cookie, form: { default_duty_pct: '0', default_target_margin_pct: '40', insurance_pct: '0.3', fx_CNY: '0.139', fx_new: 'GBP=1.27' } });
  assert.equal(db.tables.settings[0].fx_to_usd.GBP, 1.27);

  // Export
  const csv = await req(base, 'GET', '/admin/export.csv', { cookie });
  assert.match(csv.text, /Landed Cost/);
  assert.equal(csv.text.trim().split('\r\n').length, 5);

  // AI disabled → friendly error
  delete process.env.ANTHROPIC_API_KEY;
  const ai = await req(base, 'POST', `/admin/products/${pid}/ai-review`, { cookie, form: {} });
  assert.equal(ai.status, 400);

  // Similar-candidate ranking finds the other supplier's swaddle
  const cands = AI.rankCandidates(db.tables.products.find((p) => p.id === pid), db.tables.products);
  assert.equal(cands[0].supplier_id, other.id);

  // Blocking a supplier signs out all its users
  await req(base, 'POST', `/admin/suppliers/${s2.id}/toggle`, { cookie, form: {} });
  assert.equal((await req(base, 'GET', '/portal', { cookie: c2 })).location, '/login');
});

test('AI calls use forced tool output and are stored (mocked Claude API)', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const realFetch = global.fetch;
  let sent;
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.anthropic.com')) {
      sent = JSON.parse(opts.body);
      return new Response(JSON.stringify({ model: 'claude-test', usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'tool_use', name: sent.tool_choice.name, input: { verdict: 'Strong', summary: 'Good value', data_issues: [], pricing: { rationale: 'ok' }, risks: ['CPC needed'], questions_for_factory: ['CPC?'] } }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  process.env.ANTHROPIC_API_KEY = 'test';
  const s = await db.insert('suppliers', { name: 'A' });
  const p = await db.insert('products', { supplier_id: s.id, product_name: 'Bib', unit_price: 1, units_per_carton: 50, carton_l_cm: 45, carton_w_cm: 32, carton_h_cm: 28, carton_gw_kg: 7 });
  const login = await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } });
  const cookie = login.cookies.map((c) => c.split(';')[0]).join('; ');
  const r = await req(base, 'POST', `/admin/products/${p.id}/ai-review`, { cookie, form: {} });
  assert.equal(r.status, 303);
  assert.equal(sent.tool_choice.name, 'product_review');
  assert.match(JSON.stringify(sent.messages), /landed_cost/);
  assert.equal(db.tables.ai_analyses.length, 1);
  const page = await req(base, 'GET', `/admin/products/${p.id}`, { cookie });
  assert.match(page.text, /Good value/);
  assert.match(page.text, /CPC needed/);
});

test('AI helpers on the wizard are gated when AI is off', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const fs_ = require('node:fs');
  const src = fs_.readFileSync(path.join(__dirname, '../src/routes/supplier.js'), 'utf8');
  assert.match(src, /\/portal\/ai\/:what/);
  assert.equal(AI.enabled(), false);
});

// ── Photos embedded in the bulk template ──────────────────────
for (const kind of ['floating', 'incell', 'wps']) {
  test(`bulk template: ${kind} pictures are matched to their product rows`, async () => {
    const { runImport } = require('../src/routes/supplier');
    const buffer = fs.readFileSync(path.join(FIX, `template_photos_${kind}.xlsx`));
    const parsed = parseUpload({ name: 'x.xlsx', buffer });
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.products.length, 3);
    assert.equal(parsed.photosFound, kind === 'floating' ? 3 : 2);
    const byName = Object.fromEntries(parsed.products.map((p) => [p.row.product_name, (p.images || []).length]));
    assert.equal(byName['Silicone bib'], 1);
    assert.equal(byName['Pet bowl'], kind === 'floating' ? 2 : 1);
    assert.equal(byName['No photo item'], 0);
    assert.deepEqual(parsed.unknownColumns, []);

    const db = seedDb();
    const sid = (await db.insert('suppliers', { name: 'Test Factory' })).id;
    const before = (db.tables.product_images ||= []).length;
    const res = await runImport(db, { name: 'x.xlsx', buffer }, sid);
    assert.equal(res.inserted, 3);
    assert.equal(res.photos, kind === 'floating' ? 3 : 2);
    assert.equal(db.tables.product_images.length - before, res.photos);
    const bib = db.tables.products.find((p) => p.product_name === 'Silicone bib');
    assert.equal(db.tables.product_images.filter((i) => i.product_id === bib.id).length, 1);
  });
}

// ── HTS / duty ────────────────────────────────────────────────
const Duty = require('../src/duty');

test('parseGeneralRate reads free, percent and mixed rates', () => {
  assert.equal(Duty.parseGeneralRate('Free').ad_valorem, 0);
  assert.equal(Duty.parseGeneralRate('3.4%').ad_valorem, 3.4);
  const mixed = Duty.parseGeneralRate('6.8¢/kg + 10%');
  assert.equal(mixed.ad_valorem, 10);
  assert.equal(mixed.specific, true);
  assert.equal(Duty.parseGeneralRate('').ad_valorem, null);
});

test('calc duty precedence: manual > AI > category > default', () => {
  const db = seedDb();
  const ctx = { settings: db.tables.settings[0], categories: db.tables.categories, options: db.tables.logistics_options };
  const base = { id: 'd', category: 'Infant/Toddler', unit_price: 5, units_per_carton: 24, carton_l_cm: 50, carton_w_cm: 35, carton_h_cm: 30, carton_gw_kg: 10 };
  assert.equal(calc.analyzeProduct(base, ctx).duty_pct, 7);
  assert.equal(calc.analyzeProduct({ ...base, duty_ai_pct: 12.5 }, ctx).duty_pct, 12.5);
  const m = calc.analyzeProduct({ ...base, duty_ai_pct: 12.5, duty_rate_pct: 3 }, ctx);
  assert.equal(m.duty_pct, 3);
  assert.equal(m.duty_source, 'manual');
});

function mockDutyFetch(t, usitcRows) {
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://hts.usitc.gov')) return new Response(JSON.stringify(usitcRows), { status: 200 });
    if (u.startsWith('https://api.anthropic.com')) {
      const name = JSON.parse(opts.body).tool_choice.name;
      const input = name === 'record_duty'
        ? { hts_code: '3924.10.40', hts_description: 'Tableware', confidence: 'high', summary: 'ok', classification_note: 'n',
            additional: [
              { label: 'Section 301', heading: '9903.88.03', rate_pct: 25, applies: true, basis: 'usitc_data' },
              { label: 'Mystery tariff', rate_pct: 10, applies: true, basis: 'general_knowledge' },
            ], review_flags: [] }
        : { codes: ['392410'] };
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name, input }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; Duty._cache.clear(); });
  process.env.ANTHROPIC_API_KEY = 'test';
  Duty._cache.clear();
}
const ROWS = [{ htsno: '3924.10.40', description: 'Other tableware', general: '3.4%', footnotes: [{ value: 'See 9903.88.03.' }] }];

test('researchDuty: base from USITC row, only confirmed additions counted', async (t) => {
  mockDutyFetch(t, ROWS);
  const r = await Duty.researchDuty({ product_name: 'Bib', hs_code: '3924.10', country_of_origin: 'China' });
  assert.equal(r.base_rate_pct, 3.4);
  assert.equal(r.additional_pct, 25);
  assert.equal(r.total_pct, 28.4);
  assert.ok(r.review_flags.some((f) => /Mystery tariff/.test(f)));
  assert.equal(Duty.productPatch(r).duty_ai_pct, 28.4);
});

test('admin: research duty, test mode, apply and clear manual override', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  mockDutyFetch(t, ROWS);
  const s = await db.insert('suppliers', { name: 'A' });
  const p = await db.insert('products', { supplier_id: s.id, product_name: 'Bib', hs_code: '3924.10', unit_price: 1, units_per_carton: 50, carton_l_cm: 45, carton_w_cm: 32, carton_h_cm: 28, carton_gw_kg: 7 });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const r = await req(base, 'POST', `/admin/products/${p.id}/duty/research`, { cookie, form: {} });
  assert.equal(r.status, 303);
  let row = db.tables.products.find((x) => x.id === p.id);
  assert.equal(Number(row.duty_ai_pct), 28.4);
  assert.equal(row.hts_verified_code, '3924.10.40');
  const test1 = await req(base, 'GET', `/admin/products/${p.id}?test_duty=5`, { cookie });
  assert.equal(test1.status, 200);
  assert.match(test1.text, /TEST/);
  assert.equal(Number(db.tables.products.find((x) => x.id === p.id).duty_rate_pct ?? 0), 0);
  await req(base, 'POST', `/admin/products/${p.id}/duty/apply-override`, { cookie, form: { duty: '5' } });
  assert.equal(Number(db.tables.products.find((x) => x.id === p.id).duty_rate_pct), 5);
  await req(base, 'POST', `/admin/products/${p.id}/duty/clear-override`, { cookie, form: {} });
  assert.equal(db.tables.products.find((x) => x.id === p.id).duty_rate_pct, null);
});

test('landed cost adds the China tariff from AI/USITC research as its own line', () => {
  const db = seedDb();
  const ctx = { settings: db.tables.settings[0], categories: db.tables.categories, options: db.tables.logistics_options };
  const base = { id: 't', category: 'Infant/Toddler', unit_price: 10, units_per_carton: 24, carton_l_cm: 50, carton_w_cm: 35, carton_h_cm: 30, carton_gw_kg: 10 };
  const plain = calc.analyzeProduct({ ...base, duty_ai_pct: 3.4, duty_ai_detail: { additional_pct: 0 } }, ctx);
  const withTariff = calc.analyzeProduct({ ...base, duty_ai_pct: 28.4, duty_ai_detail: { base_rate_pct: 3.4, additional_pct: 25 } }, ctx);
  assert.equal(withTariff.tariff_pct, 25);
  assert.equal(withTariff.base_duty_pct, 3.4);
  assert.equal(withTariff.primary.tariff_per_unit, 2.5);
  assert.equal(withTariff.primary.duty_per_unit, 0.34);
  assert.ok(Math.abs(withTariff.landed_cost - plain.landed_cost - 2.5) < 0.001);
  const manual = calc.analyzeProduct({ ...base, duty_rate_pct: 3.4, duty_ai_pct: 28.4, duty_ai_detail: { additional_pct: 25 } }, ctx);
  assert.equal(manual.tariff_pct, 0); // manual override is all-in
});

test('pricing page: bulk-research China products shows the tariff column', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  mockDutyFetch(t, ROWS);
  const s = await db.insert('suppliers', { name: 'A' });
  const p = await db.insert('products', { supplier_id: s.id, product_name: 'Bib', hs_code: '3924.10', country_of_origin: 'China', is_draft: false, unit_price: 1, units_per_carton: 50, carton_l_cm: 45, carton_w_cm: 32, carton_h_cm: 28, carton_gw_kg: 7 });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  let page = await req(base, 'GET', '/admin/pricing', { cookie });
  assert.match(page.text, /To check/); assert.match(page.text, /Research duty with AI/); assert.match(page.text, /1 of 1 per run/);
  assert.match(page.text, /<b>1<\/b><span>duty to check<\/span>/);
  const r = await req(base, 'POST', '/admin/pricing/research-duty', { cookie, form: {} });
  assert.equal(r.status, 303);
  assert.equal(Number(db.tables.products.find((x) => x.id === p.id).duty_ai_pct), 28.4);
  page = await req(base, 'GET', '/admin/pricing', { cookie });
  assert.doesNotMatch(page.text, /To check|Research duty with AI/);
  assert.match(page.text, /25%/); assert.match(page.text, /AI · USITC/); assert.match(page.text, /Landed cost per unit/);
  // quick views and the paid-on-a-7501 rate
  await db.update('products', { id: p.id }, { duty_ai_checked_at: null, duty_ai_pct: null, duty_paid_pct: 12.5, duty_paid_at: '2026-11-21', duty_paid_entry: '9T2-1' });
  page = await req(base, 'GET', '/admin/pricing', { cookie });
  assert.match(page.text, />Paid</); assert.doesNotMatch(page.text, /To check/);
  assert.match((await req(base, 'GET', '/admin/pricing?view=noprice', { cookie })).text, /Bib/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/pricing?view=below', { cookie })).text, /Bib/);
});

test('Products page: AI compare button forwards selected products to the AI compare route', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const s = await db.insert('suppliers', { name: 'A' });
  const a = await db.insert('products', { supplier_id: s.id, product_name: 'A', is_draft: false });
  const b = await db.insert('products', { supplier_id: s.id, product_name: 'B', is_draft: false });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const r = await req(base, 'POST', '/admin/products/bulk', { cookie, form: new URLSearchParams([['action', 'ai_compare'], ['ids', a.id], ['ids', b.id]]) });
  assert.equal(r.status, 307);
  assert.equal(r.location, `/admin/ai/compare?ids=${a.id},${b.id}`);
});

test('blanket China tariff from Settings is added to landed cost, except on manual duty or non-China origin', async (t) => {
  const db = seedDb();
  const ctx = { settings: { ...db.tables.settings[0], china_extra_tariff_pct: 10 }, categories: db.tables.categories, options: db.tables.logistics_options };
  const base = { id: 'b', category: 'Infant/Toddler', unit_price: 10, units_per_carton: 24, carton_l_cm: 50, carton_w_cm: 35, carton_h_cm: 30, carton_gw_kg: 10 };
  const china = calc.analyzeProduct({ ...base, country_of_origin: 'China' }, ctx);
  assert.equal(china.tariff_pct, 10); assert.equal(china.blanket_tariff_pct, 10);
  assert.equal(china.duty_pct, 17); // 7% category + 10% blanket
  assert.equal(china.primary.tariff_per_unit, 1);
  assert.equal(calc.analyzeProduct({ ...base, country_of_origin: 'Vietnam' }, ctx).tariff_pct, 0);
  assert.equal(calc.analyzeProduct({ ...base, country_of_origin: 'China', duty_rate_pct: 5 }, ctx).duty_pct, 5);
  const ai = calc.analyzeProduct({ ...base, duty_ai_pct: 28.4, duty_ai_detail: { additional_pct: 25 } }, ctx);
  assert.equal(ai.tariff_pct, 35); assert.equal(ai.base_duty_pct, 3.4); assert.equal(ai.duty_pct, 38.4);
});

test('Settings page saves the blanket China tariff', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  assert.match((await req(base, 'GET', '/admin/settings', { cookie })).text, /Blanket extra tariff/);
  await req(base, 'POST', '/admin/settings', { cookie, form: { default_duty_pct: '0', default_target_margin_pct: '40', insurance_pct: '0.3', china_extra_tariff_pct: '7.5' } });
  assert.equal(Number(db.tables.settings[0].china_extra_tariff_pct), 7.5);
});

test('logistics: Check market rate proposes, and only a confirmation changes the rate', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.anthropic.com')) {
      const body = JSON.parse(opts.body);
      if (body.tools?.[0]?.type === 'web_search_20250305') {
        return new Response(JSON.stringify({ model: 'm', stop_reason: 'end_turn', content: [
          { type: 'web_search_tool_result', content: [{ url: 'https://example.com/wci', title: 'Drewry WCI' }] },
          { type: 'text', text: 'Shanghai to Los Angeles: $2,450 per 40ft as of 2026-10-08 (Drewry WCI), ocean freight only.' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'propose_rate', input: { rate_usd: 2450, basis: 'index', as_of: '2026-10-08', confidence: 'medium', explanation: 'Drewry WCI Shanghai-LA.', includes_fees: 'ocean only' } }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  process.env.ANTHROPIC_API_KEY = 'test';
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const opt = db.tables.logistics_options.find((o) => o.mode === 'FCL_40HQ');
  const before = Number(opt.rate_usd);
  const r = await req(base, 'POST', `/admin/logistics/${opt.id}/check-rate`, { cookie, form: {} });
  assert.equal(r.status, 200);
  assert.match(r.text, /2,450|2450/);
  assert.match(r.text, /Drewry WCI/);
  assert.equal(Number(db.tables.logistics_options.find((o) => o.id === opt.id).rate_usd), before); // nothing saved yet
  const ok = await req(base, 'POST', `/admin/logistics/${opt.id}/apply-rate`, { cookie, form: { rate: '2450', source: 'Drewry WCI', as_of: '2026-10-08' } });
  assert.equal(ok.status, 303);
  const after = db.tables.logistics_options.find((o) => o.id === opt.id);
  assert.equal(Number(after.rate_usd), 2450);
  assert.match(after.notes, /Drewry WCI/);
  assert.ok(after.valid_until);
  const bad = await req(base, 'POST', `/admin/logistics/${opt.id}/apply-rate`, { cookie, form: { rate: '-5' } });
  assert.equal(Number(db.tables.logistics_options.find((o) => o.id === opt.id).rate_usd), 2450);
});

test('logistics: when no rate is found, the page says so, retries once and offers no apply button', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const realFetch = global.fetch;
  let searches = 0;
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.anthropic.com')) {
      const body = JSON.parse(opts.body);
      if (body.tools?.[0]?.type === 'web_search_20250305') { searches++; return new Response(JSON.stringify({ model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text: 'No figures found.' }] }), { status: 200 }); }
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'propose_rate', input: { rate_usd: null, basis: 'not_found', confidence: 'low', explanation: 'Nothing found.' } }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  process.env.ANTHROPIC_API_KEY = 'test';
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const opt = db.tables.logistics_options.find((o) => o.mode === 'FCL_40HQ');
  const r = await req(base, 'POST', `/admin/logistics/${opt.id}/check-rate`, { cookie, form: {} });
  assert.equal(r.status, 200);
  assert.equal(searches, 2);
  assert.match(r.text, /No usable figure found/);
  assert.doesNotMatch(r.text, /Confirm &amp; update rate/);
});

test('information requests: ticked products → email with CC and reference → inbound reply is linked to the request', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const s = await db.insert('suppliers', { name: 'Happy Toys', email: 'sales@happy.cn' });
  const a = await db.insert('products', { supplier_id: s.id, product_name: 'Rattle', is_draft: false });
  const b = await db.insert('products', { supplier_id: s.id, product_name: 'Teether', is_draft: false });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  process.env.RESEND_API_KEY = 're_test'; process.env.INBOUND_EMAIL_SECRET = 'sekret';
  const realFetch = global.fetch; const sent = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/emails') && opts?.method === 'POST') { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'em_1' }), { status: 200 }); }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; delete process.env.INBOUND_EMAIL_SECRET; });

  // supplier page shows checkboxes + the button
  const page = await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie });
  assert.match(page.text, /name="ids" value="/); assert.match(page.text, /Request information/);
  // compose
  const idsForm = (extra = []) => new URLSearchParams([['ids', a.id], ['ids', b.id], ...extra]);
  const compose = await req(base, 'POST', `/admin/suppliers/${s.id}/request`, { cookie, form: idsForm() });
  assert.equal(compose.status, 200); assert.match(compose.text, /Packaging dieline/); assert.match(compose.text, /sales@happy\.cn/);
  // nothing chosen → rejected, no email
  const none = await req(base, 'POST', `/admin/suppliers/${s.id}/request/send`, { cookie, form: idsForm([['to', 'sales@happy.cn']]) });
  assert.equal(none.status, 303); assert.equal(sent.length, 0);
  // send
  const ok = await req(base, 'POST', `/admin/suppliers/${s.id}/request/send`, { cookie, form: idsForm([['items', 'dieline'], ['items', 'samples'], ['to', 'sales@happy.cn'], ['note', 'Need by Friday']]) });
  assert.equal(ok.status, 303); assert.match(ok.location, /^\/admin\/requests\//);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ['sales@happy.cn']); assert.deepEqual(sent[0].cc, ['marsel@lulyboo.com']);
  assert.match(sent[0].subject, /\[Lulyboo LB-1001\]/); assert.match(sent[0].text, /do not start a new email|Do not change the subject/i);
  assert.match(sent[0].text, /Rattle/); assert.match(sent[0].text, /Need by Friday/);
  const detail = await req(base, 'GET', ok.location, { cookie });
  assert.match(detail.text, /LB-1001/); assert.match(detail.text, /Sent to supplier/);
  // inbound webhook: wrong key refused; right key links by reference in the subject
  const hook = (key, payload) => req(base, 'POST', `/hooks/inbound-email?key=${key}`, { body: JSON.stringify(payload) });
  assert.equal((await hook('nope', {})).status, 404);
  assert.equal((await hook('sekret', { from: 'x@y.com', subject: 'Re: hello', text: 'unrelated' })).status, 202);
  const inb = await hook('sekret', { from: 'sales@happy.cn', to: ['sourcing@lulyboo.space'], subject: 'RE: [Lulyboo LB-1001] Information request', text: 'Dieline attached', attachments: [{ filename: 'dieline.pdf', content_type: 'application/pdf', content: Buffer.from('%PDF-1.4 test').toString('base64') }] });
  assert.equal(inb.status, 200);
  assert.equal(db.tables.info_requests[0].status, 'Replied');
  const detail2 = await req(base, 'GET', ok.location, { cookie });
  assert.match(detail2.text, /Dieline attached/); assert.match(detail2.text, /dieline\.pdf/);
  const fileLink = (detail2.text.match(/data-dl="(\/admin\/request-files\/[^"]+)"[^>]*>📄 dieline\.pdf/) || [])[1];
  assert.match(detail2.text, /data-preview="\/admin\/request-files\/[^"]+\?inline=1" data-type="pdf"/, 'a PDF opens in the preview popup');
  assert.ok(fileLink, 'attachment stored and linked');
  const dl = await fetch(base + fileLink, { headers: { cookie } });
  assert.equal(dl.status, 200); assert.match(dl.headers.get('content-disposition'), /dieline\.pdf/);
  { const pv = await fetch(base + fileLink + '?inline=1', { headers: { cookie } }); assert.equal(pv.status, 200); assert.match(pv.headers.get('content-disposition'), /^inline/); assert.equal(pv.headers.get('x-frame-options'), 'SAMEORIGIN'); }
  assert.notEqual((await fetch(base + fileLink, { redirect: 'manual' })).status, 200);   // not without signing in
  // list + status + manual log
  assert.match((await req(base, 'GET', '/admin/requests', { cookie })).text, /LB-1001/);
  const id = db.tables.info_requests[0].id;
  await req(base, 'POST', `/admin/requests/${id}/status`, { cookie, form: { status: 'Complete' } });
  assert.equal(db.tables.info_requests[0].status, 'Complete');
  await req(base, 'POST', `/admin/requests/${id}/log`, { cookie, form: { direction: 'note', body: 'Sample arrived' } });
  const fd = new FormData(); fd.set('direction', 'in'); fd.set('body', ''); fd.set('files', new Blob(['dieline v2'], { type: 'application/pdf' }), 'box v2.pdf');
  const up = await fetch(`${base}/admin/requests/${id}/log`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
  assert.equal(up.status, 303);
  const msgs = db.tables.info_request_messages;
  assert.equal(msgs.length, 4);
  assert.match(msgs[3].attachments[0].path, /^requests\/LB-1001\/.*box_v2\.pdf$/);
  // second request gets the next reference
  const ok2 = await req(base, 'POST', `/admin/suppliers/${s.id}/request/send`, { cookie, form: idsForm([['items', 'certs'], ['to', 'sales@happy.cn']]) });
  assert.equal(ok2.status, 303); assert.match(sent[1].subject, /LB-1002/);
});

test('supplier page: bulk-set status on ticked products and return to the supplier page', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const s = await db.insert('suppliers', { name: 'A' });
  const a = await db.insert('products', { supplier_id: s.id, product_name: 'A', is_draft: false, status: 'New' });
  const b = await db.insert('products', { supplier_id: s.id, product_name: 'B', is_draft: false, status: 'New' });
  const c = await db.insert('products', { supplier_id: s.id, product_name: 'C', is_draft: false, status: 'New' });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const page = await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie });
  assert.match(page.text, /formaction="\/admin\/products\/bulk"/);
  // The product import is a drag-and-drop / paste box (still a normal file input underneath)
  assert.match(page.text, /data-filedrop/);
  assert.match(page.text, /<input type="file" name="file" accept="\.xlsx,\.csv[^"]*" required>/);
  assert.match(page.text, /Quotation form/);
  const r = await req(base, 'POST', '/admin/products/bulk', { cookie, form: new URLSearchParams([['action', 'status'], ['status', 'Shortlisted'], ['back', `/admin/suppliers/${s.id}`], ['ids', a.id], ['ids', b.id]]) });
  assert.equal(r.status, 303); assert.equal(r.location, `/admin/suppliers/${s.id}`);
  const st = Object.fromEntries(db.tables.products.map((p) => [p.product_name, p.status]));
  assert.deepEqual(st, { A: 'Shortlisted', B: 'Shortlisted', C: 'New' });
  // an off-site "back" is ignored
  const evil = await req(base, 'POST', '/admin/products/bulk', { cookie, form: new URLSearchParams([['action', 'status'], ['status', 'Rejected'], ['back', 'https://evil.example'], ['ids', c.id]]) });
  assert.equal(evil.location, '/admin/products');
});

test('importer accepts the Factory Quotation Request form layout', () => {
  const { mapRows } = require('../src/importer');
  const rows = [];
  rows[11] = ['Currency', '', 'Incoterm', '', 'FOB Port / Delivery Point', '', 'Payment Terms', '', 'MOQ'];
  rows[12] = ['USD', '', 'FOB', '', 'Ningbo', '', '30% deposit', '', 500];
  rows[13] = ['ITEM NO. / SKU', 'FACTORY PRODUCT PICTURE', 'PRODUCT SIZE (cm)', 'DESCRIPTION', 'UNIT PRICE (USD)', 'MATERIAL', 'PRODUCTION LEAD TIME (days)', 'PACKAGING TYPE', 'PACKING (pcs/ctn)', 'N.W. / G.W. (kg)', 'CARTON SIZE L×W×H (cm)', 'HS CODE', 'QTY PER 40HQ (pcs)', 'FACTORY NOTES'];
  rows[14] = ['HB-1', 'Insert image', '20x20', 'Muslin swaddle', 3.2, 'Cotton', 30, 'Polybag', 48, '9.6 / 10.8', '56x38x32', '6307.90', 5000, ''];
  for (let i = 0; i < 11; i++) rows[i] = rows[i] || [];
  const r = mapRows(rows);
  assert.equal(r.errors.length, 0);
  assert.equal(r.products.length, 1);
  const p = r.products[0].row;
  assert.equal(p.carton_gw_kg, 10.8); assert.equal(p.carton_h_cm, 32); assert.equal(p.incoterm, 'FOB'); assert.equal(p.moq, 500);
});

test('importer: "20 DAYS" validity and separate N.W./G.W. columns', () => {
  const { mapRows } = require('../src/importer');
  const rows = [[], [], [], [], [], [], [], [], [],
    ['Quotation Valid Until', '20 DAYS'],
    ['ITEM NO. / SKU', 'DESCRIPTION', 'UNIT PRICE (USD)', 'PACKING (pcs/ctn)', 'N.W. (kg)', 'G.W. (kg)', 'CARTON SIZE L×W×H (cm)'],
    ['A1', 'Soft rubber boats', 1.16, 48, 9.6, 10.8, '56x38x32']];
  const r = mapRows(rows);
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
  assert.equal(r.products.length, 1);
  assert.deepEqual(r.unknownColumns, []);
  const p = r.products[0].row;
  assert.equal(p.carton_nw_kg, 9.6); assert.equal(p.carton_gw_kg, 10.8);
  assert.match(p.quote_valid_until, /^\d{4}-\d\d-\d\d$/);
});

// ── CRM ───────────────────────────────────────────────────────
test('crm: add, list, calendar, snooze, done (logs activity), supplier page widget', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const C = require('../src/crm');
  const today = C.localNow().date;
  const s = await db.insert('suppliers', { name: 'Dadi Toys' });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');

  const bad = await req(base, 'POST', '/admin/crm/tasks', { cookie, form: { title: '  ', due_date: today } });
  assert.equal(bad.status, 303); assert.equal(db.tables.crm_tasks?.length || 0, 0);
  const add = await req(base, 'POST', '/admin/crm/tasks', { cookie, form: { title: 'Chase samples', supplier_id: s.id, type: 'Call', due_date: C.addDays(today, -2), due_time: '10:30', remind_minutes: '30', back: '/admin/crm' } });
  assert.equal(add.location, '/admin/crm');
  await req(base, 'POST', '/admin/crm/tasks', { cookie, form: { title: 'Send NDA', due_date: today, type: 'nonsense' } });
  assert.equal(db.tables.crm_tasks.length, 2);
  const [a, b] = db.tables.crm_tasks;
  assert.equal(a.type, 'Call'); assert.equal(a.due_time, '10:30'); assert.equal(a.remind_minutes, 30);
  assert.equal(b.type, 'Follow-up'); assert.equal(b.supplier_id, null);

  const list = await req(base, 'GET', '/admin/crm', { cookie });
  assert.equal(list.status, 200);
  assert.match(list.text, /Overdue/); assert.match(list.text, /Chase samples/); assert.match(list.text, /Send NDA/); assert.match(list.text, /Dadi Toys/);
  const cal = await req(base, 'GET', `/admin/crm/calendar?m=${today.slice(0, 7)}&day=${today}`, { cookie });
  assert.equal(cal.status, 200); assert.match(cal.text, /class="cal"/); assert.match(cal.text, /Send NDA/);
  assert.match((await req(base, 'GET', '/admin/crm/calendar?m=garbage', { cookie })).text, /class="cal"/);
  assert.match((await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie })).text, /Next actions[\s\S]*Chase samples/);

  // snooze an overdue task moves it from today, not from the past
  await req(base, 'POST', `/admin/crm/tasks/${a.id}/snooze`, { cookie, form: { days: '1' } });
  assert.equal(db.tables.crm_tasks.find((x) => x.id === a.id).due_date, C.addDays(today, 1));
  // done logs an activity on the supplier timeline
  const done = await req(base, 'POST', `/admin/crm/tasks/${a.id}/done`, { cookie, form: { back: 'https://evil.example' } });
  assert.equal(done.location, '/admin/crm');
  assert.equal(db.tables.crm_tasks.find((x) => x.id === a.id).done, true);
  assert.ok(db.tables.supplier_activities.some((x) => x.supplier_id === s.id && x.summary === 'Done: Chase samples' && x.type === 'Call'));
  await req(base, 'POST', `/admin/crm/tasks/${b.id}/delete`, { cookie, form: {} });
  assert.equal(db.tables.crm_tasks.length, 1);
  // not reachable without login
  assert.equal((await req(base, 'GET', '/admin/crm')).status, 303);
});

test('crm: Telegram pairing, buttons, digest and timed pings', async (t) => {
  process.env.TELEGRAM_BOT_TOKEN = 'TESTTOKEN';
  const realFetch = global.fetch; const calls = [];
  const db = seedDb();
  const { server, base } = await startServer(db);
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.telegram.org/')) {
      const method = String(url).split('/').pop(); const body = JSON.parse(opts.body); calls.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: method === 'getMe' ? { username: 'lulyboo_test_bot' } : { message_id: 1 } }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.TELEGRAM_BOT_TOKEN; server.close(); });
  const C = require('../src/crm'); const tgm = require('../src/telegram');
  const config = { ...buildConfig({ ADMIN_PASSWORD: 'pw-test', SESSION_SECRET: 's', PORT: '0', SUPABASE_URL: 'https://x.supabase.co' }), publicUrl: 'https://portal.test' };
  const secret = tgm.webhookSecret(config); // same derivation as the server (config.sessionSecret = 's')
  const hook = (update, sec = secret) => fetch(`${base}/hooks/telegram`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': sec }, body: JSON.stringify(update) });
  const sent = () => calls.filter((c) => c.method === 'sendMessage');

  // wrong secret is refused
  assert.equal((await hook({ message: { text: '/start x', chat: { id: 1 } } }, 'nope')).status, 404);
  // pairing with the right one-time code
  await db.insert('settings', { id: 1 }).catch(() => {});
  db.tables.settings[0].telegram_pair_code = 'abc123';
  await hook({ message: { text: '/start wrongcode', chat: { id: 77 } } });
  assert.equal(db.tables.settings[0].telegram_chat_id ?? null, null);
  await hook({ message: { text: '/start abc123', chat: { id: 42 } } });
  assert.equal(db.tables.settings[0].telegram_chat_id, '42'); assert.equal(db.tables.settings[0].telegram_pair_code, null);
  assert.match(sent().at(-1).body.text, /Connected/);
  // strangers are ignored
  const before = sent().length;
  await hook({ message: { text: '/today', chat: { id: 999 } } });
  assert.equal(sent().length, before);

  const sup = await db.insert('suppliers', { name: 'Dadi Toys' });
  const noon = new Date(); // run reminders "now"
  const ln = C.localNow(noon);
  const overdue = await db.insert('crm_tasks', { supplier_id: sup.id, title: 'Late thing', due_date: C.addDays(ln.date, -1) });
  const timed = await db.insert('crm_tasks', { supplier_id: sup.id, title: 'Call about samples', type: 'Call', due_date: ln.date, due_time: '23:59', remind_minutes: 24 * 60 - 1 }); // remind moment = 00:00 today → already due
  const later = await db.insert('crm_tasks', { supplier_id: sup.id, title: 'Future', due_date: C.addDays(ln.date, 5), due_time: '09:00' });

  // digest only after the digest hour
  process.env.CRM_DIGEST_HOUR = '23';
  const early = new Date(Date.now()); if (ln.hour >= 23) process.env.CRM_DIGEST_HOUR = '23';
  const r1 = await C.runReminders({ db, config, now: noon });
  const msgs1 = sent().slice(before).map((c) => c.body.text);
  assert.ok(msgs1.some((x) => /Call about samples/.test(x) && /⏰/.test(x)), 'timed ping');
  assert.ok(db.tables.crm_tasks.find((x) => x.id === timed.id).reminded_at);
  assert.equal(db.tables.crm_tasks.find((x) => x.id === later.id).reminded_at ?? null, null);
  // run again: nothing new is sent
  const n = sent().length; await C.runReminders({ db, config, now: noon }); assert.equal(sent().length, n);
  // digest at/after the hour, once per day
  process.env.CRM_DIGEST_HOUR = '0';
  await C.runReminders({ db, config, now: noon });
  const digest = sent().map((c) => c.body.text).find((x) => /Good morning/.test(x));
  assert.ok(digest && /Late thing/.test(digest) && /Overdue/.test(digest));
  assert.equal(db.tables.settings[0].crm_digest_date, ln.date);
  const n2 = sent().length; await C.runReminders({ db, config, now: noon }); assert.equal(sent().length, n2);
  delete process.env.CRM_DIGEST_HOUR;

  // buttons: snooze then done
  const cb = (data) => hook({ callback_query: { id: 'q1', data, message: { message_id: 5, text: 'x', chat: { id: 42 } } } });
  await cb(`s7:${overdue.id}`);
  assert.equal(db.tables.crm_tasks.find((x) => x.id === overdue.id).due_date, C.addDays(ln.date, 7));
  await cb(`d:${overdue.id}`);
  assert.equal(db.tables.crm_tasks.find((x) => x.id === overdue.id).done, true);
  // commands
  await hook({ message: { text: '/today', chat: { id: 42 } } });
  assert.match(sent().at(-1).body.text, /Today/);
});

test('crm calendar: chips link to the day; logged request activities link to the request', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const C = require('../src/crm'); const today = C.localNow().date;
  const s = await db.insert('suppliers', { name: 'Dadi Toys' });
  const r = await db.insert('info_requests', { supplier_id: s.id, ref: 'LB-1005' });
  await db.insert('supplier_activities', { supplier_id: s.id, type: 'Email', summary: 'Information request LB-1005 sent (Samples)', activity_date: today });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const cal = await req(base, 'GET', `/admin/crm/calendar?day=${today}`, { cookie });
  assert.match(cal.text, /<a class="chip [^"]*" href="\/admin\/crm\/calendar\?m=\d{4}-\d{2}&(?:amp;)?day=\d{4}-\d{2}-\d{2}#day"/);
  assert.ok(cal.text.includes(`href="/admin/requests/${r.id}"`));
  assert.match(cal.text, /Open request LB-1005/);
});

test('mailgun inbound: signed reply is logged with attachment; bad/stale signature refused; unmatched is 200; retries not duplicated', async (t) => {
  process.env.MAILGUN_SIGNING_KEY = 'mg-key';
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { delete process.env.MAILGUN_SIGNING_KEY; server.close(); });
  const crypto = require('node:crypto');
  const s = await db.insert('suppliers', { name: 'Dadi Toys' });
  const r = await db.insert('info_requests', { supplier_id: s.id, ref: 'LB-1007', status: 'Sent' });
  const sign = (ts, token, key = 'mg-key') => crypto.createHmac('sha256', key).update(ts + token).digest('hex');
  const post = (over = {}, { file = true, ts = String(Math.floor(Date.now() / 1000)), key } = {}) => {
    const token = 'tok' + Math.random();
    const fd = new FormData();
    const fields = { timestamp: ts, token, signature: sign(ts, token, key), from: 'Lily <lily@dadi.example>', recipient: 'requests@in.lulyboo.space', subject: 'Re: Lulyboo information request LB-1007', 'stripped-text': 'Attached are the photos.', 'body-plain': 'Attached are the photos.\n> quoted', ...over };
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    if (file) fd.append('attachment-1', new Blob([Buffer.from('JPEGDATA')], { type: 'image/jpeg' }), 'photo 1.jpg');
    return fetch(`${base}/hooks/mailgun-inbound`, { method: 'POST', body: fd });
  };
  assert.equal((await post({}, { key: 'wrong' })).status, 404);
  assert.equal((await post({}, { ts: String(Math.floor(Date.now() / 1000) - 3600) })).status, 404);
  assert.equal(db.tables.info_request_messages?.length || 0, 0);

  const ok = await post();
  assert.equal(ok.status, 200);
  const j = await ok.json(); assert.equal(j.matched, true); assert.equal(j.ref, 'LB-1007');
  const msgs = db.tables.info_request_messages;
  assert.equal(msgs.length, 1); assert.equal(msgs[0].direction, 'in'); assert.equal(msgs[0].body, 'Attached are the photos.');
  assert.match(msgs[0].from_email, /lily@dadi\.example/);
  assert.equal(msgs[0].attachments.length, 1); assert.ok(msgs[0].attachments[0].path);
  assert.ok(db.files.has('docs/' + msgs[0].attachments[0].path));
  assert.equal(db.tables.info_requests[0].status, 'Replied');

  // Mailgun retry of the same message is not logged twice
  assert.equal((await (await post({}, {})).json()).duplicate, true);
  assert.equal(db.tables.info_request_messages.length, 1);
  // no reference → accepted (so Mailgun stops retrying) but nothing logged
  const none = await post({ subject: 'Hello', 'body-plain': 'x', 'stripped-text': 'x' }, { file: false });
  assert.equal(none.status, 200); assert.equal((await none.json()).matched, false);
  assert.equal(db.tables.info_request_messages.length, 1);
});

test('AI failures show the reason on the page instead of a generic 500', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'bad-key';
  const realFetch = global.fetch;
  const db = seedDb();
  const { server, base } = await startServer(db);
  global.fetch = async (url, opts) => (String(url).startsWith('https://api.anthropic.com') ? new Response('{"error":{"type":"authentication_error","message":"invalid x-api-key"}}', { status: 401 }) : realFetch(url, opts));
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const s = await db.insert('suppliers', { name: 'A' });
  const p = await db.insert('products', { supplier_id: s.id, product_name: 'Swaddle', is_draft: false, status: 'New', unit_price: 3 });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const r = await req(base, 'POST', `/admin/products/${p.id}/ai-review`, { cookie, form: {} });
  assert.equal(r.status, 303); assert.equal(r.location, `/admin/products/${p.id}`);
  const page = await req(base, 'GET', r.location, { cookie: cookie + '; ' + r.cookies.map((x) => x.split(';')[0]).join('; ') });
  assert.match(page.text, /AI request failed: The Anthropic API key was rejected/);
});

test('integration API: Hermes records RFQs (write-only), creates new suppliers, no read access', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { delete process.env.INTEGRATION_API_KEY; server.close(); });
  const call = (body, { key = 'k'.repeat(32), method = 'POST', path = '/api/v1/rfq' } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: method === 'GET' ? undefined : JSON.stringify(body) });

  assert.equal((await call({})).status, 503); // not enabled until the key is set
  process.env.INTEGRATION_API_KEY = 'k'.repeat(32);
  assert.equal((await call({ supplier: { name: 'X' }, title: 't' }, { key: 'wrong' })).status, 401);
  assert.equal((await call({ supplier: { name: 'X' }, title: 't' }, { key: null })).status, 401);
  assert.equal((await call({ title: 'no supplier' })).status, 400);
  assert.equal(db.tables.suppliers?.length || 0, 0);

  const payload = { supplier: { name: 'Shantou Dadi Plastic Toys Co., Ltd', email: 'Lily@Dadi.example', contact_name: 'Lily', country: 'China' }, title: 'RFQ: silicone bottle', message: 'Please quote 3000 pcs, FOB Shantou.', channel: 'telegram', contact: '@lily_dadi', products: [{ name: 'Silicone baby bottle', qty: 3000, target_price: '$1.20' }], external_id: 'tg-1', attachments: [{ filename: 'spec.pdf', content_type: 'application/pdf', content_base64: Buffer.from('PDF').toString('base64') }] };
  const r1 = await call(payload);
  assert.equal(r1.status, 201);
  const j1 = await r1.json();
  assert.match(j1.ref, /^LB-\d+$/); assert.equal(j1.supplier_created, true);
  assert.deepEqual(Object.keys(j1).sort(), ['ok', 'ref', 'request_id', 'supplier_created', 'url']); // nothing else comes back

  const sup = db.tables.suppliers[0];
  assert.equal(sup.email, 'lily@dadi.example'); assert.equal(sup.crm_status, 'Contacted'); assert.equal(sup.country, 'China');
  const rq = db.tables.info_requests[0];
  assert.equal(rq.kind, 'rfq'); assert.equal(rq.channel, 'Telegram'); assert.equal(rq.subject, 'RFQ: silicone bottle');
  const msg = db.tables.info_request_messages[0];
  assert.match(msg.body, /Please quote 3000 pcs/); assert.match(msg.body, /Silicone baby bottle — qty 3000 — target \$1\.20/);
  assert.equal(msg.attachments.length, 1); assert.ok(db.files.has('docs/' + msg.attachments[0].path));
  assert.ok(db.tables.supplier_activities.some((a) => a.type === 'WeChat/WhatsApp' && a.summary.includes(j1.ref)));
  const task = db.tables.crm_tasks[0];
  assert.equal(task.request_id, rq.id); assert.equal(task.done, false);

  // retry is idempotent
  const dupe = await (await call(payload)).json();
  assert.equal(dupe.duplicate, true); assert.equal(dupe.ref, j1.ref);
  assert.equal(db.tables.info_requests.length, 1);

  // existing supplier matched by name (different punctuation/suffix): reused, nothing overwritten, not reported back
  const again = await (await call({ supplier: { name: 'shantou dadi plastic toys', country: 'Vietnam', phone: '123' }, title: 'Second RFQ', follow_up_days: 0 })).json();
  assert.equal(again.supplier_created, false);
  assert.equal(db.tables.suppliers.length, 1);
  assert.equal(db.tables.suppliers[0].country, 'China'); assert.equal(db.tables.suppliers[0].phone, '123');
  assert.equal(db.tables.crm_tasks.length, 1); // follow_up_days: 0 skips the task

  // no way to read anything back
  for (const [m, p] of [['GET', '/api/v1/rfq'], ['GET', `/api/v1/rfq/${j1.ref}`], ['GET', '/api/v1/suppliers']]) assert.equal((await call(null, { method: m, path: p })).status, 404);

  // shows in the admin Requests list, and a supplier reply closes the follow-up
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const list = await req(base, 'GET', '/admin/requests', { cookie });
  assert.match(list.text, /RFQ · Telegram/); assert.match(list.text, new RegExp(j1.ref));
  const detail = await req(base, 'GET', `/admin/requests/${j1.request_id}`, { cookie });
  assert.match(detail.text, /Please quote 3000 pcs/); assert.match(detail.text, /via Telegram/);
  // The recipient is shown once even when contact and the To list hold the same address.
  Object.assign(db.tables.info_requests[0], { contact: 'a@b.example', to_emails: ['a@b.example'] });
  const detail2 = await req(base, 'GET', `/admin/requests/${j1.request_id}`, { cookie });
  assert.match(detail2.text, /as RFQ via telegram to a@b\.example/i);
  assert.doesNotMatch(detail2.text, /to a@b\.example to a@b\.example/i);
  // Original email: always available behind a toggle, with the addresses; stored originals are shown verbatim and escaped
  assert.match(detail2.text, /Show original email/); assert.match(detail2.text, /<dt>To<\/dt><dd>[^<]+@[^<]+<\/dd>/);
  const j3 = await (await call({ supplier: { name: 'Orig Co' }, title: 'RFQ orig', message: 'Short summary', original_message: 'From: a\nSubject: Hi <b>x</b>\n\nFull verbatim text', external_id: 'o-1' })).json();
  assert.equal(db.tables.info_request_messages.find((m) => m.request_id === j3.request_id).original.includes('Full verbatim text'), true);
  const d3 = await req(base, 'GET', `/admin/requests/${j3.request_id}`, { cookie });
  assert.match(d3.text, /Show original email/); assert.match(d3.text, /Full verbatim text/); assert.match(d3.text, /Hi &lt;b&gt;x&lt;\/b&gt;/);
  // Requests list hover: the email as sent when Hermes gave it, otherwise its summary, clearly labelled
  const lst = (await req(base, 'GET', '/admin/requests?view=all', { cookie })).text;
  const card = (t) => lst.slice(lst.indexOf(`<h3>${t}</h3>`), lst.indexOf('</section>', lst.indexOf(`<h3>${t}</h3>`)));
  assert.match(card('RFQ orig'), /Email as sent/); assert.match(card('RFQ orig'), /Full verbatim text/); assert.doesNotMatch(card('RFQ orig'), /Short summary/);
  assert.match(card('silicone bottle'), /Summary recorded by Hermes/); assert.match(card('silicone bottle'), /wasn't saved with this request/);
});

test('integration API safeguards: audit log, key rotation, rate limits, bad-key throttle, supplier review flag', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  const K1 = 'a'.repeat(32); const K2 = 'b'.repeat(32);
  Object.assign(process.env, { INTEGRATION_API_KEY: K1, API_MAX_CALLS_PER_HOUR: '4', API_MAX_NEW_SUPPLIERS_PER_DAY: '2', API_MAX_FAILED_PER_15MIN: '3' });
  t.after(() => { for (const k of ['INTEGRATION_API_KEY', 'INTEGRATION_API_KEY_NEXT', 'API_MAX_CALLS_PER_HOUR', 'API_MAX_NEW_SUPPLIERS_PER_DAY', 'API_MAX_FAILED_PER_15MIN']) delete process.env[k]; server.close(); });
  const call = (body, key) => fetch(`${base}/api/v1/rfq`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-forwarded-for': '203.0.113.9' }, body: JSON.stringify(body) });
  const rfq = (n) => ({ supplier: { name: `Supplier ${n}` }, title: `RFQ ${n}`, follow_up_days: 0 });

  // key rotation: the next key works alongside the current one, and is recorded as such
  process.env.INTEGRATION_API_KEY_NEXT = K2;
  assert.equal((await call(rfq(1), K1)).status, 201);
  assert.equal((await call(rfq(2), K2)).status, 201);
  assert.deepEqual(db.tables.api_log.map((x) => x.key_label), ['current', 'next']);
  // new suppliers are flagged for review and capped per day
  assert.ok(db.tables.suppliers.every((s) => s.needs_review === true && s.created_via === 'api'));
  const capped = await call(rfq(3), K1);
  assert.equal(capped.status, 429); assert.match((await capped.json()).error, /new suppliers/);
  assert.equal(db.tables.suppliers.length, 2);
  // existing suppliers are still fine under the supplier cap (counts only new ones)
  assert.equal((await call(rfq(1), K1)).status, 201);
  // hourly cap (4 successful calls so far counts 3; one more allowed, then refused)
  assert.equal((await call(rfq(2), K1)).status, 201);
  assert.equal((await call(rfq(1), K1)).status, 429);
  // repeated bad keys from one address get throttled, even for a later correct key
  for (let i = 0; i < 3; i++) assert.equal((await call(rfq(1), 'nope')).status, 401);
  assert.equal((await call(rfq(1), K1)).status, 429);

  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const log = await req(base, 'GET', '/admin/api-log', { cookie });
  assert.equal(log.status, 200); assert.match(log.text, /203\.0\.113\.9/); assert.match(log.text, /LB-\d+/); assert.match(log.text, /401/); assert.match(log.text, /429/);
  assert.equal((await req(base, 'GET', '/admin/api-log')).status, 303); // admin only

  // review banner, list badge, approve
  const s = db.tables.suppliers[0];
  assert.match((await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie })).text, /Created automatically/);
  assert.match((await req(base, 'GET', '/admin/suppliers', { cookie })).text, /Review/);
  await req(base, 'POST', `/admin/suppliers/${s.id}/approve`, { cookie, form: {} });
  assert.equal(db.tables.suppliers[0].needs_review, false);
  assert.doesNotMatch((await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie })).text, /Created automatically/);
});

// ── Import review: check and approve before anything is saved ─────
test('import review: edits are applied, unticked rows are skipped, duplicates start unticked, bad input and stale tokens are refused', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Review Factory' });
  const s2 = await db.insert('suppliers', { name: 'Other Factory' });
  const upload = async (supplierId) => {
    const fd = new FormData();
    fd.append('file', new Blob([fs.readFileSync(path.join(FIX, 'factory_quotation_filled.xlsx'))]), 'quote.xlsx');
    return (await fetch(`${base}/admin/suppliers/${supplierId}/import`, { method: 'POST', body: fd, headers: { cookie } })).text();
  };
  const tokenOf = (h) => /name="token" value="([a-f0-9]{24})"/.exec(h)[1];
  const rowsOf = (h) => [...h.matchAll(/name="r_(\d+)_product_name" data-sync="[^"]*" value="([^"]*)"/g)].map((x) => ({ rn: x[1], name: x[2] }));

  // 1. Upload shows the review with the main fields; nothing is saved yet
  const r1 = await upload(s.id);
  assert.match(r1, /Review before importing/); assert.match(r1, /Approve &amp; import <span data-count>2<\/span>/);
  const rows = rowsOf(r1);
  assert.equal(rows.length, 2);
  assert.equal(db.tables.products?.length || 0, 0);
  // standard file header overview, company check against the supplier we import for
  assert.match(r1, /File header/); assert.match(r1, /Company name/); assert.match(r1, /Ningbo Happy Baby Co\./);
  assert.match(r1, /Payment terms/); assert.match(r1, /30% deposit/); assert.match(r1, /Validity/);
  assert.match(r1, /Company does not match/); assert.match(r1, /Review Factory/);
  // no row-number column; a picture preview opens a pop-up with every field
  assert.doesNotMatch(r1, /<th>Row<\/th>/);
  assert.match(r1, /data-rv-open="rv-dlg-\d+"/); assert.match(r1, /<dialog class="rv-dialog" id="rv-dlg-\d+"/);
  assert.match(r1, /name="x_\d+_description"/); assert.match(r1, /name="x_\d+_materials"/);
  assert.match(r1, /data-rv-cat-apply/);
  const srcLink = /href="([^"]*\/import\/source\?token=[a-f0-9]{24})"/.exec(r1);
  assert.ok(srcLink, 'source file link in the review');
  const pre = await fetch(`${base}${srcLink[1].replace(/&amp;/g, '&')}`, { headers: { cookie } });
  assert.equal(pre.status, 200); assert.equal((await pre.arrayBuffer()).byteLength, fs.readFileSync(path.join(FIX, 'factory_quotation_filled.xlsx')).length);
  // modal: prev/next, calculated packing panel, description tools, AI endpoint refuses without a key
  assert.match(r1, /data-rv-nav=/); assert.match(r1, /data-calc data-rn=/); assert.match(r1, /data-containers=/); assert.match(r1, /data-rv-ai/); assert.match(r1, /Physical specifications/); assert.match(r1, /Compliance/); assert.match(r1, /Container loading/);
  const aiRes = await req(base, 'POST', `/admin/suppliers/${s.id}/import/ai-describe`, { cookie, form: new URLSearchParams({ token: tokenOf(r1), row: rows[0].rn, text: 'hello' }) });
  assert.equal(aiRes.status, 503);
  const aiGone = await req(base, 'POST', `/admin/suppliers/${s.id}/import/ai-describe`, { cookie, form: new URLSearchParams({ token: 'a'.repeat(24), row: '1', text: 'x' }) });
  assert.equal(aiGone.status, 410);
  // file-level terms are not repeated in the pop-up; units live inside the fields
  assert.doesNotMatch(r1, /name="x_\d+_(incoterm|fob_port|payment_terms|quote_valid_until)"/);
  assert.match(r1, /data-unit-group/); assert.match(r1, /class="rv-u-sel"/); assert.match(r1, /class="rv-u">pcs</);
  assert.doesNotMatch(r1, /<dialog class="rv-dialog[^>]*>(?:(?!<\/dialog>)[\s\S])*?name="r_\d+_unit_price"/, 'pop-up copies of main fields are not submitted twice');
  const imgSrc = /src="([^"]*\/import\/image\?[^"]*)"/.exec(r1);
  if (imgSrc) {
    const u = imgSrc[1].replace(/&amp;/g, '&');
    const im = await fetch(`${base}${u}`, { headers: { cookie } });
    assert.equal(im.status, 200); assert.equal(im.headers.get('content-type'), 'image/webp');
    assert.equal((await fetch(`${base}${u.replace(`/suppliers/${s.id}/`, `/suppliers/${s2.id}/`)}`, { headers: { cookie } })).status, 404, 'preview is bound to the supplier');
  }

  // 2. Approve only the first row, with an edited name and price
  const f2 = new URLSearchParams({ token: tokenOf(r1), [`use_${rows[0].rn}`]: '1' });
  for (const { rn, name } of rows) { f2.set(`r_${rn}_product_name`, name); }
  f2.set(`r_${rows[0].rn}_product_name`, 'Edited Name'); f2.set(`r_${rows[0].rn}_unit_price`, '9.99');
  f2.set(`x_${rows[0].rn}_materials`, 'Edited material');
  const ok = await req(base, 'POST', `/admin/suppliers/${s.id}/import/confirm`, { cookie, form: f2 });
  assert.match(ok.text, /<strong>1<\/strong> products added/);
  assert.equal(db.tables.products.length, 1);
  assert.equal(db.tables.products[0].product_name, 'Edited Name'); assert.equal(db.tables.products[0].unit_price, 9.99);
  assert.equal(db.tables.products[0].supplier_id, s.id);
  assert.equal(db.tables.products[0].materials, 'Edited material');

  // the original file is kept and reachable by link (supplier page, product page, document URL)
  assert.equal(db.tables.supplier_documents.length, 1);
  const doc = db.tables.supplier_documents[0];
  assert.equal(doc.name, 'quote.xlsx'); assert.equal(doc.supplier_id, s.id); assert.equal(db.tables.products[0].source_document_id, doc.id);
  const dl = await fetch(`${base}/admin/documents/${doc.id}`, { headers: { cookie } });
  assert.equal(dl.status, 200); assert.match(dl.headers.get('content-disposition'), /quote\.xlsx/);
  assert.equal(Buffer.compare(Buffer.from(await dl.arrayBuffer()), fs.readFileSync(path.join(FIX, 'factory_quotation_filled.xlsx'))), 0);
  const anon = await req(base, 'GET', `/admin/documents/${doc.id}`);
  assert.notEqual(anon.status, 200, 'needs admin login'); assert.match(anon.location || '', /login/);
  assert.match((await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie })).text, new RegExp(`/admin/documents/${doc.id}`));
  assert.match((await req(base, 'GET', `/admin/products/${db.tables.products[0].id}`, { cookie })).text, /Source file: quote\.xlsx/);

  // 3. The same token cannot be used twice
  const again = await req(base, 'POST', `/admin/suppliers/${s.id}/import/confirm`, { cookie, form: f2 });
  assert.match(again.text, /review expired/); assert.equal(db.tables.products.length, 1);

  // 4. Uploading again: a row whose name is already in the list starts unticked
  await db.insert('products', { supplier_id: s.id, product_name: rows[1].name, is_draft: false, status: 'New' });
  const r2 = await upload(s.id);
  const tick = (h, rn) => new RegExp(`name="use_${rn}" value="1" checked`).test(h);
  assert.equal(tick(r2, rows[0].rn), true); assert.equal(tick(r2, rows[1].rn), false);
  assert.match(r2, /Already in the list/);

  // 5. A bad value is refused with the review shown again, nothing saved
  const before = db.tables.products.length;
  const f5 = new URLSearchParams({ token: tokenOf(r2), [`use_${rows[0].rn}`]: '1', [`r_${rows[0].rn}_unit_price`]: 'abc', [`r_${rows[0].rn}_product_name`]: rows[0].name });
  const bad = await req(base, 'POST', `/admin/suppliers/${s.id}/import/confirm`, { cookie, form: f5 });
  assert.match(bad.text, /not a valid number/); assert.match(bad.text, /Review before importing/);
  assert.equal(db.tables.products.length, before);
  // ...and ticking nothing is refused too
  const none = await req(base, 'POST', `/admin/suppliers/${s.id}/import/confirm`, { cookie, form: new URLSearchParams({ token: tokenOf(r2) }) });
  assert.match(none.text, /Tick at least one product/); assert.equal(db.tables.products.length, before);

  // 6. A token belongs to one supplier only
  const other = await req(base, 'POST', `/admin/suppliers/${s2.id}/import/confirm`, { cookie, form: new URLSearchParams({ token: tokenOf(r2), [`use_${rows[0].rn}`]: '1' }) });
  assert.match(other.text, /review expired/); assert.equal(db.tables.products.length, before);

  // 7. Cancel discards the staged file
  const c = await req(base, 'POST', `/admin/suppliers/${s.id}/import/cancel`, { cookie, form: new URLSearchParams({ token: tokenOf(r2) }) });
  assert.equal(c.status, 303);
  const gone = await req(base, 'POST', `/admin/suppliers/${s.id}/import/confirm`, { cookie, form: new URLSearchParams({ token: tokenOf(r2), [`use_${rows[0].rn}`]: '1' }) });
  assert.match(gone.text, /review expired/);

  // 8. A file with nothing readable goes straight to the problem list (no review to approve)
  const fdBad = new FormData(); fdBad.append('file', new Blob(['just,some,text\n1,2,3\n']), 'bad.csv');
  const bd = await (await fetch(`${base}/admin/suppliers/${s.id}/import`, { method: 'POST', body: fdBad, headers: { cookie } })).text();
  assert.match(bd, /Could not find the header row/); assert.doesNotMatch(bd, /Review before importing/);
});

test('archive, bulk delete and duplicate alert', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const s = await db.insert('suppliers', { name: 'Dup Co' });
  const mk = (n, extra = {}) => db.insert('products', { supplier_id: s.id, product_name: n, is_draft: false, status: 'New', ...extra });
  const a = await mk('Cute Animal Shape Design');
  const a2 = await mk('  cute animal  shape design ');
  const b = await mk('Unique Item');
  const c = await mk('Another');
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const bulk = (action, ids, back) => req(base, 'POST', '/admin/products/bulk', { cookie, form: new URLSearchParams([['action', action], ...(back ? [['back', back]] : []), ...ids.map((i) => ['ids', i])]) });

  // Duplicate alert on both lists; the newer copy is the one pre-marked as "extra"
  for (const url of ['/admin/products', `/admin/suppliers/${s.id}`]) {
    const p = await req(base, 'GET', url, { cookie });
    assert.match(p.text, /Possible duplicates/);
    assert.match(p.text, /data-select-dups/);
    assert.match(p.text, /Duplicate ×2/);
    assert.equal((p.text.match(/data-dupextra/g) || []).length, 1);
    assert.match(p.text, /value="delete"/);
  }
  const only = await req(base, 'GET', '/admin/products?dupes=1', { cookie });
  assert.ok(!only.text.includes('Unique Item'));

  // Archive: hidden from lists, shown in the Archive, restorable
  let r = await bulk('archive', [a2.id, b.id]);
  assert.equal(r.status, 303);
  assert.ok(db.tables.products.find((p) => p.id === b.id).archived_at);
  const list = await req(base, 'GET', '/admin/products', { cookie });
  assert.ok(!list.text.includes('Unique Item'));
  assert.doesNotMatch(list.text, /Possible duplicates/, 'archiving the extra copy clears the alert');
  assert.match(list.text, /Archive \(2\)/);
  const arch = await req(base, 'GET', '/admin/archive', { cookie });
  assert.match(arch.text, /Unique Item/); assert.ok(!arch.text.includes('>Another<'));
  const sp = await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie });
  assert.ok(!sp.text.includes('Unique Item'));
  r = await bulk('unarchive', [b.id], '/admin/archive');
  assert.equal(r.location, '/admin/archive');
  assert.equal(db.tables.products.find((p) => p.id === b.id).archived_at, null);

  // Delete only removes ticked products; nothing ticked is refused
  assert.equal((await bulk('delete', [])).status, 303);
  assert.equal(db.tables.products.length, 4);
  r = await bulk('delete', [c.id, a2.id]);
  assert.deepEqual(db.tables.products.map((p) => p.product_name).sort(), ['Cute Animal Shape Design', 'Unique Item']);
  assert.ok(!db.tables.products.some((p) => p.id === c.id));
});

test('importer reads a standard file header; company names are compared loosely', () => {
  const { readHeader } = require('../src/importer');
  const { companyMatch } = require('../src/import-review');
  const h = readHeader([['Shenzhen Youdeshun Technology Co., Ltd'], ['Add: Building 3, Longgang, Shenzhen'], ['Tel: 0755-123456   Email: admin@youdeshun.cn'], ['Contact: Jack Lee'], ['QUOTATION'], ['Product', 'Price']], 5);
  assert.deepEqual(h, { address: 'Building 3, Longgang, Shenzhen', phone: '0755-123456', contact_name: 'Jack Lee', email: 'admin@youdeshun.cn', company: 'Shenzhen Youdeshun Technology Co., Ltd' });
  assert.equal(readHeader([['FACTORY DETAILS'], ['Phone / WhatsApp', 'Website'], ['Product']], 2).company, undefined);
  assert.equal(companyMatch('Ningbo Happy Baby Co., Ltd', 'Ningbo Happy Baby'), 'match');
  assert.equal(companyMatch('Shenzhen Youdeshun Technology Co., Ltd', 'Youdeshun'), 'match');
  assert.equal(companyMatch('Ningbo Happy Baby Co.', 'Review Factory'), 'mismatch');
  assert.equal(companyMatch('', 'Review Factory'), 'unknown');
});

test('favicon: linked in every page and served at /favicon.ico', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const login = await req(base, 'GET', '/admin/login');
  assert.match(login.text, /rel="icon" href="\/static\/favicon\.svg/); assert.match(login.text, /apple-touch-icon/);
  const ico = await fetch(`${base}/favicon.ico`); assert.equal(ico.status, 200); assert.equal(ico.headers.get('content-type'), 'image/x-icon');
  assert.equal((await fetch(`${base}/static/favicon.svg`)).status, 200);
});

test('staff accounts: owner adds users, roles are enforced, invite flow, last-admin guard, audit', async (t) => {
  const db = seedDb();
  db.tables.suppliers = [{ id: 'sup1', name: 'Acme', active: true }];
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const flashOf = (r) => { const c = r.cookies.find((x) => x.startsWith('lb_flash=')); return c ? decodeURIComponent(c.split(';')[0].slice(9)) : ''; };

  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  assert.match((await req(base, 'GET', '/admin/users', { cookie: owner })).text, /Users &amp; roles/);
  assert.match((await req(base, 'GET', '/admin', { cookie: owner })).text, /user-menu/); // top-right menu

  // Add an admin with a temporary password, a director by invite, a manager with a temporary password
  const add = (form) => req(base, 'POST', '/admin/users', { cookie: owner, form });
  assert.match(flashOf(await add({ name: 'Marsel', username: 'marsel', email: 'Marsel@Lulyboo.com', role: 'admin', password: 'temp-pass-1234' })), /temporary password/);
  const inv = flashOf(await add({ name: 'Dana', username: 'dana', email: 'dana@lulyboo.com', role: 'director' }));
  const token = inv.match(/\/admin\/invite\/([\w-]+)/)[1];
  await add({ name: 'Max', username: 'max', email: 'max@lulyboo.com', role: 'manager', password: 'manager-pass-1' });
  assert.match(flashOf(await add({ name: 'Dup', username: 'MARSEL', email: 'x@y.com', role: 'manager' })), /already used/);
  assert.match(flashOf(await add({ name: 'Bad', username: 'bad user', email: 'x@y.com', role: 'manager' })), /Username/);
  const u = (n) => db.tables.staff_users.find((x) => x.username === n);
  assert.equal(u('marsel').email, 'marsel@lulyboo.com');
  assert.ok(!JSON.stringify(db.tables.staff_users).includes(token), 'invite token stored only as a hash');
  assert.ok(!JSON.stringify(db.tables.staff_users).includes('temp-pass-1234'), 'passwords are hashed');

  // Login: wrong password / by email / must change temp password
  assert.equal((await req(base, 'POST', '/admin/login', { form: { username: 'marsel', password: 'nope' } })).location, '/admin/login');
  const lm = await req(base, 'POST', '/admin/login', { form: { username: 'marsel@lulyboo.com', password: 'temp-pass-1234' } });
  assert.equal(lm.location, '/admin/profile?force=1');
  const marsel = ck(lm);
  assert.equal((await req(base, 'GET', '/admin/products', { cookie: marsel })).location, '/admin/profile?force=1'); // blocked until changed
  const chg = await req(base, 'POST', '/admin/profile/password', { cookie: marsel, form: { password: 'brand-new-pass-1', confirm: 'brand-new-pass-1' } });
  const marsel2 = ck(chg);
  assert.equal((await req(base, 'GET', '/admin/products', { cookie: marsel2 })).status, 200);
  assert.equal((await req(base, 'GET', '/admin/products', { cookie: marsel })).status, 303, 'old session ended after password change');

  // Invite: set password, then signed in as Director
  assert.match((await req(base, 'GET', `/admin/invite/${token}`)).text, /Welcome, Dana/);
  assert.match(flashOf(await req(base, 'POST', `/admin/invite/${token}`, { form: { password: 'short', confirm: 'short' } })), /at least/);
  const set = await req(base, 'POST', `/admin/invite/${token}`, { form: { password: 'dana-secret-123', confirm: 'dana-secret-123' } });
  assert.equal(set.location, '/admin');
  const dana = ck(set);
  assert.equal((await req(base, 'GET', `/admin/invite/${token}`)).status, 410, 'invite link works once');

  // Roles
  const max = ck(await req(base, 'POST', '/admin/login', { form: { username: 'max', password: 'manager-pass-1' } }));
  const maxMain = ck(await req(base, 'POST', '/admin/profile/password', { cookie: max, form: { password: 'manager-pass-2x', confirm: 'manager-pass-2x' } }));
  for (const [c, name, want] of [[owner, 'owner', 200], [marsel2, 'admin', 200], [dana, 'director', 200], [maxMain, 'manager', 200]]) assert.equal((await req(base, 'GET', '/admin/products', { cookie: c })).status, want, name);
  assert.equal((await req(base, 'GET', '/admin/users', { cookie: dana })).status, 403);
  assert.equal((await req(base, 'GET', '/admin/settings', { cookie: dana })).status, 403);
  assert.equal((await req(base, 'GET', '/admin/audit', { cookie: dana })).status, 200); // director may read it
  assert.equal((await req(base, 'GET', '/admin/audit', { cookie: maxMain })).status, 403);
  assert.equal((await req(base, 'POST', '/admin/suppliers/sup1/delete', { cookie: dana })).status, 403);
  assert.equal((await req(base, 'POST', '/admin/suppliers/sup1/delete', { cookie: maxMain })).status, 403);
  assert.equal(db.tables.suppliers.length, 1);
  assert.equal((await req(base, 'GET', '/admin/pricing', { cookie: maxMain })).status, 200); // view-only
  assert.equal((await req(base, 'POST', '/admin/pricing', { cookie: maxMain, form: {} })).status, 403);
  const bulk = await req(base, 'POST', '/admin/products/bulk', { cookie: dana, form: { action: 'delete', ids: 'x' } });
  assert.match(flashOf(bulk), /Only an Admin can delete/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/suppliers/sup1', { cookie: maxMain })).text, /Delete supplier/);
  assert.match((await req(base, 'GET', '/admin/suppliers/sup1', { cookie: marsel2 })).text, /Delete supplier/);
  const menu = (await req(base, 'GET', '/admin', { cookie: maxMain })).text;
  assert.match(menu, /Manager/); assert.doesNotMatch(menu, /Users &amp; roles/); assert.doesNotMatch(menu, /href="\/admin\/settings"/);

  // Last active admin cannot be demoted or deactivated; deactivating signs the user out at once
  const edit = (id, form) => req(base, 'POST', `/admin/users/${id}`, { cookie: marsel2, form });
  assert.match(flashOf(await edit(u('marsel').id, { name: 'Marsel', username: 'marsel', email: 'marsel@lulyboo.com', role: 'manager' })), /last active Admin/);
  assert.match(flashOf(await req(base, 'POST', `/admin/users/${u('marsel').id}/toggle`, { cookie: marsel2 })), /cannot deactivate yourself/);
  await req(base, 'POST', `/admin/users/${u('max').id}/toggle`, { cookie: marsel2 });
  assert.equal((await req(base, 'GET', '/admin/products', { cookie: maxMain })).status, 303);
  assert.equal((await req(base, 'POST', '/admin/login', { form: { username: 'max', password: 'manager-pass-2x' } })).location, '/admin/login');
  await edit(u('dana').id, { name: 'Dana', username: 'dana', email: 'dana@lulyboo.com', role: 'manager' });
  assert.equal((await req(base, 'GET', '/admin/audit', { cookie: dana })).status, 303, 'role change ends the session');

  // Forgot password gives the same answer for any email
  const f1 = await req(base, 'POST', '/admin/forgot', { form: { email: 'dana@lulyboo.com' } });
  const f2 = await req(base, 'POST', '/admin/forgot', { form: { email: 'nobody@x.com' } });
  assert.equal(flashOf(f1), flashOf(f2));
  assert.ok(u('dana').invite_hash, 'reset link created');

  // Audit trail
  const audit = (await req(base, 'GET', '/admin/audit', { cookie: marsel2 })).text;
  for (const w of ['Added user', 'Signed in', 'Failed login', 'Deactivated user', 'Changed role', 'Changed password']) assert.match(audit, new RegExp(w), w);
  assert.ok(db.tables.staff_audit.some((r) => r.action === 'Deleted supplier') === false);
});

test('owner login keeps working when the staff tables do not exist yet', async (t) => {
  const db = seedDb();
  const real = db.list; db.list = async (tbl, ...a) => { if (tbl.startsWith('staff_')) throw new Error('relation does not exist'); return real(tbl, ...a); };
  const g = db.get; db.get = async (tbl, ...a) => { if (tbl.startsWith('staff_')) throw new Error('relation does not exist'); return g(tbl, ...a); };
  const ins = db.insert; db.insert = async (tbl, ...a) => { if (tbl.startsWith('staff_')) throw new Error('relation does not exist'); return ins(tbl, ...a); };
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const owner = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  assert.equal((await req(base, 'GET', '/admin/products', { cookie: owner })).status, 200);
  assert.match((await req(base, 'GET', '/admin/users', { cookie: owner })).text, /staff SQL|staff tables/i);
  assert.equal((await req(base, 'POST', '/admin/login', { form: { username: 'someone', password: 'x' } })).location, '/admin/login');
});

test('dashboard: grouped nav, KPIs, attention counts and filters match the data', async (t) => {
  const db = seedDb();
  const day = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  db.tables.suppliers = [{ id: 's1', name: 'Acme Co', active: true, crm_status: 'Active' }];
  const mk = (id, over) => ({ id, supplier_id: 's1', product_name: 'P' + id, status: 'New', currency: 'USD', unit_price: 1, is_draft: false, target_stores: [], source: 'form', created_at: new Date().toISOString(), ...over });
  db.tables.products = [mk('a', { category: 'Kitchen' }), mk('b', { category: null }), mk('c', { category: 'Kitchen', status: 'Sample requested' }), mk('d', { category: 'Pet', status: 'Rejected' })];
  db.tables.crm_tasks = [{ id: 't1', supplier_id: 's1', title: 'Late one', due_date: day(-2), done: false, type: 'Follow-up' }, { id: 't2', supplier_id: 's1', title: 'Soon one', due_date: day(2), done: false, type: 'Follow-up' }, { id: 't3', supplier_id: 's1', title: 'Far away', due_date: day(30), done: false, type: 'Follow-up' }];
  db.tables.info_requests = [{ id: 'r1', ref: 'LB-1001', supplier_id: 's1', status: 'Sent', created_at: new Date().toISOString() }];
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const d = (await req(base, 'GET', '/admin', { cookie })).text;
  for (const g of ['Sourcing', 'Catalog', 'Orders', 'Operations']) assert.match(d, new RegExp(`class="nav-btn"[^>]*>${g}`));
  assert.match(d, /class="nav-link [^"]*" href="\/admin\/ai"[^>]*>AI Tools</, 'one-item group is a plain link');
  assert.match(d, /class="nav-btn"[^>]*>Orders/); assert.match(d, /<a href="\/admin\/suppliers" class="nav-btn"/, 'group name goes to the area main page');
  assert.match(d, /data-qk-open/); assert.match(d, /data-qk-pages/);
  assert.doesNotMatch(d, /class="subnav"/, 'dashboard has no section tabs');
  assert.match(d, /href="\/admin\/settings"/); assert.doesNotMatch(d, />Purchasing<|>Automations</);
  assert.match(d, /Product development &amp; sourcing overview/);
  assert.match(d, /<span>Awaiting review<\/span><b>2<\/b>/); // a and b are New
  assert.match(d, /<span>Follow-ups due<\/span><b>1<\/b>/); // one overdue, none today
  assert.match(d, /<span>Total products<\/span><b>4<\/b>/);
  assert.match(d, /Late one/); assert.match(d, /Soon one/); assert.doesNotMatch(d, /Far away/); // 7-day window
  assert.doesNotMatch(d, /Image storage/);
  assert.match(d, /Uncategorized products<\/span><b>1<\/b>/);
  assert.match(d, /Sample requests outstanding<\/span><b>1<\/b>/);
  assert.match(d, /awaiting a reply<\/span><b>1<\/b>/);
  // The links the dashboard offers show the same numbers
  const rows = (html) => (html.match(/name="ids" value="/g) || []).length;
  assert.equal(rows((await req(base, 'GET', '/admin/products?status=New', { cookie })).text), 2);
  assert.equal(rows((await req(base, 'GET', '/admin/products?uncategorized=1', { cookie })).text), 1);
  assert.equal(rows((await req(base, 'GET', '/admin/products?status=Sample%20requested', { cookie })).text), 1);
  // Date range only narrows the latest submissions
  db.tables.products[0].created_at = '2020-01-01T00:00:00.000Z';
  const old = (await req(base, 'GET', '/admin?range=7', { cookie })).text;
  assert.doesNotMatch(old, /href="\/admin\/products\/a"/); assert.match(old, /<span>Total products<\/span><b>4<\/b>/);
  // Missing data does not break the page when an optional source fails
  const real = db.list; db.list = async (tbl, ...a) => { if (tbl === 'info_requests') throw new Error('boom'); return real(tbl, ...a); };
  const bad = await req(base, 'GET', '/admin', { cookie });
  assert.equal(bad.status, 200); assert.match(bad.text, /could not be loaded/);
});

test('product workspace: five tabs, split saves, product documents and inline preview', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const login = await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } });
  const cookie = login.cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'WS Co', active: true });
  const p = await db.insert('products', { supplier_id: s.id, product_name: 'Widget', is_draft: false, status: 'New', unit_price: 2, currency: 'USD', description: 'one\ntwo', target_stores: ['Ross'], review_notes: 'keep' });
  const page = (await req(base, 'GET', `/admin/products/${p.id}`, { cookie })).text;
  for (const id of ['overview', 'costing', 'logistics', 'review', 'documents']) assert.match(page, new RegExp(`id="tab-${id}"`));
  assert.match(page, /AI review/); assert.match(page, /Find similar/); assert.match(page, /data-confirm="Archive this product/);

  // costing save must not touch review fields; review save must not touch pricing
  await req(base, 'POST', `/admin/products/${p.id}/review`, { cookie, form: { section: 'costing', our_wholesale_usd: '5', planned_qty: '1000', logistics_option_id: '' } });
  let row = db.tables.products.find((x) => x.id === p.id);
  assert.equal(row.our_wholesale_usd, 5); assert.equal(row.planned_qty, 1000); assert.deepEqual(row.target_stores, ['Ross']); assert.equal(row.review_notes, 'keep');
  await req(base, 'POST', `/admin/products/${p.id}/review`, { cookie, form: { section: 'review', stores_present: '1', status: 'Shortlisted', score: '4', review_notes: 'good' } });
  row = db.tables.products.find((x) => x.id === p.id);
  assert.equal(row.status, 'Shortlisted'); assert.equal(row.score, 4); assert.deepEqual(row.target_stores, []); assert.equal(row.our_wholesale_usd, 5); assert.equal(row.unit_price, 2);
  await req(base, 'POST', `/admin/products/${p.id}/review`, { cookie, form: { section: 'review', status: 'Rejected' } });
  row = db.tables.products.find((x) => x.id === p.id);
  assert.equal(row.status, 'Rejected'); assert.equal(row.review_notes, 'good', 'quick action leaves notes alone');

  // approved description is saved only through the explicit endpoint
  await req(base, 'POST', `/admin/products/${p.id}/description`, { cookie, form: { description: 'Clean text' } });
  assert.equal(db.tables.products.find((x) => x.id === p.id).description, 'Clean text');

  // product documents: upload, listed with category, preview inline, download, delete
  const fd = new FormData(); fd.append('kind', 'certificate'); fd.append('file', new Blob([Buffer.from('%PDF-1.4 test')]), 'cert.pdf');
  const up = await fetch(`${base}/admin/products/${p.id}/documents`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
  assert.equal(up.status, 303);
  const doc = db.tables.supplier_documents.find((d) => d.product_id === p.id);
  assert.ok(doc); assert.equal(doc.kind, 'certificate'); assert.equal(doc.name, 'cert.pdf');
  const after = (await req(base, 'GET', `/admin/products/${p.id}`, { cookie })).text;
  assert.match(after, /cert\.pdf/); assert.match(after, new RegExp(`/admin/documents/${doc.id}\\?inline=1`));
  const inl = await fetch(`${base}/admin/documents/${doc.id}?inline=1`, { headers: { cookie } });
  assert.match(inl.headers.get('content-disposition'), /^inline/); assert.equal(inl.headers.get('content-type'), 'application/pdf');
  assert.match((await fetch(`${base}/admin/documents/${doc.id}`, { headers: { cookie } })).headers.get('content-disposition'), /^attachment/);
  const bad = new FormData(); bad.append('kind', 'other'); bad.append('file', new Blob(['x']), 'run.exe');
  await fetch(`${base}/admin/products/${p.id}/documents`, { method: 'POST', headers: { cookie }, body: bad, redirect: 'manual' });
  assert.equal(db.tables.supplier_documents.filter((d) => d.product_id === p.id).length, 1, 'exe refused');
  await req(base, 'POST', `/admin/products/${p.id}/documents/${doc.id}/delete`, { cookie });
  assert.equal(db.tables.supplier_documents.filter((d) => d.product_id === p.id).length, 0);
  // packaging images: case pack and product packaging
  for (const k of ['case_pack', 'packaging']) { const pk = new FormData(); pk.append('kind', k); pk.append('file', new Blob([Buffer.from('img')]), `${k}.jpg`); await fetch(`${base}/admin/products/${p.id}/documents`, { method: 'POST', headers: { cookie }, body: pk, redirect: 'manual' }); }
  assert.deepEqual(db.tables.supplier_documents.filter((d) => d.product_id === p.id).map((d) => d.kind).sort(), ['case_pack', 'packaging']);
  const pkPage = (await req(base, 'GET', `/admin/products/${p.id}`, { cookie })).text;
  assert.match(pkPage, /Case pack image/); assert.match(pkPage, /Product packaging image/); assert.match(pkPage, /<optgroup label="Packaging">/);

  // make a photo the main one
  await db.insert('product_images', { id: 'i1', product_id: p.id, path: 'a', thumb_path: 'a', sort: 0 });
  await db.insert('product_images', { id: 'i2', product_id: p.id, path: 'b', thumb_path: 'b', sort: 1 });
  await req(base, 'POST', `/admin/products/${p.id}/photos/i2/primary`, { cookie });
  assert.equal(db.tables.product_images.find((i) => i.id === 'i2').sort, 0);
  assert.equal(db.tables.product_images.find((i) => i.id === 'i1').sort, 1);
});

test('development projects: private threads, NDA, versions, quotes, milestones and reminders', async (t) => {
  const { hashPassword } = require('../src/auth');
  const P = require('../src/projects');
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const admin = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const mk = async (name, email) => {
    const s = await db.insert('suppliers', { name, email, active: true });
    await db.insert('supplier_users', { supplier_id: s.id, email, name, status: 'active', password_hash: await hashPassword('correct horse battery') });
    const c = (await req(base, 'POST', '/login', { form: { email, password: 'correct horse battery' } })).cookies.filter((x) => x.startsWith('lb_sup=')).map((x) => x.split(';')[0]).join('; ');
    return { s, c };
  };
  const A = await mk('Factory A', 'a@a.com'); const B = await mk('Factory B', 'b@b.com');

  // create project + spec + file
  const created = await req(base, 'POST', '/admin/projects', { cookie: admin, form: { name: 'Cat fountain', category: 'Pet', summary: 'Quiet pump fountain' } });
  const proj = db.tables.dev_projects[0]; assert.match(created.location, /^\/admin\/projects\//); assert.equal(proj.ref, 'DP-1001');
  await req(base, 'POST', `/admin/projects/${proj.id}`, { cookie: admin, form: { name: 'Cat fountain', requirements: 'BPA-free PP, 2L', certifications: 'ASTM F963', extra_fields: 'Motor warranty\nRecycled %', target_price_usd: '4.5', internal_notes: 'SECRET-NOTE', nda_required: '1', status: 'Draft' } });
  assert.equal(db.tables.dev_projects[0].extra_fields.length, 2);
  const fd = new FormData(); fd.append('kind', 'drawing'); fd.append('controlling', '1'); fd.append('files', new Blob(['%PDF-1.4 d']), 'drawing-A.pdf');
  fd.append('files', new Blob(['x']), 'bad.exe');
  assert.equal((await fetch(`${base}/admin/projects/${proj.id}/files`, { method: 'POST', headers: { cookie: admin }, body: fd, redirect: 'manual' })).status, 303);
  const fd2 = new FormData(); fd2.append('kind', 'spec'); fd2.append('internal', '1'); fd2.append('files', new Blob(['internal']), 'cost-sheet.pdf');
  await fetch(`${base}/admin/projects/${proj.id}/files`, { method: 'POST', headers: { cookie: admin }, body: fd2, redirect: 'manual' });
  assert.equal(db.tables.dev_files.length, 2); assert.ok(db.tables.dev_files[0].controlling);
  // described upload (per-file meta) and later edit: pages show the description, never the file name
  const fd3 = new FormData(); fd3.append('meta', JSON.stringify([{ kind: 'image', label: 'Colour reference photo', internal: false }])); fd3.append('files', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])]), 'IMG_4471.png');
  await fetch(`${base}/admin/projects/${proj.id}/files`, { method: 'POST', headers: { cookie: admin }, body: fd3, redirect: 'manual' });
  const img = db.tables.dev_files.find((x) => x.name === 'IMG_4471.png'); assert.equal(img.kind, 'image'); assert.equal(img.label, 'Colour reference photo');
  await req(base, 'POST', `/admin/projects/${proj.id}/files/${db.tables.dev_files[0].id}/update`, { cookie: admin, form: { label: 'Housing 2D drawing rev B', kind: 'drawing', controlling: '1' } });
  assert.equal(db.tables.dev_files[0].label, 'Housing 2D drawing rev B');
  const filesTab = await req(base, 'GET', `/admin/projects/${proj.id}?tab=files`, { cookie: admin });
  assert.match(filesTab.text, /Housing 2D drawing rev B/); assert.match(filesTab.text, /Colour reference photo/); assert.doesNotMatch(filesTab.text, />\s*drawing-A\.pdf\s*</); assert.doesNotMatch(filesTab.text, />\s*IMG_4471\.png\s*</);
  db.tables.dev_files.splice(db.tables.dev_files.indexOf(img), 1);

  // invite both suppliers
  await req(base, 'POST', `/admin/projects/${proj.id}/invite`, { cookie: admin, body: new URLSearchParams([['supplier_ids', A.s.id], ['supplier_ids', B.s.id], ['message', 'Please quote']]).toString().length ? undefined : undefined, form: { supplier_ids: A.s.id, message: 'Please quote' } });
  await req(base, 'POST', `/admin/projects/${proj.id}/invite`, { cookie: admin, form: { supplier_ids: B.s.id } });
  assert.equal(db.tables.dev_invitations.length, 2); assert.equal(db.tables.dev_projects[0].status, 'Sourcing');
  const invA = db.tables.dev_invitations.find((i) => i.supplier_id === A.s.id); const invB = db.tables.dev_invitations.find((i) => i.supplier_id === B.s.id);

  // supplier A must accept the NDA first and sees only its own stuff
  const gate = await req(base, 'GET', `/portal/projects/${invA.id}`, { cookie: A.c });
  assert.match(gate.text, /Accept and continue/); assert.doesNotMatch(gate.text, /BPA-free/);
  assert.equal((await req(base, 'GET', `/portal/projects/${invA.id}/files/${db.tables.dev_files[0].id}`, { cookie: A.c })).status, 403);
  await req(base, 'POST', `/portal/projects/${invA.id}/nda`, { cookie: A.c, form: { agree: '1' } });
  const view = await req(base, 'GET', `/portal/projects/${invA.id}`, { cookie: A.c });
  assert.match(view.text, /BPA-free PP/); assert.match(view.text, /Housing 2D drawing rev B/); assert.doesNotMatch(view.text, />\s*drawing-A\.pdf\s*</); assert.match(view.text, /Motor warranty/);
  assert.doesNotMatch(view.text, /SECRET-NOTE|cost-sheet|4\.5|Factory B/);
  assert.equal(db.tables.dev_invitations.find((i) => i.id === invA.id).status, 'Viewed');
  assert.equal((await req(base, 'GET', `/portal/projects/${invA.id}/files/${db.tables.dev_files[1].id}`, { cookie: A.c })).status, 404, 'internal file hidden');
  assert.equal((await req(base, 'GET', `/portal/projects/${invB.id}`, { cookie: A.c })).status, 404, 'cannot open another supplier thread');
  assert.equal((await req(base, 'GET', `/portal/projects/${invA.id}/files/${db.tables.dev_files[0].id}`, { cookie: A.c })).status, 200);

  // question and answer
  await req(base, 'POST', `/portal/projects/${invA.id}/message`, { cookie: A.c, form: { body: 'Is wall thickness 2mm ok?' } });
  assert.equal(db.tables.dev_invitations.find((i) => i.id === invA.id).status, 'Questions');
  await req(base, 'POST', `/admin/projects/${proj.id}/suppliers/${invA.id}/message`, { cookie: admin, form: { body: 'Yes, 2mm is fine' } });
  assert.match((await req(base, 'GET', `/portal/projects/${invA.id}`, { cookie: A.c })).text, /Yes, 2mm is fine/);
  assert.doesNotMatch((await req(base, 'GET', `/admin/projects/${proj.id}/suppliers/${invB.id}`, { cookie: admin })).text, /wall thickness/, 'thread of B has no A messages');

  // quote with extra field, then revised quote
  const q1 = await req(base, 'POST', `/portal/projects/${invA.id}/quote`, { cookie: A.c, form: { currency: 'USD', incoterm: 'FOB', qty0: '1000', price0: '4.2', qty1: '3000', price1: '3.9', tooling_cost: '2500', moq: '1000', production_lead_days: '35', sample_lead_days: '10', validity_date: '2026-12-31', x_motor_warranty: '12 months' } });
  assert.equal(q1.status, 303);
  assert.equal(db.tables.dev_quotes.length, 1); assert.equal(db.tables.dev_quotes[0].custom[0].value, '12 months'); assert.equal(db.tables.dev_quotes[0].tiers.length, 2);
  assert.equal(db.tables.dev_invitations.find((i) => i.id === invA.id).status, 'Quoted');
  await req(base, 'POST', `/portal/projects/${invA.id}/quote`, { cookie: A.c, form: { currency: 'USD', qty0: '1000', price0: '4.0', x_motor_warranty: '18 months' } });
  assert.equal(db.tables.dev_quotes.at(-1).revision, 2);
  const noPrice = await req(base, 'POST', `/portal/projects/${invA.id}/quote`, { cookie: A.c, form: { qty0: '1000' } }); assert.equal(db.tables.dev_quotes.length, 2);
  // B declines, then the admin comparison shows only quoted suppliers
  await req(base, 'POST', `/portal/projects/${invB.id}/nda`, { cookie: B.c, form: { agree: '1' } });
  await req(base, 'POST', `/portal/projects/${invB.id}/decline`, { cookie: B.c, form: {} });
  assert.equal(db.tables.dev_invitations.find((i) => i.id === invB.id).status, 'Declined');
  const cmp = (await req(base, 'GET', `/admin/projects/${proj.id}?tab=quotes`, { cookie: admin })).text;
  assert.match(cmp, /Factory A/); assert.match(cmp, /Motor warranty/); assert.doesNotMatch(cmp, /Factory B/);

  // new spec version needs confirmation
  await req(base, 'POST', `/admin/projects/${proj.id}/publish`, { cookie: admin, form: { change_note: 'Wall 2.0mm', notify: '1' } });
  assert.equal(db.tables.dev_projects[0].current_version, 2);
  assert.match((await req(base, 'GET', `/portal/projects/${invA.id}`, { cookie: A.c })).text, /updated to v2/);
  await req(base, 'POST', `/portal/projects/${invA.id}/ack`, { cookie: A.c, form: {} });
  assert.equal(db.tables.dev_invitations.find((i) => i.id === invA.id).ack_version, 2);

  // milestones + reminders
  await req(base, 'POST', `/admin/projects/${proj.id}/milestones`, { cookie: admin, form: { title: 'Samples', due_date: P.addDays(P.today(), 1), remind_days: '2' } });
  await req(base, 'POST', `/admin/projects/${proj.id}/milestones`, { cookie: admin, form: { title: 'Far away', due_date: P.addDays(P.today(), 30), remind_days: '2' } });
  await req(base, 'POST', `/admin/projects/${proj.id}/milestones`, { cookie: admin, form: { title: 'Late', due_date: P.addDays(P.today(), -3) } });
  await req(base, 'POST', `/admin/projects/${proj.id}/milestones/standard`, { cookie: admin, form: {} });
  assert.equal(db.tables.dev_milestones.length, 3 + P.STD_MILESTONES.length);
  const config = { publicUrl: 'http://test' };
  const r1 = await P.runMilestoneReminders({ db, config }); assert.ok(r1.sent >= 2);
  const r2 = await P.runMilestoneReminders({ db, config }); assert.equal(r2.sent, 0, 'no duplicate notices the same day');
  const later = new Date(Date.now() + 86400_000 * 1); const r3 = await P.runMilestoneReminders({ db, config, now: later }); assert.ok(r3.sent >= 1, 'overdue repeats the next day');
  const late = db.tables.dev_milestones.find((x) => x.title === 'Late');
  await req(base, 'POST', `/admin/projects/${proj.id}/milestones/${late.id}/toggle`, { cookie: admin, form: {} });
  assert.ok(db.tables.dev_milestones.find((x) => x.id === late.id).done_at);
  for (const tab of ['spec', 'files', 'suppliers', 'quotes', 'milestones']) assert.equal((await req(base, 'GET', `/admin/projects/${proj.id}?tab=${tab}`, { cookie: admin })).status, 200, tab);
  assert.equal((await req(base, 'GET', '/admin/projects', { cookie: admin })).status, 200);
  assert.equal((await req(base, 'GET', '/portal/projects', { cookie: A.c })).status, 200);
  assert.doesNotMatch((await req(base, 'GET', '/portal/projects', { cookie: B.c })).text, /Factory A/);
});

test('business license: credit code check, upload, AI check saved on the profile', async (t) => {
  const LIC = require('../src/license');
  assert.equal(LIC.checkUSCC('91350100M000100Y43').valid, true);
  assert.equal(LIC.checkUSCC('91350100M000100Y43').province, 'Fujian');
  assert.equal(LIC.checkUSCC('91350100M000100Y44').valid, false);
  assert.equal(LIC.checkUSCC('9135').valid, false);

  const db = seedDb();
  const { server, base } = await startServer(db);
  const realFetch = global.fetch; const prevKey = process.env.ANTHROPIC_API_KEY; process.env.ANTHROPIC_API_KEY = 'test-key';
  const calls = [];
  global.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://api.anthropic.com/')) return realFetch(url, opts);
    const body = JSON.parse(opts.body); calls.push(body);
    const isLookup = body.tools.some((x) => x.type === 'web_search_20250305');
    const content = isLookup
      ? [{ type: 'web_search_tool_result', content: [{ url: 'https://www.qcc.com/firm/abc.html', title: 'Qichacha' }] }, { type: 'tool_use', name: 'record_registry', input: { found: true, registry_status_en: 'Active (存续)', name_en: 'Fujian Test Toys Co., Ltd.', name_original: '福建测试玩具有限公司', credit_code: '91350100M000100Y43', legal_representative: '张三 (Zhang San)', sources: [{ title: 'Qichacha', url: 'https://www.qcc.com/firm/abc.html' }] } }]
      : [{ type: 'tool_use', name: 'record_license', input: { is_business_license: true, credit_code: '91350100M000100Y43', name_original: '福建测试玩具有限公司', name_en: 'Fujian Test Toys Co., Ltd.', address_en: 'No. 1 Test Road, Fuzhou' } }];
    return new Response(JSON.stringify({ model: 'claude-test', content, stop_reason: 'tool_use', usage: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { server.close(); global.fetch = realFetch; if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey; });

  const admin = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Fujian Test Toys Co., Ltd.', email: 'f@t.com', country: 'China', active: true });
  const fd = new FormData(); fd.append('business_license_no', '9135 0100 M000 100Y43'); fd.append('license_file', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' }), 'license.jpg');
  assert.equal((await fetch(`${base}/admin/suppliers/${s.id}/license`, { method: 'POST', headers: { cookie: admin }, body: fd, redirect: 'manual' })).status, 303);
  let row = db.tables.suppliers.find((x) => x.id === s.id);
  assert.equal(row.business_license_no, '91350100M000100Y43'); assert.match(row.business_license_path, /^licenses\//);
  const page1 = await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie: admin });
  assert.match(page1.text, /✓ valid · Fujian/);
  assert.equal((await req(base, 'GET', `/admin/suppliers/${s.id}/license-file?inline=1`, { cookie: admin })).status, 200);

  await req(base, 'POST', `/admin/suppliers/${s.id}/license/check`, { cookie: admin, form: {} });
  row = db.tables.suppliers.find((x) => x.id === s.id);
  assert.equal(row.license_info.verdict, 'ok'); assert.equal(row.license_info.registry.registry_status_en, 'Active (存续)');
  assert.equal(calls.length, 2); assert.equal(calls[0].messages[0].content[0].type, 'image');
  const page2 = await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie: admin });
  assert.match(page2.text, /Verified by AI/); assert.match(page2.text, /No. 1 Test Road, Fuzhou/); assert.match(page2.text, /qcc\.com\/firm\/abc/); assert.match(page2.text, /Company name matches the profile/);

  // A different number typed later clears the old check
  await req(base, 'POST', `/admin/suppliers/${s.id}/license`, { cookie: admin, form: { business_license_no: '91350100M000100Y44' } });
  row = db.tables.suppliers.find((x) => x.id === s.id);
  assert.equal(row.license_info, null);
  assert.match((await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie: admin })).text, /Credit code is not valid/);
});

test('carriers: number detection and DHL / FedEx / UPS answers normalised', async (t) => {
  const CR = require('../src/carriers');
  assert.equal(CR.detect('3471 829 104'), 'dhl');
  assert.equal(CR.detect('778120439925'), 'fedex');
  assert.equal(CR.detect('1Z9X84A04127736512'), 'ups');
  assert.equal(CR.detect('SF1428339022'), null);
  const env = { ...process.env };
  Object.assign(process.env, { DHL_API_KEY: 'k', FEDEX_CLIENT_ID: 'i', FEDEX_CLIENT_SECRET: 's', UPS_CLIENT_ID: 'i', UPS_CLIENT_SECRET: 's' });
  CR._tokens.clear();
  const realFetch = global.fetch; const seen = [];
  global.fetch = async (url, opts = {}) => {
    seen.push(String(url));
    const J = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    if (/oauth\/token/.test(url)) return J({ access_token: 'tok', expires_in: 3600 });
    if (/api-eu\.dhl\.com/.test(url)) { assert.equal(opts.headers['DHL-API-Key'], 'k'); return J({ shipments: [{ id: '3471829104', status: { timestamp: '2026-11-09T09:42:00Z', statusCode: 'transit', description: 'Customs clearance status updated', location: { address: { addressLocality: 'CINCINNATI HUB - USA', countryCode: 'US' } } }, estimatedTimeOfDelivery: '2026-11-11T18:00:00Z', events: [{ timestamp: '2026-11-09T09:42:00Z', statusCode: 'transit', description: 'Customs clearance status updated', location: { address: { addressLocality: 'CINCINNATI HUB - USA' } } }, { timestamp: '2026-11-04T08:02:00Z', statusCode: 'transit', description: 'Shipment picked up', location: { address: { addressLocality: 'HUIZHOU - CHINA' } } }] }] }); }
    if (/track\/v1\/trackingnumbers/.test(url)) { assert.equal(opts.headers.authorization, 'Bearer tok'); return J({ output: { completeTrackResults: [{ trackResults: [{ latestStatusDetail: { code: 'DL', derivedCode: 'DL', description: 'Delivered', scanLocation: { city: 'LAKE FOREST', stateOrProvinceCode: 'CA', countryCode: 'US' } }, dateAndTimes: [{ type: 'ACTUAL_DELIVERY', dateTime: '2026-11-08T14:02:00-08:00' }], deliveryDetails: { receivedByName: 'M.RAKH' }, scanEvents: [{ date: '2026-11-08T14:02:00-08:00', eventType: 'DL', derivedStatusCode: 'DL', eventDescription: 'Delivered', scanLocation: { city: 'LAKE FOREST' } }] }] }] } }); }
    if (/api\/track\/v1\/details/.test(url)) return J({ trackResponse: { shipment: [{ package: [{ currentStatus: { code: '021', description: 'Out For Delivery Today' }, deliveryDate: [{ type: 'SDD', date: '20261110' }], activity: [{ date: '20261110', time: '071500', status: { type: 'I', code: 'OT', description: 'Out For Delivery Today', statusCode: '021' }, location: { address: { city: 'Irvine', stateProvince: 'CA', countryCode: 'US' } } }] }] }] } });
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; for (const k of ['DHL_API_KEY', 'FEDEX_CLIENT_ID', 'FEDEX_CLIENT_SECRET', 'UPS_CLIENT_ID', 'UPS_CLIENT_SECRET']) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; } CR._tokens.clear(); });
  const d = await CR.track('dhl', '3471829104');
  assert.equal(d.status, 'customs'); assert.equal(d.events.length, 2); assert.equal(d.eta, '2026-11-11T18:00:00Z'); assert.match(d.location, /CINCINNATI/);
  const f = await CR.track('fedex', '778120439925');
  assert.equal(f.status, 'delivered'); assert.equal(f.signedBy, 'M.RAKH'); assert.equal(f.deliveredAt, '2026-11-08T14:02:00-08:00');
  const u = await CR.track('ups', '1Z9X84A04127736512');
  assert.equal(u.status, 'out_for_delivery'); assert.equal(u.events[0].at, '2026-11-10T07:15:00'); assert.match(u.eta, /^2026-11-10/);
  assert.ok(seen.some((x) => /apis\.fedex\.com\/oauth\/token/.test(x)) && seen.some((x) => /onlinetools\.ups\.com\/security\/v1\/oauth\/token/.test(x)));
  // Tokens are reused
  const n = seen.length; await CR.track('fedex', '778120439925'); assert.equal(seen.length, n + 1);
});

test('samples: request, supplier confirms and ships, carrier tracking moves status, evaluation, reminders', async (t) => {
  const { hashPassword } = require('../src/auth');
  const S = require('../src/samples');
  const CR = require('../src/carriers');
  const db = seedDb();
  const { server, base } = await startServer(db);
  const env = { DHL_API_KEY: process.env.DHL_API_KEY };
  process.env.DHL_API_KEY = 'k'; CR._tokens.clear();
  let dhlState = 'transit';
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (!/api-eu\.dhl\.com/.test(String(url))) return realFetch(url, opts);
    const ev = [{ timestamp: '2026-11-05T08:00:00Z', statusCode: 'transit', description: 'Shipment picked up', location: { address: { addressLocality: 'HUIZHOU - CHINA' } } }];
    if (dhlState === 'delivered') ev.unshift({ timestamp: '2026-11-09T19:00:00Z', statusCode: 'delivered', description: 'Delivered', location: { address: { addressLocality: 'LAKE FOREST - USA' } } });
    return new Response(JSON.stringify({ shipments: [{ status: ev[0], events: ev, details: dhlState === 'delivered' ? { proofOfDelivery: { signed: { name: 'MARSEL' } } } : {} }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { server.close(); global.fetch = realFetch; if (env.DHL_API_KEY === undefined) delete process.env.DHL_API_KEY; else process.env.DHL_API_KEY = env.DHL_API_KEY; });

  const admin = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const sup = await db.insert('suppliers', { name: 'Melikey Silicone', email: 'm@melikey.cn', country: 'China' });
  const other = await db.insert('suppliers', { name: 'Other Co', email: 'o@o.cn' });
  const login = async (s, email) => { await db.insert('supplier_users', { supplier_id: s.id, email, name: 'X', status: 'active', password_hash: await hashPassword('correct horse battery') }); return (await req(base, 'POST', '/login', { form: { email, password: 'correct horse battery' } })).cookies.filter((x) => x.startsWith('lb_sup=')).map((x) => x.split(';')[0]).join('; '); };
  const supCookie = await login(sup, 'm@melikey.cn'); const otherCookie = await login(other, 'o@o.cn');

  // Admin requests a sample
  const created = await req(base, 'POST', '/admin/samples', { cookie: admin, form: { title: 'Teether set', supplier_id: sup.id, stage: 'PVT', qty: '3', due_ship_date: '2026-11-05', request_note: 'Pink + mint', internal_notes: 'SECRET-SMP', send_email: '1' } });
  assert.equal(created.status, 303);
  const s0 = db.tables.samples[0]; assert.equal(s0.ref, 'SMP-1001'); assert.equal(s0.status, 'Requested'); assert.equal(s0.eval_checks.length, S.DEFAULT_CHECKS.length);
  assert.match((await req(base, 'GET', '/admin/samples', { cookie: admin })).text, /Teether set/);

  // Supplier: badge, list, own sample only, internal notes hidden
  const plist = await req(base, 'GET', '/portal/samples', { cookie: supCookie });
  assert.match(plist.text, /nav-badge[^>]*>1</); assert.match(plist.text, /Teether set/);
  const pview = await req(base, 'GET', `/portal/samples/${s0.id}`, { cookie: supCookie });
  assert.equal(pview.status, 200); assert.doesNotMatch(pview.text, /SECRET-SMP/); assert.match(pview.text, /Pink \+ mint/);
  assert.equal((await req(base, 'GET', `/portal/samples/${s0.id}`, { cookie: otherCookie })).status, 404);
  assert.doesNotMatch((await req(base, 'GET', '/portal/samples', { cookie: supCookie })).text, /href="\/portal\/samples"[^>]*>(?:(?!<\/a>).)*nav-badge/, 'badge clears after opening');

  // Confirm with a fee → admin sees "Pay sample fee"
  await req(base, 'POST', `/portal/samples/${s0.id}/confirm`, { cookie: supCookie, form: { sample_fee: '30', currency: 'USD', freight_by: 'supplier', due_ship_date: '2026-11-06' } });
  let s = db.tables.samples[0]; assert.equal(s.status, 'Confirmed'); assert.equal(Number(s.sample_fee), 30);
  assert.match((await req(base, 'GET', '/admin/samples?f=action', { cookie: admin })).text, /Pay sample fee/);
  await req(base, 'POST', `/admin/samples/${s0.id}/fee-paid`, { cookie: admin, form: {} });
  assert.ok(db.tables.samples[0].fee_paid_at);

  // Ship with a DHL number (carrier detected) → first check runs immediately
  await req(base, 'POST', `/portal/samples/${s0.id}/ship`, { cookie: supCookie, form: { tracking_no: '3471 829 104', boxes: '1', weight_kg: '0.8', shipped_at: '2026-11-05' } });
  s = db.tables.samples[0];
  assert.equal(s.carrier, 'dhl'); assert.equal(s.tracking_no, '3471829104'); assert.equal(s.status, 'In transit'); assert.equal(s.tracking_status, 'in_transit');
  assert.equal(db.tables.sample_events.filter((e) => e.source === 'dhl').length, 1);
  assert.ok(s.next_check_at > s.last_checked_at, 'next check scheduled');

  // Poller: not due yet → nothing; later → delivered, signed, owner + supplier notified
  assert.equal((await S.runTracking({ db, config: { publicUrl: 'http://test' }, now: s.last_checked_at })).checked, 0);
  dhlState = 'delivered';
  assert.equal((await S.runTracking({ db, config: { publicUrl: 'http://test' }, now: '2099-01-01T00:00:00Z' })).checked, 1);
  s = db.tables.samples[0];
  assert.equal(s.status, 'Delivered'); assert.equal(s.signed_by, 'MARSEL'); assert.equal(s.next_check_at, null);
  assert.equal(db.tables.sample_events.filter((e) => e.source === 'dhl').length, 2, 'only new events stored');
  const detail = await req(base, 'GET', `/admin/samples/${s0.id}`, { cookie: admin });
  assert.match(detail.text, /Evaluate sample/); assert.match(detail.text, /Shipment picked up/);

  // Evaluate → Revise, supplier sees the result and fails
  await req(base, 'POST', `/admin/samples/${s0.id}/evaluate`, { cookie: admin, form: { label_0: 'Dimensions vs drawing', r_0: 'pass', label_1: 'Colour vs reference', r_1: 'fail', label_6: 'Drop test 1 m', r_6: 'pass', eval_notes: 'Mint is too dark', eval_score: '6', result: 'Revise', notify: '1' } });
  s = db.tables.samples[0]; assert.equal(s.status, 'Revise'); assert.equal(s.eval_checks.length, 3); assert.equal(s.eval_score, 6);
  const pres = await req(base, 'GET', `/portal/samples/${s0.id}`, { cookie: supCookie });
  assert.match(pres.text, /Mint is too dark/); assert.match(pres.text, /Colour vs reference/);
  assert.match((await req(base, 'GET', `/admin/samples/new?from=${s0.id}`, { cookie: admin })).text, /Mint is too dark/, 'revised sample request prefilled');

  // Reminders: a late, unshipped sample gets one reminder per day
  const late = await db.insert('samples', { ref: 'SMP-1002', title: 'Bib', supplier_id: sup.id, status: 'Confirmed', due_ship_date: '2026-11-01' });
  const r1 = await S.runReminders({ db, config: { publicUrl: 'http://test' }, now: '2026-11-09T18:00:00Z' });
  assert.ok(r1.sent >= 1); assert.equal(db.tables.samples.find((x) => x.id === late.id).late_reminders, 1);
  await S.runReminders({ db, config: { publicUrl: 'http://test' }, now: '2026-11-09T19:00:00Z' });
  assert.equal(db.tables.samples.find((x) => x.id === late.id).late_reminders, 1, 'not twice the same day');

  // Delete is Admin-only path rule includes samples
  assert.equal((await req(base, 'POST', `/admin/samples/${late.id}/delete`, { cookie: admin, form: {} })).status, 303);
  assert.equal(db.tables.samples.length, 1);
});

test('samples: add an already shipped sample (tracking starts, no request email)', async (t) => {
  const CR = require('../src/carriers');
  const db = seedDb(); const { server, base } = await startServer(db);
  const prev = process.env.DHL_API_KEY; process.env.DHL_API_KEY = 'k';
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => (/api-eu\.dhl\.com/.test(String(url)) ? new Response(JSON.stringify({ shipments: [{ status: { timestamp: '2026-11-08T10:00:00Z', statusCode: 'transit', description: 'Arrived at Sort Facility', location: { address: { addressLocality: 'SHENZHEN - CHINA' } } }, events: [{ timestamp: '2026-11-08T10:00:00Z', statusCode: 'transit', description: 'Arrived at Sort Facility' }] }] }), { status: 200 }) : realFetch(url, opts));
  t.after(() => { server.close(); global.fetch = realFetch; if (prev === undefined) delete process.env.DHL_API_KEY; else process.env.DHL_API_KEY = prev; CR._tokens.clear(); });
  const admin = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const sup = await db.insert('suppliers', { name: 'Kangde Silicone', email: 'k@k.cn' });
  assert.match((await req(base, 'GET', '/admin/samples/new?mode=shipped', { cookie: admin })).text, /Add shipped sample/);
  const r0 = await req(base, 'POST', '/admin/samples', { cookie: admin, form: { mode: 'shipped', title: 'Bib', supplier_id: sup.id, tracking_no: '' } });
  assert.match(r0.location, /mode=shipped/); assert.equal((db.tables.samples || []).length, 0, 'tracking number required');
  await req(base, 'POST', '/admin/samples', { cookie: admin, form: { mode: 'shipped', title: 'Bib', supplier_id: sup.id, tracking_no: '3471829104', shipped_at: '2026-11-07', sample_fee: '20', fee_paid: '1' } });
  const s = db.tables.samples[0];
  assert.equal(s.status, 'In transit'); assert.equal(s.carrier, 'dhl'); assert.ok(s.fee_paid_at); assert.equal(String(s.shipped_at).slice(0, 10), '2026-11-07');
  assert.equal(s.due_ship_date, null);
  assert.equal(db.tables.sample_events.filter((e) => e.source === 'dhl').length, 1);
});

test('samples: carrier alert emails to samples@ update the matching sample', async (t) => {
  const crypto = require('node:crypto');
  const S = require('../src/samples');
  assert.equal(S.emailStatus('UPS Update: Package Scheduled for Delivery Tomorrow'), 'in_transit');
  assert.equal(S.emailStatus('Your UPS package was delivered'), 'delivered');
  assert.equal(S.emailStatus('UPS Update: delivery attempted, package not delivered'), 'exception');
  assert.equal(S.emailStatus('Your package is out for delivery'), 'out_for_delivery');
  assert.equal(S.emailStatus('Import duties are due: action required'), 'exception');
  const db = seedDb(); const { server, base } = await startServer(db);
  const prev = process.env.MAILGUN_SIGNING_KEY; process.env.MAILGUN_SIGNING_KEY = 'mg-key';
  t.after(() => { server.close(); if (prev === undefined) delete process.env.MAILGUN_SIGNING_KEY; else process.env.MAILGUN_SIGNING_KEY = prev; });
  const sup = await db.insert('suppliers', { name: 'Lier Baby', email: 'l@l.cn' });
  const s = await db.insert('samples', { ref: 'SMP-1009', title: 'Bowl', supplier_id: sup.id, status: 'Shipped', carrier: 'ups', tracking_no: '1Z9X84A04127736512' });
  const post = async (path, fields) => {
    const ts = String(Math.floor(Date.now() / 1000)); const token = 'tok' + Math.random();
    const body = new URLSearchParams({ timestamp: ts, token, signature: crypto.createHmac('sha256', 'mg-key').update(ts + token).digest('hex'), ...fields });
    return (await fetch(base + path, { method: 'POST', body })).json();
  };
  const r1 = await post('/hooks/mailgun-inbound', { recipient: 'samples@in.lulyboo.space', from: 'UPS <mcinfo@ups.com>', subject: 'UPS Update: Package Scheduled for Delivery Tuesday, 11/10/2026', 'body-plain': 'Tracking Number: 1Z9X 84A0 4127 7365 12\nScheduled Delivery: Tuesday 11/10/2026', 'Message-Id': '<a1@ups.com>' });
  assert.equal(r1.matched, true); assert.equal(db.tables.samples.find((x) => x.id === s.id).status, 'In transit');
  const again = await post('/hooks/mailgun-samples', { from: 'UPS <mcinfo@ups.com>', subject: 'UPS Update: Package Scheduled for Delivery Tuesday, 11/10/2026', 'body-plain': '1Z9X84A04127736512', 'Message-Id': '<a1@ups.com>' });
  assert.equal(again.updated.length, 0, 'same email is not applied twice');
  await post('/hooks/mailgun-samples', { from: 'UPS <mcinfo@ups.com>', subject: 'Your UPS Package was delivered', 'body-plain': 'Tracking Number 1Z9X84A04127736512 delivered at front door', 'Message-Id': '<a2@ups.com>' });
  const row = db.tables.samples.find((x) => x.id === s.id);
  assert.equal(row.status, 'Delivered'); assert.ok(row.delivered_at);
  assert.equal(db.tables.sample_events.filter((e) => e.source === 'email').length, 2);
  const none = await post('/hooks/mailgun-samples', { subject: 'Random', 'body-plain': 'nothing here' });
  assert.equal(none.matched, false);
  const bad = await fetch(base + '/hooks/mailgun-samples', { method: 'POST', body: new URLSearchParams({ timestamp: '1', token: 'x', signature: 'y', subject: 'x' }) });
  assert.equal(bad.status, 404);
});

test('import: a non-standard supplier file (proforma invoice) is read by AI, reviewed, then imported with its pictures', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db);
  const prevKey = process.env.ANTHROPIC_API_KEY; process.env.ANTHROPIC_API_KEY = 'test-key';
  const realFetch = global.fetch; let sent = null;
  global.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://api.anthropic.com/')) return realFetch(url, opts);
    sent = JSON.parse(opts.body);
    const p = (row, name, size, price, mat) => ({ source_row: row, product_name: name, supplier_sku: name.slice(0, 5), product_size_cm: size, materials: mat, hs_code: '7323.93.00', packaging_type: 'opp bag', unit_price: price, category: 'Pet' });
    const input = { document_type: 'proforma invoice', currency: 'CNY', incoterm: 'EXW', payment_terms: '100% T/T before delivery', products: [
      p(11, 'PA602 stainless steel pet bowl, anti-slip rubber ring, 18 cm', '18x18x3.9', 5, 'SS201, rubber'), p(12, 'PA602 stainless steel pet bowl, anti-slip rubber ring, 22 cm', '22x22x4.6', 7, 'SS201, rubber'),
      p(13, 'PA855 pet bowl, half silicone base, 14 cm', '14x14x4.3', 9, 'SS201, silicone'), p(14, 'PA855 pet bowl, half silicone base, 18 cm', '18x18x5.6', 12, 'SS201, silicone'),
      p(15, 'PA851 pet bowl, silicone base, 14 cm', '14x14x4.3', 9.5, 'SS201, silicone'), p(16, 'PA851 pet bowl, silicone base, 18 cm', '18x18x5.6', 12.5, 'SS201, silicone')], skipped: ['Freight charge 25 RMB', 'Total 80 RMB'] };
    return new Response(JSON.stringify({ model: 'claude-test', content: [{ type: 'tool_use', name: 'record_products', input }], stop_reason: 'tool_use', usage: {} }), { status: 200 });
  };
  t.after(() => { server.close(); global.fetch = realFetch; if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey; });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Guangdong Youdeshun Technology' });
  const fd = new FormData(); fd.append('file', new Blob([fs.readFileSync(path.join(__dirname, 'fixtures', 'proforma_invoice.xlsx'))]), 'Sample_PI.xlsx');
  const res = await fetch(`${base}/admin/suppliers/${s.id}/import`, { method: 'POST', headers: { cookie }, body: fd });
  const page = await res.text();
  assert.match(page, /Read by AI from a proforma invoice/); assert.match(page, /Freight charge/);
  assert.match(sent.messages[0].content.at(-1).text, /R11: +\| 1 \| PA602 \| PA602 Pet bowl/, 'the sheet is sent as numbered rows');
  const token = /name="token" value="([0-9a-f]+)"/.exec(page)[1];
  const rns = [...new Set([...page.matchAll(/name="use_(\d+)"/g)].map((x) => x[1]))];
  assert.deepEqual(rns, ['11', '12', '13', '14', '15', '16']);
  const f2 = new URLSearchParams({ token }); for (const rn of rns) f2.set(`use_${rn}`, '1');
  const ok = await req(base, 'POST', `/admin/suppliers/${s.id}/import/confirm`, { cookie, form: f2 });
  assert.match(ok.text, /<strong>6<\/strong> products added/);
  const made = db.tables.products.filter((x) => x.supplier_id === s.id);
  assert.equal(made.length, 6); assert.equal(made[0].currency, 'CNY'); assert.equal(made[0].incoterm, 'EXW'); assert.equal(Number(made[0].unit_price), 5);
  assert.equal(made[0].units_per_carton ?? null, null, '"opp bag" is not read as a carton quantity');
  assert.ok((db.tables.product_images || []).length >= 6, 'pictures from the sheet are attached');
});

test('supplier page: SKU column and follow-ups link to their request', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const login = await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } });
  const cookie = login.cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Youdeshun', status: 'active' });
  await db.insert('products', { supplier_id: s.id, product_name: 'PA602 Pet bowl, 18 cm', supplier_sku: 'PA602', category: 'Pet', status: 'New', unit_price: 5, currency: 'CNY' });
  const r = await db.insert('info_requests', { ref: 'LB-1042', supplier_id: s.id, status: 'Sent' });
  const today = new Date().toISOString().slice(0, 10);
  await db.insert('crm_tasks', { title: 'Follow up specs', supplier_id: s.id, request_id: r.id, type: 'Follow-up', due_date: today, status: 'open' });
  await db.insert('crm_tasks', { title: 'Check LB-1042 answers', supplier_id: s.id, type: 'Follow-up', due_date: today, status: 'open' });
  const pg = await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie });
  assert.equal(pg.status, 200);
  assert.match(pg.text, /<th>SKU<\/th>/);
  assert.match(pg.text, /class="sku-cell">PA602</);
  assert.match(pg.text, />Pet bowl, 18 cm</);
  assert.equal((pg.text.match(new RegExp(`href="/admin/requests/${r.id}">Open LB-1042`, 'g')) || []).length, 2);
  const crm = await req(base, 'GET', '/admin/crm', { cookie });
  assert.match(crm.text, /Open LB-1042/);
});

test('resend invitation: a rejected email keeps the new link and shows the reason', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  const realFetch = global.fetch, oldKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = 're_test';
  global.fetch = async (url, opts) => String(url).includes('api.resend.com')
    ? new Response(JSON.stringify({ statusCode: 403, message: 'The lulyboo.space domain is not verified' }), { status: 403 })
    : realFetch(url, opts);
  t.after(() => { global.fetch = realFetch; if (oldKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = oldKey; server.close(); });
  const login = await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } });
  const cookie = login.cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Fubon', status: 'active' });
  const u = await db.insert('supplier_users', { supplier_id: s.id, email: 'sales-06@fubon.test', status: 'invited' });
  const r = await req(base, 'POST', `/admin/supplier-users/${u.id}/invite`, { cookie });
  assert.equal(r.status, 303);
  assert.equal(r.location, `/admin/suppliers/${s.id}`);
  const pg = await req(base, 'GET', r.location, { cookie: [cookie, ...r.cookies.map((c) => c.split(';')[0])].join('; ') });
  assert.match(pg.text, /NOT sent: The lulyboo\.space domain is not verified \(email service 403\)/);
  assert.match(pg.text, /\/s\/[A-Za-z0-9_-]{20,}/);
  assert.ok((await db.get('supplier_users', u.id)).invite_expires_at > new Date().toISOString());
});

test('development threads by email: supplier reply is summarised, posted with name and time, relayed both ways', async (t) => {
  process.env.MAILGUN_SIGNING_KEY = 'mg-key'; process.env.RESEND_API_KEY = 're_test'; process.env.ANTHROPIC_API_KEY = 'sk-test'; process.env.REQUEST_CC = 'marsel@lulyboo.com';
  const realFetch = global.fetch; const sent = [];
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'em_' + sent.length }), { status: 200 }); }
    if (u.includes('api.anthropic.com')) return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_email_summary', input: { summary: 'Teether is 9 x 6 cm, food-grade silicone. Asks for the target price.', language: 'Chinese', questions: ['What is the target price?'], commitments: ['Samples ship Nov 20'] } }] }), { status: 200 });
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; for (const k of ['MAILGUN_SIGNING_KEY', 'RESEND_API_KEY', 'ANTHROPIC_API_KEY', 'REQUEST_CC']) delete process.env[k]; server.close(); });
  const DE = require('../src/dev-email');
  const crypto = require('node:crypto');
  const s = await db.insert('suppliers', { name: 'Milky Way Rubber', email: 'li@milkyway.example' });
  const p = await db.insert('dev_projects', { ref: 'DP-1001', name: 'Salon Teether Set - 3PC', status: 'Sourcing', current_version: 1 });
  const inv = await db.insert('dev_invitations', { project_id: p.id, supplier_id: s.id, status: 'Invited', ack_version: 1 });
  const addr = DE.threadAddress(); const code = DE.threadCode(p, inv);
  assert.equal(addr, 'projects@in.lulyboo.space'); assert.match(code, /^DP-1001-[0-9A-F]{4}$/);
  const other = await db.insert('suppliers', { name: 'Other Co', email: 'ann@other.example' });
  await db.insert('dev_invitations', { project_id: p.id, supplier_id: other.id, status: 'Invited', ack_version: 1 });
  const post = (fields, files = []) => {
    const ts = String(Math.floor(Date.now() / 1000)); const token = 'tok' + Math.random();
    const fd = new FormData();
    for (const [k, v] of Object.entries({ timestamp: ts, token, signature: crypto.createHmac('sha256', 'mg-key').update(ts + token).digest('hex'), ...fields })) fd.append(k, v);
    for (const [n, buf, type] of files) fd.append('attachment-1', new Blob([buf], { type }), n);
    return fetch(`${base}/hooks/mailgun-inbound`, { method: 'POST', body: fd }).then((r) => r.json());
  };
  const date = new Date(Math.floor(Date.now() / 60000) * 60000 - 3 * 3600_000).toUTCString();
  const j = await post({ from: 'Li Kuan <li@milkyway.example>', recipient: addr, subject: `Re: [Lulyboo ${code}] New message`, 'stripped-text': '尺寸 9x6cm，食品级硅胶。目标价格是多少？', 'body-plain': '尺寸 9x6cm，食品级硅胶。目标价格是多少？\n\n> earlier', Date: date, 'Message-Id': '<m1@milkyway>' },
    [['drawing.pdf', Buffer.alloc(30000, 1), 'application/pdf'], ['image001.png', Buffer.alloc(800, 1), 'image/png']]);
  assert.equal(j.matched, true); assert.equal(j.direction, 'supplier');
  const msgs = db.tables.dev_messages;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].author, 'Li Kuan');
  assert.equal(msgs[0].created_at, new Date(date).toISOString());
  assert.match(msgs[0].body, /food-grade silicone/);
  assert.equal(msgs[0].source, 'email'); assert.equal(msgs[0].email.from, 'li@milkyway.example');
  assert.equal(msgs[0].attachments.length, 1); assert.equal(msgs[0].attachments[0].name, 'drawing.pdf');
  assert.equal((await db.get('dev_invitations', inv.id)).status, 'Questions');
  // owners get the summary, with Reply-To on the thread
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].to, ['marsel@lulyboo.com']); assert.equal(sent[0].reply_to, addr);
  assert.match(sent[0].html, /food-grade silicone/); assert.ok(sent[0].subject.startsWith(`[${code}] Milky Way Rubber: New message`));
  // Mailgun retry: no duplicate
  await post({ from: 'Li Kuan <li@milkyway.example>', recipient: addr, subject: 'Re: x', 'stripped-text': 'again', Date: date, 'Message-Id': '<m1@milkyway>' });
  assert.equal(db.tables.dev_messages.length, 1);

  // Owner replies from their inbox to the thread address → logged as Lulyboo and relayed to the supplier
  const j2 = await post({ from: 'Marsel <marsel@lulyboo.com>', recipient: addr, subject: `RE: [${code}] Milky Way Rubber: New message`, 'stripped-text': 'Target is $0.80 at 5k pcs.', 'Message-Id': '<m2@lulyboo>' });
  assert.equal(j2.direction, 'admin');
  assert.equal(db.tables.dev_messages[1].author, 'Marsel');
  assert.equal(sent.length, 2); assert.deepEqual(sent[1].to, ['li@milkyway.example']); assert.equal(sent[1].reply_to, addr);
  assert.match(sent[1].text, /Target is \$0\.80/); assert.equal(sent[1].subject, `[Lulyboo ${code}] New message`);

  // Owner wrote to the supplier directly with only the project number and CC'd the mailbox → matched by recipient, logged, not sent twice
  await post({ from: 'marsel@lulyboo.com', recipient: addr, To: 'li@milkyway.example', Cc: addr, subject: 'DP-1001 tooling', 'stripped-text': 'Please confirm tooling cost.', 'Message-Id': '<m3@lulyboo>' });
  assert.equal(db.tables.dev_messages.length, 3); assert.equal(db.tables.dev_messages[2].invitation_id, inv.id); assert.equal(sent.length, 2);
  // Supplier writes a new email with just the project number from their company address → matched by sender
  const j4 = await post({ from: 'Wang <wang@milkyway.example>', recipient: addr, subject: 'About DP-1001 colours', 'stripped-text': 'Pantone codes attached.', 'Message-Id': '<m4@milkyway>' });
  assert.equal(j4.how, 'project'); assert.equal(db.tables.dev_messages[3].author, 'Wang');

  // Forged code: not matched
  const bad = await post({ from: 'x@evil.example', recipient: addr, subject: 'Re: [Lulyboo DP-1001-0000] hi', 'stripped-text': 'x' });
  assert.notEqual(bad.dev, true); assert.equal(db.tables.dev_messages.length, 4);

  // Admin page shows the email badge, AI points and the thread address
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const pg = await req(base, 'GET', `/admin/projects/${p.id}/suppliers/${inv.id}`, { cookie });
  assert.match(pg.text, /✉ email · AI summary/);
  assert.match(pg.text, /What is the target price\?/);
  assert.match(pg.text, /Original email \(Chinese\)/);
  assert.ok(pg.text.includes(addr)); assert.ok(pg.text.includes(`[${code}]`));
});

test('request log: AI summary is made in the background and shown first; original email with addresses on demand', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch; let calls = 0;
  global.fetch = async (url, opts) => String(url).includes('api.anthropic.com')
    ? (calls++, new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_message_summary', input: { headline: 'RFQ for padded potty seat, target $1.50-2.50 FOB', summary: 'Asks for real prices.', facts: [{ label: 'Target price', value: 'USD 1.50-2.50 FOB' }], sections: [{ title: 'Asked to quote', items: ['FOB at 1,000 / 3,000 / 5,000 / 10,000 pcs'] }], open_questions: ['Existing tooling or new moulds?'] } }] }), { status: 200 }))
    : realFetch(url, opts);
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Gica Baby' });
  const r = await db.insert('info_requests', { supplier_id: s.id, ref: 'LB-1100', kind: 'rfq', subject: 'RFQ: Padded potty seat', status: 'Sent' });
  const long = 'RFQ with product photo for a padded potty training seat: soft padded cushion inside a hard PP shell, two large curved side handles, raised front splash guard. Stated target up to USD 2.50 per piece FOB.';
  await db.insert('info_request_messages', { request_id: r.id, direction: 'out', to_emails: ['sales@gica.example'], subject: 'RFQ: Padded potty seat', body: long });
  const first = await req(base, 'GET', `/admin/requests/${r.id}`, { cookie });
  assert.match(first.text, /Preparing AI summaries/);
  assert.match(first.text, /soft padded cushion/);              // readable text meanwhile
  for (let i = 0; i < 50 && !db.tables.info_request_messages[0].ai; i++) await new Promise((x) => setTimeout(x, 20));
  const st = await (await fetch(`${base}/admin/requests/${r.id}/ai-status`, { headers: { cookie } })).json();
  assert.deepEqual(st, { pending: 0, missing: 0 });
  const pg = await req(base, 'GET', `/admin/requests/${r.id}`, { cookie });
  assert.doesNotMatch(pg.text, /Preparing AI summaries/);
  assert.match(pg.text, /RFQ for padded potty seat, target \$1\.50-2\.50 FOB/);
  assert.match(pg.text, /<dt>Target price<\/dt><dd>USD 1\.50-2\.50 FOB<\/dd>/);
  assert.match(pg.text, /Existing tooling or new moulds\?/);
  assert.match(pg.text, /Show original email/); assert.match(pg.text, /<dt>To<\/dt><dd>sales@gica\.example<\/dd>/);
  assert.equal(calls, 1);
});

test('sailing schedules: DCSA carrier API, forwarder file read by AI, email, month page', async (t) => {
  const SC = require('../src/schedules');
  const ENV = { DCSA_CMDU_URL: 'https://api.cma.example/v1/point-to-point-routes', DCSA_CMDU_KEY: 'k1', ANTHROPIC_API_KEY: 'sk-test', MAILGUN_SIGNING_KEY: 'mg-key', RESEND_API_KEY: 're_test', REQUEST_CC: 'marsel@lulyboo.com' };
  Object.assign(process.env, ENV);
  const realFetch = global.fetch; const calls = [];
  const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.cma.example/')) {
      calls.push({ u, key: opts.headers?.['API-Key'] });
      const q = new URL(u).searchParams;
      if (q.get('placeOfReceipt') !== 'CNNGB' || q.get('placeOfDelivery') !== 'USLGB') return new Response('[]', { status: 200 });
      return new Response(JSON.stringify([{ placeOfReceipt: { facility: { UNLocationCode: 'CNNGB' }, dateTime: `${d(5)}T10:00:00Z` }, placeOfDelivery: { facility: { UNLocationCode: 'USLGB' }, dateTime: `${d(25)}T08:00:00Z` }, transitTime: 20,
        cutOffTimes: [{ cutOffDateTimeCode: 'FCO', cutOffDateTime: `${d(3)}T12:00:00Z` }, { cutOffDateTimeCode: 'DCO', cutOffDateTime: `${d(2)}T12:00:00Z` }],
        legs: [{ sequenceNumber: 1, transport: { modeOfTransport: 'VESSEL', vessel: { name: 'CMA CGM T. ROOSEVELT', vesselIMONumber: '9780859' }, servicePartners: [{ carrierCode: 'CMDU', carrierServiceName: 'PRX', carrierExportVoyageNumber: '0PE7XE1MA' }] },
          departure: { location: { UNLocationCode: 'CNNGB' }, dateTime: `${d(5)}T10:00:00Z` }, arrival: { location: { UNLocationCode: 'USLGB' }, dateTime: `${d(25)}T08:00:00Z` } }] }]), { status: 200 });
    }
    if (u.includes('api.anthropic.com')) {
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_sailings', input: { forwarder: 'Sunrise Logistics', sailings: [
        { carrier: 'COSCO SHIPPING', service: 'AAC', vessel: 'COSCO ITALY', voyage: '123E', origin_port: 'Ningbo', destination_port: 'Los Angeles', etd: d(4), eta: d(20), cy_cutoff: d(2) },
        { carrier: 'OOCL', vessel: 'OOCL TOKYO', voyage: '045E', origin_port: 'Nansha', destination_port: 'Long Beach', etd: d(6), eta: d(24), via: 'Busan' },
        { carrier: 'Matson', vessel: 'MANUKAI', voyage: '301', origin_port: 'Shanghai', destination_port: 'Long Beach', etd: d(7), transit_days: 11 },
        { carrier: 'HMM', origin_port: 'Busan', destination_port: 'Seattle', etd: d(8) },
      ] } }] }), { status: 200 });
    }
    if (u.includes('api.resend.com')) return new Response('{"id":"x"}', { status: 200 });
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; for (const k of Object.keys(ENV)) delete process.env[k]; server.close(); });

  assert.equal(SC.portCode('Nansha'), 'CNCAN'); assert.equal(SC.portCode('CNNBG'), 'CNNGB'); assert.equal(SC.carrierName('COSCO SHIPPING LINES'), 'COSCO');
  // Carrier API: 4 origins × 2 destinations = 8 requests, one sailing found
  const r = await SC.runRefresh({ db });
  assert.equal(calls.length, 8); assert.equal(calls[0].key, 'k1'); assert.equal(r.added, 1);
  const api = db.tables.sailings[0];
  assert.equal(api.carrier, 'CMA CGM'); assert.equal(api.vessel, 'CMA CGM T. ROOSEVELT'); assert.equal(api.voyage, '0PE7XE1MA'); assert.equal(api.transit_days, 20);
  assert.equal(api.cy_cutoff, d(3)); assert.equal(api.direct, true); assert.equal(api.source, 'api');
  // Weekly: a second run within the week makes no requests for lanes that have fresh data
  await SC.runRefresh({ db }); assert.equal(calls.length, 8 + 7);

  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  // Forwarder file uploaded on the page
  const fd = new FormData();
  fd.append('file', new Blob(['Carrier,Vessel,Voyage,POL,POD,ETD,ETA\nCOSCO,COSCO ITALY,123E,Ningbo,LA,x,y\n'], { type: 'text/csv' }), 'sunrise-nov.csv');
  const up = await fetch(`${base}/admin/logistics/schedules/import`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  assert.equal(up.status, 303);
  assert.equal(db.tables.sailings.length, 4);                           // HMM Busan→Seattle skipped
  const oocl = db.tables.sailings.find((s) => s.carrier === 'OOCL');
  assert.equal(oocl.origin, 'CNCAN'); assert.equal(oocl.direct, false); assert.equal(oocl.via, 'Busan'); assert.equal(oocl.source_name, 'Sunrise Logistics');
  assert.equal(db.tables.sailings.find((s) => s.carrier === 'Matson').eta, null);
  // Same schedule again: updated, not duplicated
  const fd2 = new FormData(); fd2.append('text', 'COSCO COSCO ITALY 123E Ningbo → LA ... (same schedule pasted)');
  await fetch(`${base}/admin/logistics/schedules/import`, { method: 'POST', body: fd2, headers: { cookie }, redirect: 'manual' });
  assert.equal(db.tables.sailings.length, 4);

  // Month page
  const month = d(5).slice(0, 7);
  const pg = await req(base, 'GET', `/admin/logistics/schedules?month=${month}`, { cookie });
  assert.equal(pg.status, 200);
  assert.match(pg.text, /CMA CGM T\. ROOSEVELT/); assert.match(pg.text, /Connected/); assert.match(pg.text, /schedules@in\.lulyboo\.space/);
  const only = await req(base, 'GET', `/admin/logistics/schedules?month=${month}&from=CNCAN&direct=1`, { cookie });
  assert.doesNotMatch(only.text, /OOCL TOKYO/);

  // Undo the upload batch
  const b = db.tables.sailings.find((s) => s.carrier === 'Matson').batch;
  await fetch(`${base}/admin/logistics/schedules/batch/${b}/delete`, { method: 'POST', headers: { cookie }, redirect: 'manual' });
  assert.equal(db.tables.sailings.length, 1); assert.equal(db.tables.sailings[0].source, 'api');

  // Forwarded email to schedules@
  const crypto = require('node:crypto');
  const ts = String(Math.floor(Date.now() / 1000)); const token = 'tok-sch';
  const ef = new FormData();
  for (const [k, v] of Object.entries({ timestamp: ts, token, signature: crypto.createHmac('sha256', 'mg-key').update(ts + token).digest('hex'), from: 'ops@sunrise.example', recipient: 'schedules@in.lulyboo.space', subject: 'Dec schedule', 'body-plain': 'see attached' })) ef.append(k, v);
  ef.append('attachment-1', new Blob([Buffer.alloc(5000, 65)], { type: 'application/pdf' }), 'Sunrise-Dec.pdf');
  const ej = await (await fetch(`${base}/hooks/mailgun-inbound`, { method: 'POST', body: ef })).json();
  assert.equal(ej.schedules, true); assert.equal(ej.added, 3);
  assert.equal(db.tables.sailings.filter((s) => s.source === 'email').length, 3);
});

test('sailing schedules: Maersk Point-to-Point Schedules adapter', async (t) => {
  process.env.MAERSK_CONSUMER_KEY = 'mk-1';
  const realFetch = global.fetch; const seen = [];
  global.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.host !== 'api.maersk.com') return realFetch(url, opts);
    seen.push({ path: u.pathname, q: Object.fromEntries(u.searchParams), key: opts.headers['Consumer-Key'] });
    if (u.searchParams.get('collectionOriginCityName') !== 'Ningbo' || u.searchParams.get('deliveryDestinationCityName') !== 'Los Angeles') return new Response('{"oceanProducts":[]}', { status: 200 });
    const dep = new Date(Date.now() + 6 * 864e5).toISOString(); const arr = new Date(Date.now() + 26 * 864e5).toISOString();
    return new Response(JSON.stringify({ oceanProducts: [{ vesselOperatorCarrierCode: 'MAEU', transportSchedules: [{ departureDateTime: dep, arrivalDateTime: arr, transitTime: 28800,
      facilities: { collectionOrigin: { cityName: 'Ningbo', UNLocationCode: 'CNNGB' }, deliveryDestination: { cityName: 'Los Angeles', UNLocationCode: 'USLAX' } },
      firstDepartureVessel: { vesselName: 'MAERSK EMDEN', vesselIMONumber: '9456771' },
      transportLegs: [{ departureDateTime: dep, arrivalDateTime: arr, facilities: { startLocation: { UNLocationCode: 'CNNGB' }, endLocation: { UNLocationCode: 'USLAX', cityName: 'Los Angeles' } }, transport: { transportMode: 'MVS', vessel: { vesselName: 'MAERSK EMDEN', vesselIMONumber: '9456771' }, carrierServiceName: 'TP6', carrierDepartureVoyageNumber: '446E' } }] }] }] }), { status: 200 });
  };
  t.after(() => { global.fetch = realFetch; delete process.env.MAERSK_CONSUMER_KEY; });
  const SC = require('../src/schedules');
  const db = seedDb();
  assert.equal(SC.apiSources().find((x) => x.code === 'MAEU').configured, true);
  const r = await SC.runRefresh({ db });
  assert.equal(seen.length, 8); assert.equal(seen[0].path, '/products/ocean-products'); assert.equal(seen[0].key, 'mk-1');
  assert.equal(seen[0].q.vesselOperatorCarrierCode, 'MAEU'); assert.match(seen[0].q.dateRange, /^P\dW$/);
  assert.equal(r.added, 1);
  const s = db.tables.sailings[0];
  assert.equal(s.carrier, 'Maersk'); assert.equal(s.vessel, 'MAERSK EMDEN'); assert.equal(s.voyage, '446E'); assert.equal(s.service, 'TP6'); assert.equal(s.transit_days, 20); assert.equal(s.destination, 'USLAX');
});

test('RFQ reply without an LB number is matched by sender and subject', async (t) => {
  process.env.MAILGUN_SIGNING_KEY = 'mg-key';
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { delete process.env.MAILGUN_SIGNING_KEY; server.close(); });
  const s = await db.insert('suppliers', { name: 'Taizhou Xinhaosheng', email: 'elina@wlhaosheng.example' });
  const other = await db.insert('info_requests', { ref: 'LB-1030', supplier_id: s.id, kind: 'rfq', subject: 'RFQ: Bath seat', status: 'Sent', to_emails: ['elina@wlhaosheng.example'], created_at: '2026-11-09T01:00:00Z' });
  const r = await db.insert('info_requests', { ref: 'LB-1031', supplier_id: s.id, kind: 'rfq', subject: 'RFQ: Padded potty training seat with handles, splash guard and hanging clip (photo attached)', status: 'Sent', to_emails: ['elina@wlhaosheng.example'], created_at: '2026-11-08T01:00:00Z' });
  const crypto = require('node:crypto');
  const ts = String(Math.floor(Date.now() / 1000)); const token = 'tok-rfq';
  const fd = new FormData();
  for (const [k, v] of Object.entries({ timestamp: ts, token, signature: crypto.createHmac('sha256', 'mg-key').update(ts + token).digest('hex'), from: 'elina <sales@wlhaosheng.example>', recipient: 'rfq@in.lulyboo.space', subject: 'Re: RFQ: Padded potty training seat with handles, splash guard and hanging clip (photo attached)', 'body-plain': 'Please see the attached quotation. MOQ 2000pcs.' })) fd.append(k, v);
  const j = await (await fetch(`${base}/hooks/mailgun-inbound`, { method: 'POST', body: fd })).json();
  assert.equal(j.matched, true);
  const msgs = db.tables.info_request_messages.filter((m) => m.direction === 'in');
  assert.equal(msgs.length, 1); assert.equal(msgs[0].request_id, r.id);   // same domain, subject picks LB-1031 over the newer LB-1030
  assert.notEqual(msgs[0].request_id, other.id);
});

test('RFQ API: reserve a reference first so the email subject carries it', async (t) => {
  process.env.INTEGRATION_API_KEY = 'k'.repeat(32);
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { delete process.env.INTEGRATION_API_KEY; server.close(); });
  const call = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${'k'.repeat(32)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, j: await r.json() }));
  const sup = { name: 'Taizhou Xinhaosheng', email: 'elina@wlhaosheng.example' };
  const r1 = await call('/api/v1/rfq/reserve', { supplier: sup, title: 'RFQ: Padded potty seat', external_id: 'tg-77' });
  assert.equal(r1.status, 201); assert.match(r1.j.ref, /^LB-\d+$/); assert.equal(r1.j.subject_tag, `[${r1.j.ref}]`);
  const again = await call('/api/v1/rfq/reserve', { supplier: sup, external_id: 'tg-77' });
  assert.equal(again.j.ref, r1.j.ref);                                               // retry-safe
  assert.equal(db.tables.info_requests.length, 1); assert.equal(db.tables.info_requests[0].status, 'Draft');
  const rec = await call('/api/v1/rfq', { ref: r1.j.ref, supplier: sup, title: `[${r1.j.ref}] RFQ: Padded potty seat`, channel: 'Email', message: 'Please quote.', external_id: 'tg-77' });
  assert.equal(rec.status, 201); assert.equal(rec.j.ref, r1.j.ref);
  assert.equal(db.tables.info_requests.length, 1); assert.equal(db.tables.info_requests[0].status, 'Sent');
  assert.equal(db.tables.info_request_messages.length, 1);
  const bad = await call('/api/v1/rfq', { ref: 'LB-9999', supplier: sup, title: 'x' });
  assert.equal(bad.status, 400);
  // Recording without reserving still works as before
  const plain = await call('/api/v1/rfq', { supplier: sup, title: 'RFQ: Bath seat' });
  assert.equal(plain.status, 201); assert.notEqual(plain.j.ref, r1.j.ref);
});

test('sailing schedules: COSCO open platform (HMAC-signed) adapter', async (t) => {
  const SC = require('../src/schedules');
  const crypto = require('node:crypto');
  process.env.COSCO_API_KEY = 'ak'; process.env.COSCO_SECRET_KEY = 'sk';
  process.env.COSCO_CITY_IDS = JSON.stringify({ CNNGB: '111', CNYTN: '222', CNCAN: '333', USLGB: '444', USLAX: '555' });
  const realFetch = global.fetch; const seen = [];
  const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  global.fetch = async (url, opts = {}) => {
    if (!String(url).startsWith('https://api.lines.coscoshipping.com/')) return realFetch(url, opts);
    const h = opts.headers; const body = JSON.parse(opts.body.toString());
    // verify the signature like the gateway would (path request-line)
    const expect = crypto.createHmac('sha1', 'sk').update(`X-Coscon-Date: ${h['X-Coscon-Date']}\nX-Coscon-Digest: ${h['X-Coscon-Digest']}\nX-Coscon-Content-Md5: ${h['X-Coscon-Content-Md5']}\nPOST /service/info/schedule HTTP/1.1`).digest('base64');
    if (!h['X-Coscon-Authorization'].includes(`signature="${expect}"`)) return new Response('{"message":"bad sig"}', { status: 401 });
    assert.equal(h['X-Coscon-Digest'], `SHA-256=${crypto.createHash('sha256').update(opts.body).digest('base64')}`);
    seen.push(body);
    if (body.originCityUuid !== '111' || body.destinationCityUuid !== '444') return new Response(JSON.stringify({ code: 0, message: 'success', data: { content: { conditions: {} } } }), { status: 200 });
    return new Response(JSON.stringify({ code: 0, message: 'success', data: { content: { shortestTransitTime: '16', data: [
      { id: '1', firstPol: 'Ningbo', lastPod: 'Long Beach', transitTime: '16', schedules: [{ service: 'AAC', vessel: 'COSCO ITALY', voyage: '123', dir: 'E', extVoyage: '123E', cutOff: `${d(3)} 12:00`, pol: 'Ningbo', etd: d(5), pod: 'Long Beach', eta: d(21), transitTime: '16', siCutoff: `${d(2)} 17:00` }] },
      { id: '2', firstPol: 'Ningbo', lastPod: 'Long Beach', transitTime: '24', schedules: [{ service: 'X1', vessel: 'FEEDER A', extVoyage: '01N', pol: 'Ningbo', etd: d(6), pod: 'Busan', eta: d(8) }, { service: 'PSW', vessel: 'COSCO SPAIN', extVoyage: '77E', pol: 'Busan', etd: d(9), pod: 'Long Beach', eta: d(30) }] },
    ] } } }), { status: 200 });
  };
  t.after(() => { global.fetch = realFetch; for (const k of ['COSCO_API_KEY', 'COSCO_SECRET_KEY', 'COSCO_CITY_IDS']) delete process.env[k]; });
  const db = seedDb();
  assert.equal(SC.apiSources().find((x) => x.code === 'COSU').configured, true);
  const r = await SC.runRefresh({ db });
  assert.equal(r.errors.length, 0, r.errors.join(' | '));
  assert.equal(seen.length, 8); assert.equal(seen[0].originCity, 'Ningbo,Ningbo,Zhejiang,China,CNNBO'); assert.equal(seen[0].originCityUuid, '111'); assert.equal(seen[0].dateLength, 8);   // COSCO_CITY_IDS in Railway overrides the built-in ids
  assert.ok(seen.every((b) => b.originCityUuid && b.destinationCityUuid));                     // every lane has COSCO's city ids
  const rows = db.tables.sailings.sort((a, b) => a.etd.localeCompare(b.etd));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].carrier, 'COSCO'); assert.equal(rows[0].vessel, 'COSCO ITALY'); assert.equal(rows[0].voyage, '123E'); assert.equal(rows[0].service, 'AAC');
  assert.equal(rows[0].transit_days, 16); assert.equal(rows[0].cy_cutoff, d(3)); assert.equal(rows[0].doc_cutoff, d(2)); assert.equal(rows[0].direct, true);
  assert.equal(rows[1].direct, false); assert.equal(rows[1].via, 'Busan'); assert.equal(rows[1].vessel, 'COSCO SPAIN'); assert.equal(rows[1].eta, d(30));
});

test('request: AI draft reply popup → send logs our reply with the reference in the subject', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test'; process.env.RESEND_API_KEY = 're_test'; process.env.REQUEST_CC = 'marsel@lulyboo.com';
  const realFetch = global.fetch; let prompt = ''; const sent = [];
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('api.anthropic.com')) {
      prompt = JSON.stringify(JSON.parse(opts.body).messages);
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'draft_reply', input: { subject_topic: 'Padded potty seat quotation', body: 'Hi Elina,\n\nThank you. Packaging: [polybag or printed box?]\n\n1. Price at 1,000 / 3,000 pcs\n\nBest regards,\n[Your name]', open_points: ['Packaging choice', 'Your name'] } }] }), { status: 200 });
    }
    if (u.includes('api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response('{"id":"em_9"}', { status: 200 }); }
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; for (const k of ['ANTHROPIC_API_KEY', 'RESEND_API_KEY', 'REQUEST_CC']) delete process.env[k]; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Taizhou Xinhaosheng', contact_name: 'Elina' });
  const r = await db.insert('info_requests', { ref: 'LB-1031', supplier_id: s.id, kind: 'rfq', subject: 'RFQ: Padded potty seat', status: 'Replied', to_emails: ['elina@wlhaosheng.example'] });
  await db.insert('info_request_messages', { request_id: r.id, direction: 'out', subject: 'RFQ: Padded potty seat', body: 'Please quote FOB at 1,000 / 3,000 pcs.', created_at: '2026-11-08T10:00:00Z' });
  await db.insert('info_request_messages', { request_id: r.id, direction: 'in', from_email: 'elina <elina@wlhaosheng.example>', subject: 'Re: RFQ: Padded potty seat', body: 'We need your packaging requirement.', original: 'Hello, we need your packaging requirement. MOQ 2000pcs.', created_at: '2026-11-10T06:07:00Z',
    ai: { headline: 'Factory asks packaging', summary: 'Asks packaging.', open_questions: ['Packaging?'], sections: [] } });
  const pg = await req(base, 'GET', `/admin/requests/${r.id}`, { cookie });
  assert.match(pg.text, /data-draft-reply="\/admin\/requests\/[^"]+\/draft-reply"/); assert.match(pg.text, /data-reply-modal/);
  const j = await (await fetch(`${base}/admin/requests/${r.id}/draft-reply`, { method: 'POST', headers: { cookie } })).json();
  assert.equal(j.to, 'elina@wlhaosheng.example'); assert.equal(j.cc, 'marsel@lulyboo.com');
  assert.equal(j.subject, 'Re: [LB-1031] RFQ: Padded potty seat');
  assert.match(j.body, /Hi Elina/); assert.deepEqual(j.open_points, ['Packaging choice', 'Your name']);
  assert.match(prompt, /MOQ 2000pcs/); assert.match(prompt, /LATEST, reply to this/); assert.match(prompt, /Packaging\?/);   // original + AI summary both used
  // Placeholders left → refused
  const post = (body) => { const fd = new FormData(); for (const [k, v] of Object.entries(body)) fd.append(k, v); return fetch(`${base}/admin/requests/${r.id}/reply`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' }); };
  await post({ to: j.to, cc: j.cc, subject: j.subject, body: j.body });
  assert.equal(sent.length, 0);
  const fd = new FormData();
  for (const [k, v] of Object.entries({ to: j.to, cc: j.cc, subject: j.subject, body: 'Hi Elina,\n\nPackaging: printed box.\n\nBest regards,\nMarsel' })) fd.append(k, v);
  fd.append('files', new Blob(['%PDF-1.4 spec'], { type: 'application/pdf' }), 'packaging-spec.pdf');
  const ok = await fetch(`${base}/admin/requests/${r.id}/reply`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  assert.equal(ok.status, 303);
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].to, ['elina@wlhaosheng.example']); assert.deepEqual(sent[0].cc, ['marsel@lulyboo.com']);
  assert.equal(sent[0].subject, 'Re: [LB-1031] RFQ: Padded potty seat'); assert.equal(sent[0].attachments[0].filename, 'packaging-spec.pdf');
  const out = db.tables.info_request_messages.filter((m) => m.direction === 'out');
  assert.equal(out.length, 2); assert.match(out[1].body, /printed box/); assert.equal(out[1].attachments.length, 1);
});

test('container planning: AI import (Benno sheet + status table), review, save, update, views', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const fs = require('node:fs');
  const realFetch = global.fetch; let calls = 0; let lastPrompt = '';
  const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  let answer;
  global.fetch = async (url, opts = {}) => {
    if (!String(url).includes('api.anthropic.com')) return realFetch(url, opts);
    calls++; lastPrompt = JSON.stringify(JSON.parse(opts.body).messages);
    return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_orders', input: answer }] }), { status: 200 });
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const benno = await db.insert('suppliers', { name: 'Ningbo Benno' });
  await db.insert('products', { supplier_id: benno.id, product_name: 'Roll Sun Shade', fob_port: 'Ningbo', status: 'New' });

  // 1) Benno open-order sheet
  answer = { supplier_name: 'Ningbo Benno', orders: [
    { po: 'PO200013', product: 'Roll Sun Shade Protection - Set of 2', qty: 5016, ready_date: d(10), inspection_date: d(11), order_type: 'Repeat order', approved_by: 'Yam', cbm: 12.3 },
    { po: 'PO200014', product: 'Basic Baby Car Mirror', qty: 8808, ready_date: d(24), inspection_date: 'will be apply later', cbm: 20.47 },
    { po: 'PO200016', product: 'Basic Baby Car Mirror', qty: 6504, ready_date: d(26), cbm: 12.12 } ] };
  const fd = new FormData(); fd.append('supplier_id', benno.id);
  fd.append('file', new Blob([fs.readFileSync(__dirname + '/fixtures/benno-pos.xlsx')]), 'POs-Ningbo_Benno_20261110.xlsx');
  const rv = await fetch(`${base}/admin/logistics/planning/import`, { method: 'POST', body: fd, headers: { cookie } });
  const page = await rv.text();
  assert.equal(rv.status, 200, page.slice(0, 300));
  assert.match(lastPrompt, /PO200013/); assert.match(lastPrompt, /Goods Volume/);          // the sheet was sent as a table
  assert.match(page, /3 new/); assert.match(page, /value="200014"/);
  assert.match(page, /<option value="CNNGB" selected>/);                                  // port from the supplier's products
  // save all three (form as the page posts it)
  const form = new FormData();
  for (const [k, v] of [...page.matchAll(/name="([^"]+)"(?: [^>]*?)? value="([^"]*)"/g)].map((m) => [m[1], m[2]])) form.append(k, v.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  for (let i = 0; i < 3; i++) { form.set(`r${i}_on`, '1'); form.set(`r${i}_port`, 'CNNGB'); }
  const sv = await fetch(`${base}/admin/logistics/planning/save`, { method: 'POST', body: form, headers: { cookie }, redirect: 'manual' });
  assert.equal(sv.status, 303);
  assert.equal(db.tables.plan_orders.length, 3);
  const o14 = db.tables.plan_orders.find((o) => o.po === '200014');
  assert.equal(o14.inspection_note, 'will be apply later'); assert.equal(o14.port, 'CNNGB'); assert.equal(Number(o14.cbm), 20.47);

  // 2) Status table for another supplier (new supplier, PO numbers only)
  answer = { orders: [
    { po: 'PO900018', production_status: 'Ready for shipping', ready_date: d(-11), pending_from_lulyboo: 'NA' },
    { po: 'PO900021', production_status: 'Under production', ready_date: d(58), pending_from_lulyboo: 'Package artwork' } ] };
  const fd2 = new FormData(); fd2.append('new_supplier', 'Status Report Co'); fd2.append('text', 'PO | Production Status | Ready Date | Pending from Lulyboo ...');
  const page2 = await (await fetch(`${base}/admin/logistics/planning/import`, { method: 'POST', body: fd2, headers: { cookie } })).text();
  assert.match(page2, /New supplier: <b>Status Report Co<\/b>/);
  assert.ok(db.tables.suppliers.find((s) => s.name === 'Status Report Co'), 'new supplier created at import');
  const form2 = new FormData();
  for (const [k, v] of [...page2.matchAll(/name="([^"]+)"(?: [^>]*?)? value="([^"]*)"/g)].map((m) => [m[1], m[2]])) form2.append(k, v.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  form2.set('r0_on', '1'); form2.set('r1_on', '1');
  await fetch(`${base}/admin/logistics/planning/save`, { method: 'POST', body: form2, headers: { cookie }, redirect: 'manual' });
  assert.equal(db.tables.plan_orders.length, 5);
  assert.ok(db.tables.suppliers.find((s) => s.name === 'Status Report Co'));

  // 3) Benno again with a later ready date → updated, not duplicated
  answer = { orders: [{ po: 'PO200014', product: 'Basic Baby Car Mirror', qty: 8808, ready_date: d(31), cbm: 20.47 }] };
  const fd3 = new FormData(); fd3.append('supplier_id', benno.id); fd3.append('text', 'PO200014 ready later');
  const page3 = await (await fetch(`${base}/admin/logistics/planning/import`, { method: 'POST', body: fd3, headers: { cookie } })).text();
  assert.match(page3, /1 updated/); assert.match(page3, /Ready: /);
  const form3 = new FormData();
  for (const [k, v] of [...page3.matchAll(/name="([^"]+)"(?: [^>]*?)? value="([^"]*)"/g)].map((m) => [m[1], m[2]])) form3.append(k, v.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  form3.set('r0_on', '1'); form3.set('r0_port', 'CNNGB');
  await fetch(`${base}/admin/logistics/planning/save`, { method: 'POST', body: form3, headers: { cookie }, redirect: 'manual' });
  assert.equal(db.tables.plan_orders.length, 5);
  assert.equal(db.tables.plan_orders.find((o) => o.po === '200014').ready_date, d(31));

  // views
  const byPort = await req(base, 'GET', '/admin/logistics/planning', { cookie });
  assert.equal(byPort.status, 200);
  assert.match(byPort.text, /Ningbo/); assert.match(byPort.text, /Port to confirm/); assert.match(byPort.text, /Needs: Package artwork/);
  assert.match(byPort.text, /Ready, not shipped/);                                  // PO900018 overdue
  const tl = await req(base, 'GET', '/admin/logistics/planning?view=timeline', { cookie });
  assert.equal(tl.status, 200); assert.match(tl.text, />Since /);
  const tb = await req(base, 'GET', '/admin/logistics/planning?view=table', { cookie });
  assert.match(tb.text, /will be apply later/);
  const csv = await fetch(`${base}/admin/logistics/planning.csv`, { headers: { cookie } });
  assert.equal(csv.status, 200); assert.match(await csv.text(), /,200013,/);
  // edit popup: set the port (and for the supplier's other lines) and move a date
  assert.match(byPort.text, /data-edit-order="[^"]*900018/); assert.match(byPort.text, /data-edit-dlg/);
  const st = db.tables.plan_orders.find((o) => o.po === '900018');
  const ef = new FormData(); for (const [k, v] of Object.entries({ port: 'CNYTN', ready_date: d(3), cbm: '8.5', production_status: 'Ready for shipping', all_po: '1', all_port: '1', back: '/admin/logistics/planning?view=table' })) ef.append(k, v);
  const er = await fetch(`${base}/admin/logistics/planning/${st.id}/edit`, { method: 'POST', body: ef, headers: { cookie }, redirect: 'manual' });
  assert.equal(er.status, 303); assert.equal(er.headers.get('location'), '/admin/logistics/planning?view=table');
  const st2 = db.tables.plan_orders.find((o) => o.po === '900018');
  assert.equal(st2.port, 'CNYTN'); assert.equal(st2.ready_date, d(3)); assert.equal(Number(st2.cbm), 8.5);
  assert.equal(db.tables.plan_orders.find((o) => o.po === '900021').port, 'CNYTN');      // same supplier, had no port
  assert.equal(db.tables.plan_orders.find((o) => o.po === '200013').port, 'CNNGB');      // other supplier untouched
  // the imported Benno sheet was stored and linked to its POs
  const doc = db.tables.plan_files.find((f) => f.name === 'POs-Ningbo_Benno_20261110.xlsx');
  assert.ok(doc); assert.deepEqual(doc.pos, ['200013', '200014', '200016']); assert.ok(db.files.has('docs/' + doc.path));
  assert.match(byPort.text, /title="Documents for 200013">📎1/);
  // upload a PO by hand, linked to a typed PO number
  const up = new FormData(); up.append('supplier_id', benno.id); up.append('pos', 'PO200016'); up.append('kind', 'PO');
  up.append('file', new Blob(['%PDF-1.4 PO']), 'PO200016.pdf');
  assert.equal((await fetch(`${base}/admin/logistics/planning/files`, { method: 'POST', body: up, headers: { cookie }, redirect: 'manual' })).status, 303);
  const pdf = db.tables.plan_files.find((f) => f.name === 'PO200016.pdf');
  assert.equal(pdf.kind, 'PO'); assert.deepEqual(pdf.pos, ['PO200016']);
  const docsPage = await req(base, 'GET', '/admin/logistics/planning?view=docs&po=PO200016', { cookie });
  assert.match(docsPage.text, /Documents for PO200016/); assert.match(docsPage.text, /PO200016\.pdf/); assert.match(docsPage.text, /POs-Ningbo_Benno_20261110\.xlsx/);
  const dl = await fetch(`${base}/admin/logistics/planning/files/${pdf.id}`, { headers: { cookie } });
  assert.equal(dl.status, 200); assert.equal(await dl.text(), '%PDF-1.4 PO');
  { const po = await req(base, 'GET', `/admin/orders/view?supplier=${pdf.supplier_id}&po=PO200016`, { cookie }); assert.equal(po.status, 200); assert.match(po.text, new RegExp(`dc-del-${pdf.id}`)); }
  const del = await fetch(`${base}/admin/logistics/planning/files/${pdf.id}/delete`, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `back=${encodeURIComponent('/admin/orders?po=PO200016')}`, redirect: 'manual' });
  assert.equal(del.headers.get('location'), '/admin/orders?po=PO200016#docs');
  assert.ok(!db.tables.plan_files.find((f) => f.id === pdf.id)); assert.ok(!db.files.has('docs/' + pdf.path));
  // suggestion maths
  const PL = require('../src/planning');
  assert.equal(PL.suggest(131).text, '2 × 40HQ + LCL 1 m³'); assert.equal(PL.suggest(48).text, '1 × 40GP'); assert.equal(PL.suggest(8).boxes[0], 'LCL');
});

test('orders menu: PO list, PO page with lines and documents, mark shipped', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const b = await db.insert('suppliers', { name: 'Ningbo Benno' });
  const k = await db.insert('suppliers', { name: 'Shenzhen Kean' });
  await db.insert('plan_orders', { supplier_id: b.id, po: 'PO200014', product: 'Basic Baby Car Mirror', qty: 8808, cbm: 20.47, ready_date: d(20), port: 'CNNGB' });
  await db.insert('plan_orders', { supplier_id: b.id, po: 'PO200014', product: 'Mirror strap', qty: 1000, cbm: 1.5, ready_date: d(22), port: 'CNNGB' });
  await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900021', production_status: 'Under production', ready_date: d(58), pending_from_us: 'Package artwork' });
  await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900018', production_status: 'Ready for shipping', ready_date: d(-11) });
  await db.insert('plan_files', { supplier_id: b.id, name: 'PO200014.pdf', path: 'p/x.pdf', content_type: 'application/pdf', kind: 'PO', pos: ['PO200014'] });
  const home = await req(base, 'GET', '/admin', { cookie });
  assert.match(home.text, /href="\/admin\/orders"[^>]*><span>Purchase orders</);
  const list = await req(base, 'GET', '/admin/orders', { cookie });
  assert.equal(list.status, 200);
  assert.equal((list.text.match(/<b>PO200014<\/b>/g) || []).length, 1);                // two lines → one PO row
  assert.match(list.text, /Basic Baby Car Mirror <span class="sub">\+1 more<\/span>/); assert.match(list.text, /class="or-docs"[^>]*title="1 document"[^>]*>📎<\/a>/);
  assert.match(list.text, /Needs: Package artwork/); assert.match(list.text, /Ready, not shipped/);
  const late = await req(base, 'GET', '/admin/orders?status=overdue', { cookie });
  assert.match(late.text, /PO900018/); assert.doesNotMatch(late.text, /<b>PO200014<\/b>/);
  const found = await req(base, 'GET', '/admin/orders?q=mirror', { cookie });
  assert.match(found.text, /PO200014/); assert.doesNotMatch(found.text, /<b>PO900021<\/b>/);
  const po = await req(base, 'GET', `/admin/orders/view?supplier=${b.id}&po=PO200014`, { cookie });
  assert.equal(po.status, 200);
  assert.match(po.text, /Mirror strap/); assert.match(po.text, /PO200014\.pdf/); assert.match(po.text, /21\.97 m³/); assert.match(po.text, /data-edit-dlg/);
  const fd = new FormData(); fd.append('supplier', b.id); fd.append('po', 'PO200014'); fd.append('value', '1');
  const r = await fetch(`${base}/admin/orders/shipped`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  assert.equal(r.status, 303);
  assert.ok(db.tables.plan_orders.filter((o) => o.po === 'PO200014').every((o) => o.shipped));
  const shipped = await req(base, 'GET', '/admin/orders?status=shipped', { cookie });
  assert.match(shipped.text, /PO200014/);
});

test('load containers: drag lines into a container, fill + volume, forwarder quote requests and replies, Orders shows the container', async (t) => {
  process.env.RESEND_API_KEY = 're_test';
  const realFetch = global.fetch; const sent = [];
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response('{"id":"em_1"}', { status: 200 }); }
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const B = '/admin/logistics/planning';
  const j = async (p, form) => JSON.parse((await req(base, form ? 'POST' : 'GET', p, { cookie, form })).text);
  const b = await db.insert('suppliers', { name: 'Ningbo Benno', contact_name: 'Amy Li', email: 'amy@benno.cn', phone: '+86 574 1234' });
  const o1 = await db.insert('plan_orders', { supplier_id: b.id, po: 'PO200013', product: 'Roll Sun Shade', qty: 5016, cartons: 209, cbm: 12.3, gross_kg: 1450, ready_date: d(13), port: 'CNNGB' });
  const o2 = await db.insert('plan_orders', { supplier_id: b.id, po: 'PO200014', product: 'Car Mirror', qty: 8808, ready_date: d(27), port: 'CNNGB' });
  const o3 = await db.insert('plan_orders', { supplier_id: b.id, po: 'PO900020', qty: 100, cbm: 2, ready_date: d(15), port: 'CNYTN' });
  const s = await db.insert('sailings', { origin: 'CNNGB', destination: 'USLGB', carrier: 'COSCO', vessel: 'COSCO PRIDE', voyage: '045E', etd: d(18), transit_days: 15, source: 'file' });

  const page = await req(base, 'GET', `${B}/load?port=CNNGB`, { cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /data-loadplan=/); assert.match(page.text, /Load containers/); assert.match(page.text, /data-lp-req/);
  assert.match((await req(base, 'GET', B, { cookie })).text, /href="\/admin\/logistics\/planning\/load"/);

  const c = (await j(`${B}/containers`, { port: 'CNNGB', box: '40GP' })).container;
  assert.equal(c.no, 1);
  assert.equal((await j(`${B}/assign`, { order: o2.id, container: c.id })).ok, false);           // no CBM yet
  assert.equal((await j(`${B}/assign`, { order: o3.id, container: c.id })).ok, false);           // other port
  assert.equal((await j(`${B}/${o2.id}/cbm`, { cbm: '20,47' })).cbm, 20.47);
  for (const o of [o1, o2]) assert.ok((await j(`${B}/assign`, { order: o.id, container: c.id })).ok);
  assert.ok((await j(`${B}/containers/${c.id}`, { sailing: s.id })).ok);
  const data = JSON.parse((await req(base, 'GET', `${B}/load?port=CNNGB`, { cookie })).text.match(/data-loadplan="([^"]+)"/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  assert.equal(data.orders.filter((o) => o.container === c.id).length, 2);
  assert.equal(data.containers[0].sailing, s.id); assert.match(data.sailings[0].label, /COSCO · ETD/);

  // forwarders: page form + JSON quick-add from the popup
  const fp = await req(base, 'POST', '/admin/logistics/forwarders', { cookie, form: { company: 'Sino Freight', contact_name: 'Lily Chen', email: 'Lily@SinoFreight.com', cc: 'ops@sinofreight.com' } });
  assert.equal(fp.status, 303);
  assert.match((await req(base, 'GET', '/admin/logistics/forwarders', { cookie })).text, /Sino Freight[\s\S]*lily@sinofreight\.com/);
  assert.match((await req(base, 'POST', '/admin/logistics/forwarders', { cookie, form: { company: 'X', email: 'bad' } })).location, /forwarders/);
  const quick = JSON.parse(await (await fetch(`${base}/admin/logistics/forwarders`, { method: 'POST', headers: { cookie, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: 'company=Pacific+Lines+Logistics&email=quotes%40pll.com' })).text());
  assert.ok(quick.ok); const fw1 = db.tables.forwarders.find((x) => x.company === 'Sino Freight');

  const dr = await j(`${B}/containers/${c.id}/request`);
  const draft = dr.draft;
  assert.equal(dr.forwarders.length, 2);
  assert.match(draft.subject, /Request for quotation – 1 × 40' GP, Ningbo → Long Beach/);
  assert.match(draft.body, /^Dear \{contact\},/); assert.match(draft.body, /Port of loading:\s+Ningbo \(CNNGB\), China/); assert.match(draft.body, /COSCO · COSCO PRIDE 045E/);
  assert.match(draft.body, /PO200013 — Ningbo Benno — Roll Sun Shade/); assert.match(draft.body, /209 cartons · 12\.30 m³ · 1,450 kg/);
  assert.match(draft.body, /Total: 13,824 pcs · 209 cartons · 32\.77 m³ · 1,450 kg/);
  assert.doesNotMatch(draft.body, /amy@benno\.cn/);
  assert.match((await j(`${B}/containers/${c.id}/request?contacts=1`)).draft.body, /Contact: Amy Li[\s\S]*Email: amy@benno\.cn/);
  assert.equal((await j(`${B}/containers/${c.id}/request`, { forwarders: '', subject: 'x', body: 'y' })).ok, false);
  const r = await j(`${B}/containers/${c.id}/request`, { forwarders: `${fw1.id},${quick.forwarder.id}`, cc: 'me@lulyboo.com', subject: draft.subject, body: draft.body });
  assert.ok(r.ok, r.error); assert.deepEqual(r.sent, ['Sino Freight', 'Pacific Lines Logistics']);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].to, ['lily@sinofreight.com']); assert.deepEqual(sent[0].cc, ['ops@sinofreight.com', 'me@lulyboo.com']);
  assert.match(sent[0].text, /^Dear Lily Chen,/); assert.match(sent[1].text, /^Dear Pacific Lines Logistics team,/);
  assert.match(sent[0].subject, /\[LBQ-[A-Z0-9]{5}\]$/); assert.notEqual(sent[0].subject, sent[1].subject);
  assert.ok([].concat(sent[0].reply_to).includes('quotes@in.lulyboo.space'));
  assert.equal(db.tables.plan_containers[0].status, 'requested');
  assert.equal(db.tables.plan_quotes.length, 2);
  assert.ok((await j(`${B}/containers/${c.id}/request`)).forwarders.every((f) => f.sent));

  // a reply comes back through the inbound mailbox → AI reads the quote
  const code = sent[0].subject.match(/LBQ-[A-Z0-9]{5}/)[0];
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const prevFetch = global.fetch;
  global.fetch = async (url, opts = {}) => (String(url).includes('api.anthropic.com')
    ? new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_quote', input: { is_quote: true, currency: 'USD', ocean_usd: 2350, total_usd: 2780, carrier: 'COSCO', vessel: 'COSCO PRIDE 045E', etd: d(18), eta: d(33), valid_until: d(20), free_days: 14, charges: [{ name: 'THC', amount: 280, currency: 'USD', per: 'container' }], summary: 'All-in USD 2,780 with COSCO.' } }] }), { status: 200 })
    : prevFetch(url, opts));
  const Q = require('../src/quotes');
  const got = await Q.handleQuoteEmail({ db, from: 'Lily Chen <lily@sinofreight.com>', subject: `RE: ${sent[0].subject}`, text: 'Dear Sir, please find our offer: 40GP USD 2350 + THC 280...', files: [{ name: 'offer.pdf', buffer: Buffer.from('%PDF-1.4 x'), type: 'application/pdf' }] });
  global.fetch = prevFetch; delete process.env.ANTHROPIC_API_KEY;
  assert.ok(got.matched); assert.equal(got.status, 'replied');
  const q1 = db.tables.plan_quotes.find((q) => q.code === code);
  assert.equal(q1.total_usd, 2780); assert.equal(q1.transit_days, 15); assert.equal(q1.files.length, 1); assert.match(q1.reply_text, /our offer/);
  assert.equal((await Q.handleQuoteEmail({ db, from: 'x@y.com', subject: 'RE: LBQ-ZZZZZ', text: '' })).matched, false);
  const fileRes = await req(base, 'GET', `${B}/quotes/${q1.id}/files/0`, { cookie });
  assert.equal(fileRes.status, 200); assert.match(fileRes.text, /%PDF/);
  assert.match((await req(base, 'GET', `${B}/load?port=CNNGB`, { cookie })).text, /All-in USD 2,780 with COSCO/);
  // second forwarder replied by WeChat → typed in by hand; then choose the first
  const q2 = db.tables.plan_quotes.find((q) => q.code !== code);
  assert.ok((await j(`${B}/quotes/${q2.id}`, { total_usd: '2950', carrier: 'ONE', etd: d(20), eta: d(36), status: 'replied', notes: 'by WeChat' })).ok);
  assert.equal(db.tables.plan_quotes.find((q) => q.id === q2.id).transit_days, 16);
  assert.ok((await j(`${B}/quotes/${q1.id}/choose`, {})).ok);
  assert.equal(db.tables.plan_quotes.find((q) => q.id === q1.id).status, 'chosen');
  assert.equal(db.tables.plan_containers[0].sailing_id, s.id);

  const c2 = (await j(`${B}/containers`, { port: 'CNNGB' })).container;
  assert.equal(c2.no, 2);
  await j(`${B}/assign`, { order: o1.id, container: c2.id });

  const po = await req(base, 'GET', `/admin/orders/view?supplier=${b.id}&po=PO200014`, { cookie });
  assert.match(po.text, /<b>40′ GP · Ningbo → LA<\/b><small><i class="or-dot req"><\/i>Quotes requested · sails ~\w+ \d+<\/small>/);
  assert.match((await req(base, 'GET', '/admin/orders', { cookie })).text, /Quotes requested/);

  assert.ok((await j(`${B}/containers/${c.id}/shipped`, {})).ok);
  assert.ok(db.tables.plan_orders.find((o) => o.id === o2.id).shipped);
  assert.ok(!db.tables.plan_orders.find((o) => o.id === o1.id).shipped);                       // o1 moved to container 2
  assert.ok((await j(`${B}/containers/${c2.id}/delete`, {})).ok);
  assert.equal(db.tables.plan_orders.find((o) => o.id === o1.id).container_id, null);
});

test('pricing visibility: hidden on products Lulyboo added unless switched on; supplier can never overwrite it', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const { hashPassword } = require('../src/auth');
  const s = await db.insert('suppliers', { name: 'Luckibuy', active: true });
  await db.insert('supplier_users', { supplier_id: s.id, email: 'sales4@luckibuy.com', name: 'Amy', status: 'active', password_hash: await hashPassword('correct horse battery') });
  const ours = await db.insert('products', { supplier_id: s.id, product_name: 'Heart Hook', unit_price: 1.04, currency: 'USD', moq: 5000, payment_terms: '30% deposit', incoterm: 'FOB', status: 'New', added_by: 'lulyboo', is_draft: false });
  const theirs = await db.insert('products', { supplier_id: s.id, product_name: 'Teether Ring', unit_price: 0.86, currency: 'USD', moq: 3000, status: 'New', source: 'form', added_by: 'supplier', is_draft: false });
  const legacy = await db.insert('products', { supplier_id: s.id, product_name: 'Old import', unit_price: 2.5, source: 'import', status: 'New', is_draft: false });
  const sc = (await req(base, 'POST', '/login', { form: { email: 'sales4@luckibuy.com', password: 'correct horse battery' } })).cookies.filter((c) => c.startsWith('lb_sup=')).map((c) => c.split(';')[0]).join('; ');

  // list: prices only on their own product
  const list = (await req(base, 'GET', '/portal', { cookie: sc })).text;
  assert.match(list, /\$0\.86/); assert.doesNotMatch(list, /\$1\.04|\$2\.50|5,000/);
  // product Lulyboo added: no pricing section, no values in the page at all
  const pg = (await req(base, 'GET', `/portal/products/${ours.id}`, { cookie: sc })).text;
  assert.doesNotMatch(pg, /name="unit_price"|name="moq"|30% deposit|value="1\.04"/); assert.doesNotMatch(pg, /Pricing &amp; terms/);
  assert.doesNotMatch((await req(base, 'GET', `/portal/products/${legacy.id}`, { cookie: sc })).text, /name="unit_price"|value="2\.5"/);
  // own product: pricing as before
  assert.match((await req(base, 'GET', `/portal/products/${theirs.id}`, { cookie: sc })).text, /name="unit_price"[^>]*value="0\.86"/);
  // a crafted edit can't change hidden pricing
  const ed = await req(base, 'POST', `/portal/products/${ours.id}`, { cookie: sc, form: { action: 'save', product_name: 'Heart Hook', unit_price: '0.01', moq: '1', payment_terms: '100% after delivery' } });
  assert.equal(ed.status, 303);
  const o = db.tables.products.find((x) => x.id === ours.id);
  assert.equal(o.unit_price, 1.04); assert.equal(o.moq, 5000); assert.equal(o.payment_terms, '30% deposit');
  // new product by the supplier is theirs
  await req(base, 'POST', '/portal/products', { cookie: sc, form: { action: 'submit', product_name: 'Bath Duck', unit_price: '0.5', currency: 'USD' } });
  assert.equal(db.tables.products.find((x) => x.product_name === 'Bath Duck').added_by, 'supplier');

  // admin: switch + tag; switching on shows prices, and it is logged
  const sp = (await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie })).text;
  assert.match(sp, /Show pricing<\/b> <span class="sub">on 2 products Lulyboo added · <b>hidden<\/b>/);
  assert.match((await req(base, 'GET', `/admin/products/${ours.id}`, { cookie })).text, /🔒 Hidden from Luckibuy/);
  assert.match((await req(base, 'GET', `/admin/products/${theirs.id}`, { cookie })).text, /Supplier&#39;s own product|Supplier's own product/);
  assert.equal((await req(base, 'POST', `/admin/suppliers/${s.id}/pricing`, { cookie, form: { value: '1' } })).status, 303);
  assert.equal(db.tables.suppliers.find((x) => x.id === s.id).show_pricing, true);
  assert.ok(db.tables.supplier_activities.some((a) => /^Pricing shown to the supplier by/.test(a.summary)));
  assert.match((await req(base, 'GET', `/portal/products/${ours.id}`, { cookie: sc })).text, /name="unit_price"[^>]*value="1\.04"/);
  assert.match((await req(base, 'GET', '/portal', { cookie: sc })).text, /\$1\.04/);
  await req(base, 'POST', `/admin/suppliers/${s.id}/pricing`, { cookie, form: { value: '0' } });
  assert.doesNotMatch((await req(base, 'GET', '/portal', { cookie: sc })).text, /\$1\.04/);

  // products created from a PO by Lulyboo are tagged
  const PV = require('../src/pricing-visibility');
  await PV.insertProduct(db, { supplier_id: s.id, product_name: 'From PO' }, 'lulyboo');
  assert.equal(PV.supplierSeesPricing({ show_pricing: false }, db.tables.products.find((x) => x.product_name === 'From PO')), false);
});

test('PO page: payment terms / ship-to shown once, line amount dropped, old notes tidied', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Luckibuy Trading' });
  const terms = (amt) => `Payment terms: 30% deposit, 70% against BOL. Ship-to: Bake Warehouse, 15041 Bake Park Way, Irvine, CA 92618. Shipment method: Ocean Ship. Line amount $${amt}.`;
  await db.insert('plan_orders', { supplier_id: s.id, po: 'PO7700', product: 'Heart Hook - Pink', qty: 8040, notes: terms('8,361.60') });
  await db.insert('plan_orders', { supplier_id: s.id, po: 'PO7700', product: 'Heart Hook - Cream', qty: 5040, notes: `Cream colour box. ${terms('5,241.60')}` });
  const page = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=PO7700`, { cookie })).text;
  assert.equal((page.match(/<b>Payment terms<\/b> 30% deposit, 70% against BOL/g) || []).length, 1);
  assert.match(page, /class="or-terms"[\s\S]*<b>Ship-to<\/b> Bake Warehouse/);
  assert.doesNotMatch(page, /Line amount/);
  assert.match(page, /<b>Heart Hook - Cream:<\/b> Cream colour box\./);
  const [a, b] = db.tables.plan_orders;
  assert.equal(a.notes, null); assert.match(a.po_terms, /^Payment terms: 30% deposit/); assert.equal(b.notes, 'Cream colour box.');
  const PL = require('../src/planning');
  assert.deepEqual(PL.splitTerms('Pink. Incoterm: FOB Ningbo.', null), { notes: 'Pink.', po_terms: 'Incoterm: FOB Ningbo.' });
});

test('load containers: products of one PO share a key and a colour, so the pool shows one card per PO', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const k = await db.insert('suppliers', { name: 'Shenzhen Kean' });
  const m = await db.insert('suppliers', { name: 'Melikey' });
  await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900018', product: 'Flower rattle', qty: 5040, cbm: 2.01, port: 'CNYTN' });
  await db.insert('plan_orders', { supplier_id: k.id, po: 'po 900018', product: 'BSTS 001', qty: 5000, cbm: 4.13, port: 'CNYTN' });
  await db.insert('plan_orders', { supplier_id: m.id, po: 'PO900018', product: 'Bibs', qty: 100, cbm: 1, port: 'CNYTN' });   // same number, other supplier
  const raw = (await req(base, 'GET', '/admin/logistics/planning/load?port=CNYTN', { cookie })).text;
  const data = JSON.parse(raw.match(/data-loadplan="([^"]+)"/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  const [a, b, c] = data.orders;
  assert.equal(a.pk, b.pk); assert.equal(a.color, b.color);
  assert.notEqual(a.pk, c.pk); assert.notEqual(a.color, c.color);
});

test('load containers: LCL shipment — W/M totals, LCL quote request with CFS questions and optional 20GP price', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const B = '/admin/logistics/planning';
  const j = async (p, form) => JSON.parse((await req(base, form ? 'POST' : 'GET', p, { cookie, form })).text);
  const s1 = await db.insert('suppliers', { name: 'Yantian Toys', contact_name: 'Ken Wu', email: 'ken@ytoys.cn', address: '8 Factory Rd, Shenzhen' });
  const o1 = await db.insert('plan_orders', { supplier_id: s1.id, po: 'PO7001', product: 'Plush Bear', qty: 1200, cartons: 50, cbm: 4.2, gross_kg: 5100, carton_l_cm: 60, carton_w_cm: 40, carton_h_cm: 35, ready_date: d(10), port: 'CNYTN' });
  const o2 = await db.insert('plan_orders', { supplier_id: s1.id, po: 'PO7002', product: 'Teether', qty: 3000, cbm: 2.8, ready_date: d(12), port: 'CNYTN' });

  const c = (await j(`${B}/containers`, { port: 'CNYTN', box: 'LCL' })).container;
  assert.equal(c.box, 'LCL');
  for (const o of [o1, o2]) assert.ok((await j(`${B}/assign`, { order: o.id, container: c.id })).ok);
  const raw = (await req(base, 'GET', `${B}/load?port=CNYTN`, { cookie })).text;
  assert.match(raw, /data-lp-tip/); assert.match(raw, /data-lp-req-both/);
  const data = JSON.parse(raw.match(/data-loadplan="([^"]+)"/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  assert.ok(data.box.LCL.lcl); assert.equal(data.containers[0].box, 'LCL');
  const d1 = data.orders.find((o) => o.po === 'PO7001'); assert.equal(d1.kg, 5100); assert.equal(d1.cartons, 50); assert.deepEqual(d1.carton, [60, 40, 35]);

  const Q = require('../src/quotes');
  assert.equal(Q.freightTons(4.2, 5100), 5.1); assert.equal(Q.freightTons(7, 2000), 7);
  let dr = (await j(`${B}/containers/${c.id}/request?contacts=1&both=0`)).draft;
  assert.match(dr.subject, /^Request for LCL quotation – 7\.00 m³ \/ 5,100 kg, Yantian → Los Angeles \/ Long Beach/);
  assert.match(dr.body, /per W\/M[\s\S]*minimum charge/); assert.match(dr.body, /CFS warehouse address and the cargo delivery cut-off/);
  assert.match(dr.body, /Chargeable:\s+7\.00 m³ — weight to be confirmed/);    // PO7002 has no weight
  assert.match(dr.body, /carton 60 × 40 × 35 cm/); assert.match(dr.body, /PO7002[^\n]*\n[^\n]*cartons to be confirmed/);
  assert.match(dr.body, /SUPPLIER CONTACTS \(for CFS delivery\)[\s\S]*ken@ytoys\.cn[\s\S]*8 Factory Rd/);
  assert.doesNotMatch(dr.body, /20' GP/);
  await db.update('plan_orders', { id: o2.id }, { gross_kg: 900, cartons: 30 });
  dr = (await j(`${B}/containers/${c.id}/request?both=1`)).draft;
  assert.match(dr.body, /Chargeable:\s+7\.00 W\/M \(by volume\)/);
  assert.match(dr.body, /also quote 1 × 20' GP \(FCL\)/); assert.match(dr.body, /Mode:\s+LCL \(consolidated\) — please also quote 20' GP/);
  assert.doesNotMatch(dr.body, /ken@ytoys\.cn/);

  // switch to a 20' GP and back; labels in Orders
  assert.ok((await j(`${B}/containers/${c.id}`, { box: '20GP' })).ok);
  assert.ok((await j(`${B}/containers/${c.id}`, { box: 'LCL' })).ok);
  assert.equal((await j(`${B}/containers/${c.id}`, { box: 'LCLX' })).ok, false);
  const LP = require('../src/routes/loadplan');
  const ci = await LP.containerIndex(db);
  assert.match(ci.labelFor(db.tables.plan_orders.find((o) => o.id === o1.id)).text, /^(Sails ~\w+ \d+|Not scheduled yet) · LCL · Yantian → LA · Planned$/);
});

test('shipping documents: request on the loading date, reply by email read by AI, follow-ups for missing documents, draft editor, accept', async (t) => {
  process.env.RESEND_API_KEY = 're_test';
  const realFetch = global.fetch; const sent = []; let aiAnswer = null;
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response('{"id":"em_1"}', { status: 200 }); }
    if (String(url).includes('api.anthropic.com')) return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_shipment', input: aiAnswer }] }), { status: 200 });
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const SD = require('../src/shipdocs');
  const config = { publicUrl: 'http://t' };
  const h = await db.insert('suppliers', { name: 'Huanger', contact_name: 'Lin Wei', email: 'sales@huanger.cn' });
  const sail = await db.insert('sailings', { origin: 'CNYTN', destination: 'USLGB', carrier: 'COSCO', etd: '2026-12-04', transit_days: 15 });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: '40HQ', status: 'booked', loading_date: '2026-12-01', sailing_id: sail.id, created_at: new Date().toISOString() });
  const o = await db.insert('plan_orders', { supplier_id: h.id, po: '800018', product: 'Teether Ball Toy', qty: 8028, cartons: 335, cbm: 10.15, carton_l_cm: 48, carton_w_cm: 38, carton_h_cm: 35, ready_date: '2026-11-28', port: 'CNYTN', container_id: c.id });
  await db.insert('products', { supplier_id: h.id, product_name: 'Teether Ball Toy', carton_l_cm: 48, carton_w_cm: 38, carton_h_cm: 35 });
  const run = (iso) => SD.runShipConfirmations({ db, config, now: new Date(iso) });

  // 8:30 China time: scheduled, not sent; 9:30: sent — English, reply by email, no link
  await run('2026-12-01T00:30:00Z');
  assert.equal(db.tables.ship_confirmations.length, 1); assert.equal(db.tables.ship_confirmations[0].status, 'scheduled'); assert.equal(sent.length, 0);
  await run('2026-12-01T01:30:00Z');
  const sc = db.tables.ship_confirmations[0];
  assert.equal(sc.status, 'sent'); assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ['sales@huanger.cn']);
  assert.match(sent[0].subject, /^Shipment confirmation & documents – PO 800018 – Yantian, Dec 1 \[LBS-[A-Z0-9]{5}\]$/);
  assert.match(sent[0].text, /^Dear Lin Wei,/); assert.match(sent[0].text, /container number and seal number/); assert.match(sent[0].text, /Loading photos/);
  assert.match(sent[0].text, /reply to this email with the files attached/i);
  assert.doesNotMatch(sent[0].text + sent[0].html, /\/ship\/|upload them here/); assert.doesNotMatch(sent[0].text + sent[0].html, /[一-鿿]/);
  assert.ok([].concat(sent[0].reply_to).includes('docs@in.lulyboo.space'));
  await run('2026-12-01T05:30:00Z');
  assert.equal(sent.length, 1);

  // no reply: reminders on day 2 and 4, then overdue
  await run('2026-12-03T02:00:00Z');
  assert.equal(sent.length, 2); assert.match(sent[1].subject, /^Reminder: /); assert.equal(sc.reminders, 1);
  await run('2026-12-04T02:00:00Z'); assert.equal(sent.length, 2);
  await run('2026-12-05T02:00:00Z'); assert.equal(sent.length, 3);
  await run('2026-12-09T02:00:00Z'); assert.equal(sent.length, 3);
  assert.equal(SD.stateOf(sc, '2026-12-09').key, 'overdue');

  // the supplier replies with invoice + packing list → AI reads the figures; the B/L is still missing
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  aiAnswer = { loaded: true, loaded_on: '2026-12-01', container_no: 'CSNU 6184207', seal_no: 'cn4471902', lines: [{ po: '800018', product: 'Teether Ball Toy', qty: 8028, cartons: 335, gross_kg: 3912, cbm: 11.02, carton_l_cm: 50, carton_w_cm: 38, carton_h_cm: 35, units_per_carton: 24 }], summary: 'Container loaded; CI and PL attached.' };
  const before = sent.length;
  const out = await SD.handleShipEmail({ db, config, from: 'Lin Wei <sales@huanger.cn>', subject: `RE: Shipment confirmation [${sc.code}]`, text: 'Container loaded today.', files: [{ name: 'PL 800018.pdf', buffer: Buffer.from('%PDF-1.4 x'), type: 'application/pdf' }, { name: 'CI-HG-1107.pdf', buffer: Buffer.from('%PDF-1.4 y'), type: 'application/pdf' }, { name: 'Warehouse receipt 800018.pdf', buffer: Buffer.from('%PDF-1.4 w'), type: 'application/pdf' }] });
  assert.ok(out.matched); assert.equal(sc.status, 'received'); assert.equal(sc.container_no, 'CSNU6184207'); assert.equal(sc.seal_no, 'CN4471902');
  assert.deepEqual(db.tables.plan_files.filter((f) => f.shipment_id === sc.id).map((f) => f.kind).sort(), ['Invoice', 'Packing list', 'Warehouse receipt']);
  assert.deepEqual(sc.missing, ['Bill of lading']);
  assert.ok(!db.tables.plan_orders.find((x) => x.id === o.id).shipped, 'loaded, but the booked container has not sailed: the line stays with it');
  assert.ok(sent.slice(before).some((m) => /^Huanger[^·]* · PO .* — /.test(m.subject) && /SHIPPING DOCUMENTS/.test(m.html || '')), 'owner email: supplier · PO — status');
  assert.equal((await SD.handleShipEmail({ db, config, from: 'x@y.cn', subject: 'RE: LBS-ZZZZZ', text: '' })).matched, false);

  // follow-up for the B/L: not before ETD + 3 (Dec 7) and 2 days after the reply; photos are optional, never chased
  sc.received_at = '2026-12-02T03:00:00Z';
  const n0 = sent.length;
  await run('2026-12-05T02:00:00Z'); assert.equal(sent.length, n0);                                  // B/L too early
  await run('2026-12-07T02:00:00Z');
  assert.equal(sent.length, n0 + 1);
  const fu = sent[sent.length - 1];
  assert.match(fu.subject, /^Missing shipping documents – PO 800018/);
  assert.match(fu.text, /Still missing:\n  1\. Bill of lading \(draft or final\)\n\nAlready received — thank you: Commercial invoice, Packing list, Warehouse receipt, Container CSNU6184207/);
  assert.doesNotMatch(fu.text, /Loading photos/);
  assert.equal(sc.followups, 1);
  await run('2026-12-08T02:00:00Z'); assert.equal(sent.length, n0 + 1);
  await run('2026-12-10T02:00:00Z'); assert.equal(sent.length, n0 + 2); assert.equal(sc.followups, 2);
  await run('2026-12-20T02:00:00Z'); assert.equal(sent.length, n0 + 2);
  assert.equal(SD.stateOf(sc, '2026-12-20').key, 'docs_missing');

  // PO page: follow-ups box, checklist states, comparison; list page; dashboard
  sc.last_followup_at = new Date(Date.now() - 5 * 864e5).toISOString();                         // pages use today's date
  const po = (await req(base, 'GET', `/admin/orders/view?supplier=${h.id}&po=800018`, { cookie })).text;
  assert.match(po, /id="shipment"/); assert.match(po, /Follow-ups/); assert.match(po, /optional · not chased/);
  assert.match(po, /10\.15 m³[\s\S]*11\.02 m³[\s\S]*\+8\.6%/); assert.match(po, /48×38×35 cm[\s\S]*50×38×35 cm/);
  assert.match(po, /data-sd-open data-kind="missing"/); assert.doesNotMatch(po, /\/ship\//);
  assert.match((await req(base, 'GET', '/admin/orders/shipping', { cookie })).text, /Huanger[\s\S]*Documents missing/);
  assert.match((await req(base, 'GET', '/admin', { cookie })).text, /Shipments with documents still missing/);
  assert.equal((await req(base, 'GET', `/ship/${sc.token}`)).status, 404);                          // no public upload page

  // draft editor: missing documents — received ticked off, B/L ticked; you can edit and send
  await db.update('sailings', { id: sail.id }, { etd: '2026-01-05' });                                                                        // B/L due by now (pages use today's date)
  const mj = JSON.parse((await req(base, 'GET', `/admin/orders/shipping/draft?kind=missing&id=${sc.id}`, { cookie })).text);
  assert.ok(mj.ok, mj.error); assert.deepEqual(mj.kinds, ['request', 'reminder', 'missing']); assert.equal(mj.code, sc.code);
  assert.deepEqual(mj.items.filter((x) => x.on).map((x) => x.text), ['Bill of lading (draft or final)']);
  assert.deepEqual(mj.items.filter((x) => x.state === 'have').map((x) => x.text).length, 4);              // confirmation, CI, PL, warehouse receipt
  assert.equal(mj.items.find((x) => /Loading photos/.test(x.text)).state, 'opt');
  assert.match(mj.received.join(), /Commercial invoice/); assert.equal(mj.greet, 'Lin Wei'); assert.match(mj.fixed, /800018 · Teether Ball Toy/);
  const sj = JSON.parse((await req(base, 'POST', '/admin/orders/shipping/send', { cookie, form: new URLSearchParams([['kind', 'missing'], ['id', sc.id], ['to', 'sales@huanger.cn,docs@huanger.cn'], ['cc', ''], ['subject', 'B/L please – PO 800018'], ['intro', 'Hello Lin, we still need the B/L.'], ['item', 'Bill of lading (draft or final)'], ['item', 'Certificate of origin'], ['received', '0']]).toString() })).text);
  assert.ok(sj.ok, sj.error);
  const last = sent[sent.length - 1];
  assert.deepEqual(last.to, ['sales@huanger.cn', 'docs@huanger.cn']); assert.equal(last.cc, undefined);
  assert.match(last.subject, /^B\/L please – PO 800018 \[LBS-[A-Z0-9]{5}\]$/);
  assert.match(last.text, /Hello Lin, we still need the B\/L\.[\s\S]*Still missing:\n  1\. Bill of lading \(draft or final\)\n  2\. Certificate of origin/);
  assert.doesNotMatch(last.text, /Already received/);
  assert.equal(JSON.parse((await req(base, 'POST', '/admin/orders/shipping/send', { cookie, form: { kind: 'reminder', id: sc.id, to: 'not-an-email', subject: 'x', intro: 'y', item: 'z' } })).text).ok, false);
  assert.equal(JSON.parse((await req(base, 'POST', '/admin/orders/shipping/send', { cookie, form: { kind: 'reminder', id: sc.id, to: 'a@b.cn', subject: 'x', intro: 'y' } })).text).ok, false);   // nothing to ask for

  // pause / move the next follow-up
  assert.equal((await req(base, 'POST', `/admin/orders/shipping/${sc.id}/pause`, { cookie, form: { value: '1' } })).status, 303);
  assert.equal(sc.paused, true);
  assert.equal((await req(base, 'POST', `/admin/orders/shipping/${sc.id}/next`, { cookie, form: { date: '2026-12-30' } })).status, 303);
  assert.equal(sc.next_followup, '2026-12-30');

  // the B/L arrives → nothing missing; accept saves the actual figures
  aiAnswer = { bl_no: 'COSU6402718830', summary: 'B/L attached.' };
  await SD.handleShipEmail({ db, config, from: 'sales@huanger.cn', subject: `RE: [${sc.code}]`, text: 'B/L attached', files: [{ name: 'BL COSU6402718830.pdf', buffer: Buffer.from('%PDF bl'), type: 'application/pdf' }] });
  assert.deepEqual(sc.missing, []); assert.equal(sc.bl_no, 'COSU6402718830'); assert.equal(sc.followups, 0);
  const acc = await req(base, 'POST', `/admin/orders/shipping/${sc.id}/accept`, { cookie, form: { container_no: 'csnu6184207', seal_no: 'CN4471902', bl_no: 'COSU6402718830', loaded_on: '2026-12-01', products: '1' } });
  assert.equal(acc.status, 303);
  const line = db.tables.plan_orders.find((x) => x.id === o.id);
  assert.equal(line.cbm, 11.02); assert.equal(line.gross_kg, 3912); assert.equal(line.carton_l_cm, 50); assert.equal(line.cbm_estimated, false);
  assert.equal(db.tables.plan_containers[0].container_no, 'CSNU6184207');
  assert.equal(db.tables.products[0].carton_l_cm, 50);
  assert.equal(sc.status, 'complete'); assert.equal(SD.stateOf(sc, '2026-12-20').key, 'complete'); assert.equal(sc.actual.cbm, 11.02);
  assert.match((await req(base, 'GET', '/admin/orders/shipping?tab=complete', { cookie })).text, /Supplier shipping record[\s\S]*Huanger[\s\S]*\+8\.6%/);

  // a PO without a container plan: draft by PO (nothing saved), send; a delay by email re-plans it
  delete process.env.ANTHROPIC_API_KEY;
  const o2 = await db.insert('plan_orders', { supplier_id: h.id, po: '800020', product: 'Bath Duck', qty: 500, cbm: 1.2, port: 'CNYTN' });
  await db.insert('supplier_users', { supplier_id: h.id, name: 'Amy Zhou', email: 'amy@huanger.cn', status: 'active' });
  assert.match((await req(base, 'GET', `/admin/orders/view?supplier=${h.id}&po=800020`, { cookie })).text, /Request shipping documents now/);
  const nBefore = db.tables.ship_confirmations.length;
  const dj = JSON.parse((await req(base, 'GET', `/admin/orders/shipping/draft?kind=request&supplier=${h.id}&po=800020`, { cookie })).text);
  assert.ok(dj.ok, dj.error); assert.equal(db.tables.ship_confirmations.length, nBefore); assert.deepEqual(dj.kinds, ['request']);
  assert.deepEqual(dj.to.map((x) => [x.email, x.on]), [['sales@huanger.cn', true], ['amy@huanger.cn', false]]);
  assert.ok(dj.items.every((x) => x.on)); assert.match(dj.items[0].text, /how it shipped: container number \(FCL\), warehouse receipt \(LCL\) or courier tracking number/);
  assert.equal(dj.choose, true); assert.deepEqual(Object.keys(dj.modes), ['FCL', 'LCL', 'COURIER']);
  // "Ships as LCL": no container / seal number, warehouse receipt and house B/L instead
  const dl = JSON.parse((await req(base, 'GET', `/admin/orders/shipping/draft?kind=request&supplier=${h.id}&po=800020&mode=LCL`, { cookie })).text);
  assert.equal(dl.mode, 'LCL'); assert.doesNotMatch(dl.items.map((x) => x.text).join('|'), /container number|seal/);
  assert.match(dl.items.map((x) => x.text).join('|'), /delivered to the CFS warehouse[\s\S]*Warehouse receipt \(FCR\)[\s\S]*House bill of lading/);
  const dc = JSON.parse((await req(base, 'GET', `/admin/orders/shipping/draft?kind=request&supplier=${h.id}&po=800020&mode=COURIER`, { cookie })).text);
  assert.match(dc.items.map((x) => x.text).join('|'), /courier and tracking number[\s\S]*Courier waybill \(AWB\)/);
  const s2 = JSON.parse((await req(base, 'POST', '/admin/orders/shipping/send', { cookie, form: new URLSearchParams([['kind', 'request'], ['supplier', h.id], ['po', '800020'], ['mode', 'LCL'], ['to', 'sales@huanger.cn'], ['subject', dl.subject], ['intro', dl.intro], ...dl.items.map((x) => ['item', x.text])]).toString() })).text);
  assert.ok(s2.ok, s2.error);
  const sc2 = db.tables.ship_confirmations.find((x) => x.id === s2.id);
  assert.equal(sc2.status, 'sent'); assert.equal(sc2.mode, 'LCL'); assert.match(sent[sent.length - 1].text, /Warehouse receipt \(FCR\)/); assert.doesNotMatch(sent[sent.length - 1].text, /seal number/);
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  aiAnswer = { delayed: true, new_date: '2026-12-20', summary: 'Shipment moved to Dec 20.' };
  await SD.handleShipEmail({ db, config, from: 'sales@huanger.cn', subject: `RE: [${sc2.code}]`, text: 'Sorry, shipping on Dec 20 instead.' });
  assert.equal(sc2.status, 'scheduled'); assert.equal(sc2.due_date, '2026-12-20'); assert.ok(!db.tables.plan_orders.find((x) => x.id === o2.id).shipped);

  // Load containers: loading date can be set
  assert.ok(JSON.parse((await req(base, 'POST', `/admin/logistics/planning/containers/${c.id}`, { cookie, form: { loading_date: '2026-12-02' } })).text).ok);
  assert.equal(db.tables.plan_containers[0].loading_date, '2026-12-02');
});

test('PO / packing list upload: AI adds product lines, packing → product, volume from quantity', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch; let answer = null; const prompts = [];
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('api.anthropic.com')) { prompts.push(JSON.parse(opts.body).messages[0].content.map((c) => c.text || '').join('')); return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_orders', input: answer }] }), { status: 200 }); }
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const k = await db.insert('suppliers', { name: 'Shenzhen Kean' });
  const cat = await db.insert('products', { supplier_id: k.id, product_name: 'Silicone Suction Plate', supplier_sku: 'KS-200' });
  const ph = await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900018', ready_date: '2026-12-01', port: 'CNYTN', production_status: 'Under production' });
  const upload = async (name, kind) => {
    const fd = new FormData(); fd.append('supplier_id', k.id); fd.append('pos', 'PO900018'); fd.append('kind', kind); fd.append('read', '1'); fd.append('back', `/admin/orders/view?supplier=${k.id}&po=PO900018`);
    fd.append('file', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), name);
    return fetch(`${base}/admin/logistics/planning/files`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  };
  // 1. signed PO: two products, no PO number on the lines
  answer = { orders: [{ po: '', product: 'KS-100 - Silicone Bib', sku: 'KS-100', qty: 4000, unit_price: 0.85, currency: 'USD' }, { po: '', product: 'Silicone Suction Plate', sku: 'KS-200', qty: 3600 }] };
  const r1 = await upload('PO900018_Kean Signed.pdf', 'PO');
  assert.equal(r1.status, 303); assert.match(r1.headers.get('location'), /\/admin\/orders\/view.*#docs/);
  assert.match(prompts[0], /purchase order from Shenzhen Kean/); assert.match(prompts[0], /PO PO900018/);
  let ls = db.tables.plan_orders.filter((o) => o.po.replace(/^PO/, '') === '900018');
  assert.equal(ls.length, 2);                                                                  // placeholder replaced
  assert.ok(!ls.some((o) => o.id === ph.id));
  assert.ok(ls.every((o) => o.ready_date === '2026-12-01' && o.port === 'CNYTN'));            // kept its date and port
  assert.ok(ls.some((o) => o.product === 'Silicone Bib'));                                     // SKU taken off the name
  assert.equal(db.tables.products.length, 2);                                                  // new item added, existing one not duplicated
  const bib = db.tables.products.find((p) => p.supplier_sku === 'KS-100');
  assert.equal(bib.product_name, 'Silicone Bib'); assert.equal(bib.unit_price, 0.85); assert.equal(bib.status, 'Selected'); assert.equal(bib.fob_port, 'Yantian'); assert.match(bib.factory_notes, /PO900018/);
  const again = await upload('PO900018_Kean Signed.pdf', 'PO');                               // same file twice → stored once
  assert.match(decodeURIComponent(again.headers.get('set-cookie') || ''), /already stored/);
  assert.equal(db.tables.plan_files.filter((f) => f.name === 'PO900018_Kean Signed.pdf').length, 1);
  // 2. packing list, product name written differently, matched by SKU
  answer = { orders: [{ po: 'PO900018', product: 'Suction plate (silicone) blue', sku: 'KS 200', units_per_carton: 48, carton_l_cm: 52, carton_w_cm: 40, carton_h_cm: 30, carton_gw_kg: 11.5, carton_nw_kg: 10.2 }] };
  const r2 = await upload('PL PO900018.pdf', 'Packing list');
  assert.equal(r2.status, 303);
  ls = db.tables.plan_orders.filter((o) => o.po === '900018');
  assert.equal(ls.length, 2);
  const plate = ls.find((o) => o.sku === 'KS-200');
  assert.equal(plate.product, 'Silicone Suction Plate');                                      // name from the PO kept
  assert.equal(plate.units_per_carton, 48); assert.equal(plate.cartons, 75);                   // 3600 / 48
  assert.equal(plate.cbm, 4.68); assert.equal(plate.gross_kg, 862.5); assert.equal(plate.cbm_estimated, true);
  const c = db.tables.products.find((p) => p.id === cat.id);
  assert.equal(c.carton_l_cm, 52); assert.equal(c.units_per_carton, 48);                       // standard packing on the catalog product
  assert.equal(db.tables.products.length, 2);                                                  // packing-list name variant did not add a product
  assert.equal(c.carton_nw_kg, 10.2); assert.equal(c.carton_gw_kg, 11.5);
  // a later packing list with a different carton: the item's packaging stays (fixed) — the line gets a warning
  answer = { orders: [{ po: 'PO900018', product: 'Silicone Suction Plate', sku: 'KS-200', units_per_carton: 50, carton_l_cm: 54, carton_w_cm: 40, carton_h_cm: 30, carton_gw_kg: 12 }] };
  await upload('PL PO900018 rev2.pdf', 'Packing list');
  const c2 = db.tables.products.find((p) => p.id === cat.id);
  assert.equal(c2.carton_l_cm, 52); assert.equal(c2.units_per_carton, 48); assert.equal(c2.carton_nw_kg, 10.2);
  const plate2 = db.tables.plan_orders.find((o) => o.po === '900018' && o.sku === 'KS-200');
  assert.equal(plate2.cartons, 75); assert.equal(plate2.cbm, 4.68); assert.equal(plate2.units_per_carton, 48);    // 3600 / 48 × 0.0624 m³
  assert.ok(plate2.pack_check.warn.some((w) => /Packing list: 50 pcs\/ctn — item packaging: 48 pcs\/ctn/.test(w)), plate2.pack_check.warn.join(' | '));
  const po = await req(base, 'GET', `/admin/orders/view?supplier=${k.id}&po=PO900018`, { cookie });
  assert.match(po.text, /48 pcs\/ctn · 52×40×30 cm · 11\.5 kg\/ctn · 75 ctns/); assert.match(po.text, /Packing list: 50 pcs\/ctn — item packaging: 48 pcs\/ctn/); assert.match(po.text, /✓ In Shenzhen Kean(?:'|&#39;)s products/); assert.doesNotMatch(po.text, /Add \d+ products? to/);
  // lines imported before this existed: button adds them
  await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900018', product: 'Flower rattle & teether', sku: 'FRT 001', qty: 5040 });
  const po2 = await req(base, 'GET', `/admin/orders/view?supplier=${k.id}&po=PO900018`, { cookie });
  assert.match(po2.text, /Add 1 product to Shenzhen Kean(?:'|&#39;)s product list/);
  const add = await req(base, 'POST', '/admin/orders/catalog', { cookie, form: { supplier: k.id, po: 'PO900018' } });
  assert.equal(add.status, 303); assert.ok(db.tables.products.some((p) => p.product_name === 'Flower rattle & teether' && p.supplier_sku === 'FRT 001')); assert.match(po.text, /name="read" value="1" checked> Read with AI/);
  // 3. the next PO for the same item gets its volume from the remembered packing
  answer = { orders: [{ po: 'PO900030', product: 'Silicone Suction Plate', sku: 'KS-200', qty: 960 }] };
  const fd = new FormData(); fd.append('supplier_id', k.id); fd.append('pos', 'PO900030'); fd.append('kind', 'PO'); fd.append('read', '1');
  fd.append('file', new Blob([Buffer.from('%PDF-1.4 x')], { type: 'application/pdf' }), 'PO900030.pdf');
  await fetch(`${base}/admin/logistics/planning/files`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  const next = db.tables.plan_orders.find((o) => o.po === '900030');
  assert.equal(next.cartons, 20); assert.equal(next.cbm, 1.25);                                  // 960 / 48 × 0.0624 m³ (the item's packaging)
  // 4. editing the quantity recalculates the volume
  const ef = new FormData(); for (const [kk, v] of Object.entries({ product: 'Silicone Suction Plate', qty: '1920', cbm: '1.3', units_per_carton: '48', carton_size: '52 x 40 x 30', carton_gw_kg: '11.5', back: '/admin/logistics/planning' })) ef.append(kk, v);
  await fetch(`${base}/admin/logistics/planning/${next.id}/edit`, { method: 'POST', body: ef, headers: { cookie }, redirect: 'manual' });
  const after = db.tables.plan_orders.find((o) => o.id === next.id);
  assert.equal(after.cartons, 40); assert.equal(after.cbm, 2.5);
});

test('PO re-import: "900018" = "PO900018", item-code names cleaned, cost stored and passed to products', async (t) => {
  const PL = require('../src/planning');
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  assert.equal(PL.normPo('PO 900018'), PL.normPo('900018')); assert.notEqual(PL.normPo('PO900018'), PL.normPo('PO900019'));
  const k = await db.insert('suppliers', { name: 'Shenzhen Kean Silicone Product' });
  await db.insert('products', { supplier_id: k.id, product_name: 'Flower rattle & teether', supplier_sku: 'FRT 001' });   // exists, no cost yet
  for (const [sku, name, qty] of [['BSTS 001', 'BSTS 001 - Silicone straps set of three', 5000], ['FRT 001', 'FRT 001 - Flower rattle & teether', 5040]]) await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900018', sku, product: name, qty, ready_date: '2026-10-30', port: 'CNYTN' });
  const read = [{ po: '900018', product: 'Silicone straps set of three', sku: 'BSTS 001', qty: 5000, unit_price: 0.85, currency: 'USD', ready_date: '2026-10-30' },
    { po: '900018', product: 'Flower rattle & teether', sku: 'FRT 001', qty: 5040, unit_price: 0.96, currency: 'USD', ready_date: '2026-10-30' }];
  const d = PL.diff(read, db.tables.plan_orders);
  assert.deepEqual(d.map((x) => x.change), ['updated', 'updated']);
  const r = await PL.save(db, k.id, read, { batch: 't', sourceName: 'PO900018_Kean Signed.pdf' });
  assert.equal(r.added, 0); assert.equal(r.updated, 2);
  const ls = db.tables.plan_orders.filter((o) => o.supplier_id === k.id);
  assert.equal(ls.length, 2); assert.ok(ls.every((o) => o.po === 'PO900018'));
  assert.deepEqual(ls.map((o) => o.product).sort(), ['Flower rattle & teether', 'Silicone straps set of three']);
  assert.deepEqual(ls.map((o) => o.unit_price).sort(), [0.85, 0.96]);
  const straps = db.tables.products.find((p) => p.supplier_sku === 'BSTS 001');
  assert.equal(straps.product_name, 'Silicone straps set of three'); assert.equal(straps.unit_price, 0.85);
  assert.equal(db.tables.products.find((p) => p.supplier_sku === 'FRT 001').unit_price, 0.96);           // existing product got its cost
  const po = await req(base, 'GET', `/admin/orders/view?supplier=${k.id}&po=PO900018`, { cookie });
  assert.match(po.text, /\$0\.85/); assert.match(po.text, /\$4,250\.00/); assert.match(po.text, /PO value[\s\S]*\$9,088\.40/);
  // a database without the new columns still saves the lines
  const upd = db.update.bind(db); let fails = 0;
  db.update = async (tbl, w, row) => { if (tbl === 'plan_orders' && 'unit_price' in row) { fails++; throw new Error("Could not find the 'unit_price' column of 'plan_orders' in the schema cache"); } return upd(tbl, w, row); };
  const r2 = await PL.save(db, k.id, [{ ...read[0], unit_price: 0.88 }], { batch: 't2', sourceName: 'x' });
  db.update = upd;
  assert.equal(r2.updated, 1); assert.equal(fails, 1);
});

test('duplicate PO lines ("900018" + "PO900018", same item) are flagged and merged', async (t) => {
  const PL = require('../src/planning');
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const k = await db.insert('suppliers', { name: 'Shenzhen Kean Silicone Product' });
  const a = await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900018', sku: 'BSTS 001', product: 'BSTS 001 - Silicone straps set of three', qty: 5000, ready_date: '2026-10-30', port: 'CNYTN', production_status: 'Ready for shipping', created_at: '2026-11-01T00:00:00Z' });
  await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900018', sku: 'FRT 001', product: 'FRT 001 - Flower rattle & teether', qty: 5040, ready_date: '2026-10-30', port: 'CNYTN', created_at: '2026-11-01T00:00:01Z' });
  await db.insert('plan_orders', { supplier_id: k.id, po: '900018', product: 'Silicone straps set of three', qty: 5000, unit_price: 0.85, currency: 'USD', ready_date: '2026-10-30', port: 'CNYTN', created_at: '2026-11-10T00:00:00Z' });
  await db.insert('plan_orders', { supplier_id: k.id, po: '900018', product: 'Flower rattle & teether', qty: 5040, unit_price: 0.96, currency: 'USD', ready_date: '2026-10-30', port: 'CNYTN', created_at: '2026-11-10T00:00:01Z' });
  await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900020', product: 'Silicone straps set of three', qty: 100 });   // other PO: not a duplicate
  assert.equal(PL.duplicateGroups(db.tables.plan_orders).length, 2);
  assert.match((await req(base, 'GET', '/admin/logistics/planning', { cookie })).text, /2 items appear twice on the same PO[\s\S]*Merge duplicates/);
  assert.match((await req(base, 'GET', `/admin/orders/view?supplier=${k.id}&po=PO900018`, { cookie })).text, /Merge duplicates/);
  const r = await req(base, 'POST', '/admin/logistics/planning/dedupe', { cookie, form: {} });
  assert.equal(r.status, 303);
  const ls = db.tables.plan_orders.filter((o) => PL.normPo(o.po) === '900018');
  assert.equal(ls.length, 2);
  assert.ok(ls.every((o) => o.po === 'PO900018'));
  const straps = ls.find((o) => o.id === a.id);
  assert.equal(straps.product, 'Silicone straps set of three'); assert.equal(straps.unit_price, 0.85); assert.equal(straps.production_status, 'Ready for shipping');
  assert.equal(ls.find((o) => o.sku === 'FRT 001').product, 'Flower rattle & teether');
  assert.equal(db.tables.plan_orders.filter((o) => o.po === 'PO900020').length, 1);
  assert.doesNotMatch((await req(base, 'GET', '/admin/logistics/planning', { cookie })).text, /Merge duplicates/);
});

test('orders: delete a line or a whole PO from the PO page (with confirm)', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const k = await db.insert('suppliers', { name: 'Kean' });
  const a = await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900018', product: 'Straps', qty: 5000 });
  await db.insert('plan_orders', { supplier_id: k.id, po: '900018', product: 'Rattle', qty: 5040 });
  await db.insert('plan_orders', { supplier_id: k.id, po: 'PO900020', product: 'Bib', qty: 10 });
  const url = `/admin/orders/view?supplier=${k.id}&po=PO900018`;
  const page = await req(base, 'GET', url, { cookie });
  assert.match(page.text, /data-confirm="Delete this line \(PO900018 · Straps\)/); assert.match(page.text, /Delete PO<\/button>/);
  assert.doesNotMatch(page.text, /onsubmit=/);
  const r1 = await req(base, 'POST', `/admin/logistics/planning/${a.id}/delete`, { cookie, form: { back: url } });
  assert.equal(r1.location, url);
  assert.equal(db.tables.plan_orders.length, 2);
  const r2 = await req(base, 'POST', '/admin/orders/delete', { cookie, form: { supplier: k.id, po: 'PO900018' } });
  assert.equal(r2.location, '/admin/orders');
  assert.deepEqual(db.tables.plan_orders.map((o) => o.po), ['PO900020']);
});

test('carrier refresh: what COSCO answered is shown in the Carrier APIs box', async (t) => {
  const SC = require('../src/schedules');
  process.env.COSCO_API_KEY = 'k'; process.env.COSCO_SECRET_KEY = 's';
  const realFetch = global.fetch; const bodies = [];
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('coscoshipping')) { const b = JSON.parse(opts.body.toString()); bodies.push(b); return new Response(JSON.stringify(!b.originCity.startsWith('Nansha') ? { code: '0', data: { content: { data: [] } } } : { code: '500', message: 'failed call!!!' }), { status: 200 }); }
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.COSCO_API_KEY; delete process.env.COSCO_SECRET_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  await req(base, 'POST', '/admin/logistics/schedules/refresh', { cookie, form: {} });
  assert.equal(bodies.length, 8);                                                        // every lane tried
  assert.ok(bodies.every((b) => b.originCityUuid && b.destinationCityUuid));
  assert.equal(SC.LAST_RUN.COSCO.lanes, 8);
  const page = (await req(base, 'GET', '/admin/logistics/schedules', { cookie })).text;
  assert.match(page, /Last check[\s\S]*8 lanes · 0 sailings · 2 failed/);
  assert.match(page, /What COSCO answered[\s\S]*Guangzhou→Long Beach: COSCO error 500: failed call!!!/); assert.match(page, /Ningbo→Long Beach: COSCO answered without sailings/);
});

test('PO import with SKUs only: each SKU is its own line (never "whole PO"), name from the product list, SKU editable in review', async (t) => {
  const PL = require('../src/planning');
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch;
  const answer = { orders: [{ po: '800019', sku: 'TBT 001', qty: 8028, production_status: 'in production', ready_date: '2026-11-26' }, { po: '800019', sku: 'LTT 001', qty: 5000, production_status: 'in production', ready_date: '2026-11-26' }, { po: '800025', sku: 'LTTP 001', qty: 5000, ready_date: '2026-12-13' }] };
  global.fetch = async (url, opts = {}) => (String(url).includes('api.anthropic.com') ? new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_orders', input: answer }] }), { status: 200 }) : realFetch(url, opts));
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const h = await db.insert('suppliers', { name: 'Huanger' });
  await db.insert('products', { supplier_id: h.id, product_name: 'Teething bite toy', supplier_sku: 'TBT-001' });
  const r = await PL.readOrders({ name: 'status.png', buffer: Buffer.from('x'), text: '' });
  assert.deepEqual(r.orders.map((o) => o.product), ['TBT 001', 'LTT 001', 'LTTP 001']);
  // review screen shows SKU column and the catalog name
  const fd = new FormData(); fd.append('supplier_id', h.id); fd.append('file', new Blob([Buffer.from('%PDF-1.4')], { type: 'application/pdf' }), 'status.pdf');
  const rev = await (await fetch(`${base}/admin/logistics/planning/import`, { method: 'POST', body: fd, headers: { cookie } })).text();
  assert.match(rev, /<th>SKU<\/th>/); assert.match(rev, /name="r0_sku" value="TBT 001"/); assert.match(rev, /name="r0_product" value="Teething bite toy"/);
  assert.match(rev, /name="r1_product" value="LTT 001"/);
  // save: three separate lines
  const saved = await PL.save(db, h.id, [{ po: '800019', sku: 'TBT 001', product: null, qty: 8028 }, { po: '800019', sku: 'LTT 001', product: null, qty: 5000 }, { po: '800025', sku: 'LTTP 001', qty: 5000 }], { batch: 'b', sourceName: 's' });
  assert.equal(saved.added, 3);
  const ls = db.tables.plan_orders.filter((o) => o.supplier_id === h.id);
  assert.equal(ls.length, 3); assert.deepEqual(ls.map((o) => o.sku).sort(), ['LTT 001', 'LTTP 001', 'TBT 001']);
  assert.equal(ls.find((o) => o.sku === 'TBT 001').product, 'Teething bite toy');
  assert.equal(ls.find((o) => o.sku === 'LTT 001').product, 'LTT 001');
});

test('product page: fill from a file with AI returns fields to review, picks the matching product, stores the file', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch;
  const answer = { document_type: 'quotation', currency: 'USD', incoterm: 'FOB', fob_port: 'Shenzhen', products: [
    { product_name: 'Lion teether', supplier_sku: 'LTT 001', unit_price: 0.62, moq: 3000 },
    { product_name: 'Teething bite toy, silicone, BPA free', supplier_sku: 'TBT-001', materials: 'Food-grade silicone', unit_price: 0.78, units_per_carton: 200, carton_l_cm: 50, carton_w_cm: 40, carton_h_cm: 35, carton_gw_kg: 12.4, hs_code: '3924.90' }] };
  global.fetch = async (url, opts = {}) => (String(url).includes('api.anthropic.com') ? new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_products', input: answer }] }), { status: 200 }) : realFetch(url, opts));
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const h = await db.insert('suppliers', { name: 'Huanger' });
  const p = await db.insert('products', { supplier_id: h.id, product_name: 'TBT 001', supplier_sku: 'TBT 001', status: 'Selected', currency: 'USD' });
  const page = (await req(base, 'GET', `/admin/products/${p.id}`, { cookie })).text;
  assert.match(page, /data-aifill="\/admin\/products\/[^"]+\/ai-fill"/); assert.match(page, /Fill from a file with AI/); assert.match(page, /data-aifill-dlg/);
  const fd = new FormData(); fd.append('keep', '1'); fd.append('file', new Blob([Buffer.from('%PDF-1.4 quote')], { type: 'application/pdf' }), 'Huanger quotation.pdf');
  const j = await (await fetch(`${base}/admin/products/${p.id}/ai-fill`, { method: 'POST', body: fd, headers: { cookie } })).json();
  assert.ok(j.ok, j.error);
  assert.equal(j.products.length, 2); assert.equal(j.best, 1);                              // matched by SKU (TBT 001 = TBT-001)
  const v = j.products[1].values;
  assert.equal(v.product_name, 'Teething bite toy, silicone, BPA free'); assert.equal(v.unit_price, 0.78); assert.equal(v.fob_port, 'Shenzhen'); assert.equal(v.carton_gw_kg, 12.4);
  assert.equal(j.labels.carton_l_cm[2], 'packing');
  assert.equal(j.stored, 'Huanger quotation.pdf');
  assert.ok(db.tables.supplier_documents.some((d) => d.product_id === p.id && d.kind === 'specification'));
  assert.equal(db.tables.products.find((x) => x.id === p.id).product_name, 'TBT 001');            // nothing saved to the product
  const bad = await (await fetch(`${base}/admin/products/${p.id}/ai-fill`, { method: 'POST', body: (() => { const f = new FormData(); f.append('file', new Blob(['x']), 'notes.docx'); return f; })(), headers: { cookie } })).json();
  assert.equal(bad.ok, false);
});

test('volume from packing written in the product description; line pcs/carton kept; product carton fields filled', async (t) => {
  const PL = require('../src/planning');
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const h = await db.insert('suppliers', { name: 'Huanger' });
  const p = await db.insert('products', { supplier_id: h.id, product_name: 'TBT 001', supplier_sku: 'TBT 001', description: 'Teething toy, product size 8x6x2cm. Carton size: 60*40*35cm, 36pcs/ctn, G.W.: 12.5kg' });
  const line = await db.insert('plan_orders', { supplier_id: h.id, po: '800019', sku: 'TBT 001', product: 'TBT 001', qty: 8028, units_per_carton: 36, port: 'CNYTN', ready_date: '2026-11-26' });
  assert.equal(PL.packingFromText('Item size 18 x 18 x 3.9 cm, color box'), null);
  const page = await req(base, 'GET', '/admin/logistics/planning?view=table', { cookie });       // opening planning recalculates
  assert.equal(page.status, 200);
  const o = db.tables.plan_orders.find((x) => x.id === line.id);
  assert.equal(o.carton_l_cm, 60); assert.equal(o.carton_h_cm, 35); assert.equal(o.units_per_carton, 36);
  assert.equal(o.cartons, 223); assert.equal(o.cbm, 18.73); assert.equal(o.gross_kg, 2787.5); assert.equal(o.cbm_estimated, true);   // 8028/36 → 223 ctns × 0.084 m³
  const prod = db.tables.products.find((x) => x.id === p.id);
  assert.equal(prod.carton_l_cm, 60); assert.equal(prod.units_per_carton, 36); assert.equal(prod.carton_gw_kg, 12.5);
});

test('supplier holidays: AI read, save, calendar bands, portal page, confirm, reminder, delete', async (t) => {
  const { hashPassword } = require('../src/auth');
  const H = require('../src/holidays');
  const db = seedDb();
  const { server, base } = await startServer(db);
  const realFetch = global.fetch;
  let sent = null;
  global.fetch = async (url, opts) => {
    if (/anthropic/.test(String(url))) {
      sent = JSON.parse(opts.body);
      return new Response(JSON.stringify({ model: 'claude-test', usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: 'tool_use', name: 'record_holidays', input: { supplier_name: 'Melikey Silicone Co., Ltd', holidays: [{ name: 'Chinese New Year 2027', order_cutoff: '2026-12-01', last_ship: '2027-01-20', factory_from: '2027-01-25', factory_to: '2027-02-21', office_from: '2027-02-01', office_to: '2027-02-14', quotes: { factory_from: 'Jan 25' } }] } }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  process.env.ANTHROPIC_API_KEY = 'test';
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });

  const admin = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const sup = await db.insert('suppliers', { name: 'Melikey Silicone', email: 'm@melikey.cn', crm_status: 'Active' });
  await db.insert('supplier_users', { supplier_id: sup.id, email: 'm@melikey.cn', name: 'Amy', status: 'active', password_hash: await hashPassword('correct horse battery') });
  const supCookie = (await req(base, 'POST', '/login', { form: { email: 'm@melikey.cn', password: 'correct horse battery' } })).cookies.filter((x) => x.startsWith('lb_sup=')).map((x) => x.split(';')[0]).join('; ');

  // Lulyboo: AI reads a pasted email and matches the supplier
  const rd = await req(base, 'POST', '/admin/crm/holidays/read', { cookie: admin, form: { text: 'Factory holiday: Jan 25 – Feb 21, 2027', sent: '2026-11-01' } });
  const out = JSON.parse(rd.text);
  assert.equal(out.ok, true); assert.equal(out.supplierId, sup.id); assert.equal(out.holidays[0].factory_from, '2027-01-25'); assert.equal(out.holidays[0].quotes.factory_from, 'Jan 25');
  assert.match(JSON.stringify(sent.messages), /sent on 2026-11-01/);

  // Save with a reminder → CRM follow-up 7 days before the order cut-off
  const sv = await req(base, 'POST', '/admin/crm/holidays', { cookie: admin, form: { supplier_id: sup.id, ...out.holidays[0], quotes: '', remind: '1' } });
  assert.equal(sv.status, 303); assert.match(sv.location, /m=2027-01/);
  const h = db.tables.supplier_holidays[0];
  assert.equal(h.year, 2027); assert.equal(h.source, 'lulyboo');
  if (new Date().toISOString().slice(0, 10) > '2026-12-01') assert.equal((db.tables.crm_tasks || []).filter((x) => /Order cut-off/.test(x.title)).length, 0, 'cut-off already passed → no reminder');
  else { assert.equal(db.tables.crm_tasks.filter((x) => /Order cut-off 2026-12-01/.test(x.title)).length, 1);
  const due = db.tables.crm_tasks.find((x) => /Order cut-off/.test(x.title)).due_date; const today = new Date().toISOString().slice(0, 10); assert.equal(due, today > '2026-11-24' ? due : '2026-11-24'); assert.ok(due >= '2026-11-24'); }   // 7 days before the cut-off, or today once that day has passed
  assert.equal((await req(base, 'POST', '/admin/crm/holidays', { cookie: admin, form: { supplier_id: sup.id, name: 'Empty' } })).status, 303);
  assert.equal(db.tables.supplier_holidays.length, 1, 'no dates → not saved');

  // Calendar shows the closure bands and the filter
  const cal = await req(base, 'GET', '/admin/crm/calendar?m=2027-01', { cookie: admin });
  assert.equal(cal.status, 200);
  assert.match(cal.text, /hb hb-factory/); assert.match(cal.text, /data-cal-toggle="hol"/); assert.match(cal.text, /data-hol-dlg/);

  // Supplier portal: badge + page, sees own schedule, edits it, confirms
  const pg = await req(base, 'GET', '/portal/holidays?year=2027', { cookie: supCookie });
  assert.equal(pg.status, 200); assert.match(pg.text, /Chinese New Year 2027/); assert.match(pg.text, /hol-help/);
  const year = H.targetYear();
  const dash = await req(base, 'GET', '/portal', { cookie: supCookie });
  assert.match(dash.text, /hol-banner/);
  const cf = await req(base, 'POST', '/portal/holidays/confirm', { cookie: supCookie, form: { year: String(year) } });
  assert.equal(cf.status, 303);
  assert.equal(db.tables.suppliers.find((s) => s.id === sup.id).holidays_confirmed_year, year);
  assert.doesNotMatch((await req(base, 'GET', '/portal', { cookie: supCookie })).text, /hol-banner/);
  if (year === 2027) {
    await req(base, 'POST', '/portal/holidays', { cookie: supCookie, form: { id: h.id, name: 'CNY 2027', factory_from: '2027-01-26', factory_to: '2027-02-20' } });
    assert.equal(db.tables.supplier_holidays[0].factory_from, '2027-01-26');
    assert.equal(db.tables.suppliers.find((s) => s.id === sup.id).holidays_confirmed_year, null, 'change → confirm again');
  }
  // Another supplier cannot edit it
  const other = await db.insert('suppliers', { name: 'Other' });
  await db.insert('supplier_users', { supplier_id: other.id, email: 'o@o.cn', name: 'O', status: 'active', password_hash: await hashPassword('correct horse battery') });
  const oc = (await req(base, 'POST', '/login', { form: { email: 'o@o.cn', password: 'correct horse battery' } })).cookies.filter((x) => x.startsWith('lb_sup=')).map((x) => x.split(';')[0]).join('; ');
  assert.equal((await req(base, 'POST', '/portal/holidays', { cookie: oc, form: { id: h.id, name: 'x', factory_from: '2027-01-01' } })).status, 404);
  assert.doesNotMatch((await req(base, 'GET', '/portal/holidays?year=2027', { cookie: oc })).text, /class="hol-card"/);

  // Reminder email to suppliers who have not confirmed
  const acts0 = db.tables.supplier_activities.length;
  await db.update('suppliers', { id: sup.id }, { holidays_confirmed_year: null });
  assert.equal((await req(base, 'POST', '/admin/crm/holidays/remind', { cookie: admin, form: { year: String(year) } })).status, 303);
  assert.equal(db.tables.supplier_activities.slice(acts0).filter((a) => /Asked to confirm/.test(a.summary)).length, 0, 'nobody chosen → nothing sent');
  const calR = await req(base, 'GET', '/admin/crm/calendar?m=2027-01', { cookie: admin });
  assert.match(calR.text, /data-rem-dlg/); assert.match(calR.text, /class="cf on" data-rem-group="Active"/);
  const body = new URLSearchParams([['year', String(year)], ['ids', sup.id], ['extra', 'sales@factory.cn, bad-address'], ['subject', 'Hi'], ['en', 'Please confirm'], ['zh', '请确认']]).toString();
  const bad = await fetch(base + '/admin/crm/holidays/remind', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/x-www-form-urlencoded' }, body, redirect: 'manual' });
  assert.equal(bad.status, 303);
  assert.equal(db.tables.supplier_activities.slice(acts0).filter((a) => /Asked to confirm/.test(a.summary)).length, 0, 'bad extra address → nothing sent');
  const rm = await fetch(base + '/admin/crm/holidays/remind', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/x-www-form-urlencoded' }, body: body.replace('%2C+bad-address', ''), redirect: 'manual' });
  assert.equal(rm.status, 303);
  const asked = db.tables.supplier_activities.slice(acts0).filter((a) => /Asked to confirm/.test(a.summary));
  assert.deepEqual(asked.map((a) => a.supplier_id), [sup.id], 'only Active suppliers are emailed');

  // Delete removes the open reminder tasks too
  await req(base, 'POST', `/admin/crm/holidays/${h.id}/delete`, { cookie: admin, form: {} });
  assert.equal(db.tables.supplier_holidays.length, 0);
  assert.equal(db.tables.crm_tasks.filter((x) => /Order cut-off/.test(x.title) && !x.done).length, 0);
});

test('development thread: add a supplier reply by hand with categorised files, AI summary and checked quote', async (t) => {
  const { hashPassword } = require('../src/auth');
  const db = seedDb();
  const { server, base } = await startServer(db);
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (!/anthropic/.test(String(url))) return realFetch(url, opts);
    const b = JSON.parse(opts.body); const tool = b.tools?.[0]?.name;
    const input = tool === 'record_quote'
      ? { currency: 'USD', tiers: [{ qty: 3000, price: 2.35 }], tooling_cost: 3700, notes: 'Body mold 2800 + ear mold 900' }
      : { summary: '- Factory can make the 3D trunk.\n- Sample 25 days after mold payment.', language: 'Chinese', questions: [], commitments: ['Sample 25 days after mold payment'] };
    return new Response(JSON.stringify({ model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', name: tool, input }] }), { status: 200 });
  };
  process.env.ANTHROPIC_API_KEY = 'test';
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  const admin = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Huanger', email: 'h@huanger.cn', active: true });
  await db.insert('supplier_users', { supplier_id: s.id, email: 'lily@huanger.cn', name: 'Lily Chen', status: 'active', password_hash: await hashPassword('correct horse battery') });
  const p = await db.insert('dev_projects', { ref: 'DP-1003', name: 'Elephant musical toy', status: 'Sourcing', current_version: 1 });
  const inv = await db.insert('dev_invitations', { project_id: p.id, supplier_id: s.id, status: 'Viewed', ack_version: 1 });
  const thread = `/admin/projects/${p.id}/suppliers/${inv.id}`;

  const page0 = await req(base, 'GET', thread, { cookie: admin });
  assert.match(page0.text, /Add supplier&#39;s reply|Add supplier's reply/); assert.match(page0.text, /name="f_design"/); assert.match(page0.text, /name="f_pricing"/); assert.match(page0.text, /Lily Chen · lily@huanger.cn/);

  const fd = new FormData();
  fd.append('from', 'Lily Chen'); fd.append('channel', 'wechat'); fd.append('received_iso', '2026-11-10T17:20:00.000Z');
  fd.append('body', '工厂可以做3D象鼻。单价 USD 2.35 @ 3000pcs，模具 2800 + 900。'); fd.append('ai', '1'); fd.append('quote', '1');
  fd.append('f_design', new Blob(['ISO-10303']), 'elephant_body_v2.step');
  fd.append('f_image', new Blob([Buffer.alloc(2000, 1)]), 'trunk.jpg');
  fd.append('f_pricing', new Blob(['qty,price\n3000,2.35']), 'quotation.csv');
  const r = await fetch(base + `${thread}/log`, { method: 'POST', headers: { cookie: admin }, body: fd, redirect: 'manual' });
  assert.equal(r.status, 303);
  const msg = db.tables.dev_messages[0];
  assert.match(r.headers.get('location'), new RegExp(`quote=${msg.id}`));
  assert.equal(msg.direction, 'supplier'); assert.equal(msg.author, 'Lily Chen'); assert.equal(msg.source, 'manual');
  assert.equal(msg.created_at, '2026-11-10T17:20:00.000Z');
  assert.equal(msg.email.channel, 'wechat'); assert.match(msg.body, /3D trunk/); assert.match(msg.email.text, /3D象鼻/);
  assert.deepEqual(msg.attachments.map((a) => a.cat), ['design', 'image', 'pricing']);
  assert.equal(msg.email.quote_draft.tiers[0].price, 2.35);
  assert.equal(db.tables.dev_invitations[0].status, 'Questions');
  assert.equal(db.tables.dev_quotes?.length || 0, 0, 'not saved before checking');

  const chk = await req(base, 'GET', `${thread}?quote=${msg.id}`, { cookie: admin });
  assert.match(chk.text, /id="quote-check"/); assert.match(chk.text, /value="2.35"/); assert.match(chk.text, /value="3700"/);
  assert.match(chk.text, /WeChat · added by/); assert.match(chk.text, /Design files/); assert.match(chk.text, /Pricing/);

  const sv = await req(base, 'POST', `${thread}/quote`, { cookie: admin, form: { msg: msg.id, qty0: '3000', price0: '2.30', currency: 'USD', tooling_cost: '3700' } });
  assert.equal(sv.status, 303);
  const q = db.tables.dev_quotes[0];
  assert.equal(q.revision, 1); assert.equal(q.tiers[0].price, 2.3); assert.equal(q.attachments.length, 1); assert.equal(q.attachments[0].name, 'quotation.csv');
  assert.equal(db.tables.dev_invitations[0].status, 'Quoted');
  assert.equal(db.tables.dev_messages[0].email.quote_id, q.id); assert.equal(db.tables.dev_messages[0].email.quote_draft, null);
  assert.match((await req(base, 'GET', thread, { cookie: admin })).text, /Saved as latest quote/);

  // Nothing pasted and no files → refused
  assert.equal((await req(base, 'POST', `${thread}/log`, { cookie: admin, form: { from: 'Lily Chen', channel: 'phone', body: '' } })).status, 303);
  assert.equal(db.tables.dev_messages.length, 1);

  // The supplier sees the reply (their original words) in the portal thread
  const sc = (await req(base, 'POST', '/login', { form: { email: 'lily@huanger.cn', password: 'correct horse battery' } })).cookies.filter((x) => x.startsWith('lb_sup=')).map((x) => x.split(';')[0]).join('; ');
  const pt = await req(base, 'GET', `/portal/projects/${inv.id}`, { cookie: sc });
  assert.match(pt.text, /3D象鼻/); assert.match(pt.text, /WeChat/);
});

test('navigation: section tabs for the current area and ⌘K quick search', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Huizhou Melikey Silicone Product Co., Ltd.', email: 'm@melikey.cn', crm_status: 'Active' });
  await db.insert('plan_orders', { supplier_id: s.id, po: 'PO-4512', product: 'Silicone bib', qty: 6000 });
  await db.insert('plan_orders', { supplier_id: s.id, po: 'PO-4512', product: 'Suction plate', qty: 2000 });
  await db.insert('dev_projects', { ref: 'DP-1003', name: 'Elephant musical toy', status: 'Sourcing', current_version: 1 });

  const pg = await req(base, 'GET', '/admin/logistics/planning', { cookie });
  assert.equal(pg.status, 200);
  const sub = pg.text.slice(pg.text.indexOf('class="subnav"'));
  assert.match(sub, /Purchase orders/); assert.match(sub, /class="on"[^>]*>Container planning/); assert.match(sub, /Load containers/); assert.match(sub, /Import orders/);

  const r1 = JSON.parse((await req(base, 'GET', '/admin/quick?q=melikey', { cookie })).text).results;
  assert.ok(r1.some((x) => x.type === 'Supplier' && x.href === `/admin/suppliers/${s.id}`));
  assert.ok(r1.some((x) => x.type === 'PO' && /^PO-4512 · /.test(x.title) && /2 lines/.test(x.sub)), 'PO lines grouped into one PO');
  const r2 = JSON.parse((await req(base, 'GET', '/admin/quick?q=po 4512', { cookie })).text).results;
  assert.equal(r2.filter((x) => x.type === 'PO').length, 1);
  const r3 = JSON.parse((await req(base, 'GET', '/admin/quick?q=elephant', { cookie })).text).results;
  assert.equal(r3[0].type, 'Project');
  assert.deepEqual(JSON.parse((await req(base, 'GET', '/admin/quick?q=m', { cookie })).text).results, []);
  assert.notEqual((await req(base, 'GET', '/admin/quick?q=melikey')).status, 200, 'needs a login');
});

test('product AI fill: packing box reads pasted measurements / screenshots with packing hints', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  const realFetch = global.fetch; let sent = null;
  global.fetch = async (url, opts) => {
    if (!/anthropic/.test(String(url))) return realFetch(url, opts);
    sent = JSON.parse(opts.body);
    return new Response(JSON.stringify({ model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', name: 'record_products', input: { products: [{ product_name: 'Silicone bib', product_size_cm: '15.39 x 16.51 x 10.01', units_per_carton: 36, carton_l_cm: 40.49, carton_w_cm: 30.51, carton_h_cm: 37.01, carton_gw_kg: 5.1 }] } }] }), { status: 200 });
  };
  process.env.ANTHROPIC_API_KEY = 'test';
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Melikey' });
  const p = await db.insert('products', { supplier_id: s.id, product_name: 'Silicone bib', supplier_sku: 'MLK-B1', status: 'New' });

  const fd = new FormData(); fd.append('scope', 'packing'); fd.append('text', 'CASE PACK Weight (kg) 5.1 Dimensions 40.49 x 30.51 x 37.01 Size (units) 36');
  const r = await fetch(`${base}/admin/products/${p.id}/ai-fill`, { method: 'POST', headers: { cookie }, body: fd });
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.products[0].values.units_per_carton, 36); assert.equal(j.products[0].values.carton_gw_kg, 5.1); assert.equal(j.best, 0);
  const prompt = JSON.stringify(sent.messages);
  assert.match(prompt, /packing \/ measurement data for the product \\"Silicone bib\\"/); assert.match(prompt, /case pack/); assert.match(prompt, /40\.49 x 30\.51/);
  assert.equal(db.tables.supplier_documents?.length || 0, 0, 'pasted text is not stored as a document');

  const none = await fetch(`${base}/admin/products/${p.id}/ai-fill`, { method: 'POST', headers: { cookie }, body: new FormData() });
  assert.equal(none.status, 400);
});

test('development thread: AI email draft uses the thread and project, never internal price or notes', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  const realFetch = global.fetch; let sent = null;
  global.fetch = async (url, opts) => {
    if (!/anthropic/.test(String(url))) return realFetch(url, opts);
    sent = JSON.parse(opts.body);
    return new Response(JSON.stringify({ model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', name: 'draft_email', input: { body: 'Dear Lily,\n\nCould you send the quote by Nov 20?\n\nBest regards,\nOwner', body_zh: '您好 Lily，请在11月20日前报价。', pending: ['Quote not received', 'Mold cost for ears'] } }] }), { status: 200 });
  };
  process.env.ANTHROPIC_API_KEY = 'test';
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko' });
  const p = await db.insert('dev_projects', { ref: 'DP-1005', name: 'Salon teether set of 3', status: 'Sourcing', current_version: 1, summary: 'Silicone teethers', target_price_usd: 0.77, internal_notes: 'SECRET-NOTE' });
  const inv = await db.insert('dev_invitations', { project_id: p.id, supplier_id: s.id, status: 'Questions', ack_version: 1, created_at: '2026-11-01T00:00:00Z' });
  await db.insert('dev_messages', { invitation_id: inv.id, direction: 'supplier', author: 'Lily Wang', body: 'We can do food-grade silicone. Which colours?', attachments: [], created_at: '2026-11-03T02:00:00Z', source: 'email', email: { questions: ['Which Pantone colours?'], commitments: [] } });
  const thread = `/admin/projects/${p.id}/suppliers/${inv.id}`;
  assert.match((await req(base, 'GET', thread, { cookie })).text, /data-ad-dlg/);

  const r = await req(base, 'POST', `${thread}/draft`, { cookie, form: { purpose: 'quote', tone: 'firm', notes: 'Need it by Nov 20', zh: '1' } });
  const j = JSON.parse(r.text);
  assert.equal(j.ok, true); assert.match(j.body, /Dear Lily/); assert.match(j.body, /———\n\n您好/); assert.deepEqual(j.pending, ['Quote not received', 'Mold cost for ears']);
  const prompt = JSON.stringify(sent.messages);
  assert.match(prompt, /Ask for a quote/); assert.match(prompt, /polite but firm/); assert.match(prompt, /Need it by Nov 20/);
  assert.match(prompt, /Which Pantone colours/); assert.match(prompt, /contact Lily Wang/); assert.match(prompt, /No quote received yet/);
  assert.doesNotMatch(prompt, /SECRET-NOTE/); assert.doesNotMatch(prompt, /0\.77/);
  assert.equal(db.tables.dev_messages.length, 1, 'nothing saved or sent');
});

test('container planning map: lots by supplier & port, move lines between ports, set a supplier city', async (t) => {
  const PM = require('../src/portmap');
  assert.equal(PM.cityOf({ name: 'Huizhou Melikey Silicone Product Co., Ltd.' }).city.key, 'huizhou');
  assert.equal(PM.cityOf({ name: 'Guangdong Haixing Plastic', address: 'Chenghai District, Shantou' }).city.key, 'chenghai');
  assert.equal(PM.cityOf({ name: 'Huanger' }), null);
  assert.equal(PM.cityOf({ name: 'Huanger', geo_city: 'yiwu' }).how, 'set');
  const r = PM.rates([{ mode: 'FCL_40HQ', rate_usd: 3800, fees_per_shipment_usd: 1500, active: true }, { mode: 'FCL_40HQ', rate_usd: 3000, fees_per_shipment_usd: 1500, active: false }]);
  assert.equal(r['40HQ'], 5300); assert.equal(r.fromLogistics, true);

  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const iya = await db.insert('suppliers', { name: 'Hangzhou Iyahome Houseware' });
  const hu = await db.insert('suppliers', { name: 'Huanger' });
  const soon = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
  const a = await db.insert('plan_orders', { supplier_id: iya.id, po: 'PO-4524', product: 'Storage bins', qty: 2400, cbm: 11.6, ready_date: soon, port: 'CNSHA', shipped: false });
  const b = await db.insert('plan_orders', { supplier_id: iya.id, po: 'PO-4525', product: 'Baskets', qty: 900, cbm: 4, ready_date: soon, port: 'CNSHA', shipped: false, container_id: 'c1' });
  await db.insert('plan_orders', { supplier_id: hu.id, po: 'PO-9', product: 'Toy', cbm: 3, ready_date: soon, port: 'CNNGB', shipped: false });

  const pg = await req(base, 'GET', '/admin/logistics/planning?view=map&by=w4', { cookie });
  assert.equal(pg.status, 200);
  assert.match(pg.text, /class="on"[^>]*>Map</); assert.match(pg.text, /data-pm-data/); assert.match(pg.text, /portmap\.js/);
  const data = JSON.parse(pg.text.match(/<script type="application\/json" data-pm-data>([\s\S]*?)<\/script>/)[1]);
  const lot = data.lots.find((l) => l.sid === iya.id);
  assert.equal(lot.port, 'CNSHA'); assert.equal(lot.city, 'Hangzhou'); assert.equal(lot.cbm, 15.6); assert.equal(lot.locked, true); assert.equal(lot.orders.length, 2);
  assert.equal(data.lots.find((l) => l.sid === hu.id).ll, null);
  assert.match(pg.text, /Not on the map \(1\)/);

  const body = new URLSearchParams([['ids', a.id], ['ids', b.id], ['port', 'CNNGB']]);
  const mv = await (await fetch(`${base}/admin/logistics/planning/map/move`, { method: 'POST', headers: { cookie }, body })).json();
  assert.equal(mv.ok, true); assert.deepEqual(mv.moved.map((x) => x.from), ['CNSHA']); assert.deepEqual(mv.skipped, ['PO-4525']);
  assert.equal(db.tables.plan_orders.find((o) => o.id === a.id).port, 'CNNGB');
  assert.equal(db.tables.plan_orders.find((o) => o.id === b.id).port, 'CNSHA', 'line in a container plan is not moved');
  assert.ok(db.tables.supplier_activities.some((x) => /Loading port changed to Ningbo for PO PO-4524/.test(x.summary)));
  assert.equal((await fetch(`${base}/admin/logistics/planning/map/move`, { method: 'POST', headers: { cookie }, body: new URLSearchParams([['ids', a.id], ['port', 'XXX']]) })).status, 400);

  await req(base, 'POST', '/admin/logistics/planning/map/geo', { cookie, form: { supplier_id: hu.id, city: 'yiwu', by: 'w4' } });
  assert.equal(db.tables.suppliers.find((s) => s.id === hu.id).geo_city, 'yiwu');
  const pg2 = await req(base, 'GET', '/admin/logistics/planning?view=map&by=w4', { cookie });
  assert.doesNotMatch(pg2.text, /Not on the map/);
});

test('forwarder shipment data: quote-thread booking, shipments@ shipping advice matched by house B/L, ETA change, unmatched → attach, PO page', async (t) => {
  process.env.RESEND_API_KEY = 're_test'; process.env.MAILGUN_SIGNING_KEY = 'mg-key'; process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch; const sent = []; let aiAnswer = null;
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response('{"id":"em_1"}', { status: 200 }); }
    if (String(url).includes('api.anthropic.com')) return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_forwarder_update', input: aiAnswer }] }), { status: 200 });
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; for (const k of ['MAILGUN_SIGNING_KEY', 'RESEND_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[k]; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const crypto = require('node:crypto');
  const post = (fields, files = []) => {
    const ts = String(Math.floor(Date.now() / 1000)); const token = 'tok' + Math.random();
    const fd = new FormData();
    for (const [k, v] of Object.entries({ timestamp: ts, token, signature: crypto.createHmac('sha256', 'mg-key').update(ts + token).digest('hex'), ...fields })) fd.append(k, v);
    for (const [n, buf, type] of files) fd.append('attachment-1', new Blob([buf], { type }), n);
    return fetch(`${base}/hooks/mailgun-inbound`, { method: 'POST', body: fd }).then((r) => r.json());
  };
  const h = await db.insert('suppliers', { name: 'Huanger', email: 'sales@huanger.cn' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'requested', created_at: new Date().toISOString() });
  await db.insert('plan_orders', { supplier_id: h.id, po: '800018', product: 'Teether', qty: 100, cbm: 12.2, port: 'CNYTN', container_id: c.id });
  const C = () => db.tables.plan_containers.find((x) => x.id === c.id);
  const q = await db.insert('plan_quotes', { container_id: c.id, code: 'LBQ-AB123', company: 'Sino Freight', to_email: 'ops@sino.com', status: 'replied' });

  // a reply in the quote thread before booking is still a quote
  aiAnswer = { doc_type: 'other', summary: 'x' };
  // once chosen, a reply in the same thread is a shipment update: booking confirmation
  await db.update('plan_quotes', { id: q.id }, { status: 'chosen' });
  aiAnswer = { doc_type: 'booking_confirmation', forwarder: 'Sino Freight', booking_no: 'SF-77812', hbl_no: 'HKAL2611031A', vessel: 'CSCL Venus', voyage: '041E', pol: 'Yantian', pod: 'Long Beach', cfs_cutoff: '2026-11-13', etd: '2026-11-15', eta: '2026-11-30', summary: 'Booking confirmed.' };
  const r1 = await post({ recipient: 'quotes@in.lulyboo.space', from: 'Sino <ops@sino.com>', subject: 'RE: LCL quotation [LBQ-AB123]', 'body-plain': 'Booking confirmed, see attached.' }, [['SO.pdf', Buffer.from('%PDF-1.4 so'), 'application/pdf']]);
  assert.ok(r1.forwarder); assert.ok(r1.matched);
  const u1 = db.tables.fwd_updates[0];
  assert.equal(u1.container_id, c.id); assert.equal(u1.status, 'pending'); assert.match(u1.match_reason, /LBQ-AB123/); assert.equal(u1.files.length, 1);
  assert.ok(sent.some((m) => /Booking confirmation/.test(m.subject) && /FORWARDER UPDATE/.test(m.html || '')));
  assert.equal(C().fwd, undefined);                                                             // nothing saved until accepted

  // Shipping documents page shows it for review; accept → booked
  const sp = (await req(base, 'GET', '/admin/orders/shipping', { cookie })).text;
  assert.match(sp, /Forwarder updates/); assert.match(sp, /Booking confirmation/); assert.match(sp, /Matched to <b>[^<]*LCL[^<]*<\/b> by quote LBQ-AB123/); assert.match(sp, /HKAL2611031A[\s\S]*NEW/);
  const acc = await req(base, 'POST', `/admin/orders/shipping/fwd/${u1.id}/accept`, { cookie, form: { v_hbl_no: 'HKAL2611031A', v_eta: '2026-11-30', back: '/admin/orders/shipping' } });
  assert.equal(acc.status, 303);
  assert.equal(C().status, 'booked'); assert.equal(C().fwd.hbl_no, 'HKAL2611031A'); assert.equal(C().fwd.vessel, 'CSCL Venus'); assert.equal(u1.status, 'accepted');

  // shipping advice CC'd to shipments@ — matched by house B/L; ETA slips 4 days → notice; container shipped
  aiAnswer = { doc_type: 'shipping_advice', hbl_no: 'hkal 2611031a', mbl_no: 'COSU6402718830', container_no: 'CSNU6184207', atd: '2026-11-16', eta: '2026-12-04', summary: 'Sailed Nov 16.' };
  const r2 = await post({ recipient: 'shipments@in.lulyboo.space', from: 'ops@sino.com', subject: 'SHIPPING ADVICE HKAL2611031A', 'body-plain': 'Sailed.' });
  assert.ok(r2.matched);
  const u2 = db.tables.fwd_updates[1];
  assert.match(u2.match_reason, /house B\/L HKAL2611031A/);
  const n0 = sent.length;
  await req(base, 'POST', `/admin/orders/shipping/fwd/${u2.id}/accept`, { cookie, form: { v_eta: '2026-12-04', back: '/admin/orders/shipping' } });
  assert.equal(C().status, 'shipped'); assert.equal(C().container_no, 'CSNU6184207'); assert.equal(C().fwd.eta, '2026-12-04'); assert.equal(C().fwd.eta_prev, '2026-11-30');
  assert.ok(db.tables.plan_orders.every((l) => l.container_id !== c.id || l.shipped));
  assert.ok(sent.slice(n0).some((m) => /\[ETA moved\].*\+4 days/.test(m.subject)));

  // PO page: forwarder box with facts, sources, track link and the drop strip; journey steps
  const po = (await req(base, 'GET', `/admin/orders/view?supplier=${h.id}&po=800018`, { cookie })).text;
  assert.match(po, /Forwarder · Sino Freight/); assert.match(po, /COSU6402718830/); assert.match(po, /CSNU 6184207/); assert.match(po, /was Nov 30/);
  assert.match(po, /track-trace\.com\/container\?number=CSNU6184207/); assert.match(po, /data-fwc="[^"]+" data-fwc-name/);
  assert.match(po, /Booking confirmation · [A-Z][a-z]{2} \d+/);

  // Load containers: the shipped LCL shipment is listed "On the water"
  const lp = (await req(base, 'GET', '/admin/logistics/planning/load?port=CNYTN', { cookie })).text;
  assert.match(lp, /On the water/); assert.match(lp, /HBL HKAL2611031A/);

  // an arrival notice nobody can match → Unmatched; attach it from the list
  aiAnswer = { doc_type: 'arrival_notice', ata: '2026-12-04', summary: 'Cargo arrived Long Beach.' };
  await post({ recipient: 'shipments@in.lulyboo.space', from: 'ops@sino.com', subject: 'Arrival notice', 'body-plain': 'Arrived.' });
  const u3 = db.tables.fwd_updates[2];
  assert.equal(u3.container_id, null);
  assert.match((await req(base, 'GET', '/admin/orders/shipping', { cookie })).text, /Unmatched[\s\S]*Choose the container/);
  const bad = await req(base, 'POST', `/admin/orders/shipping/fwd/${u3.id}/accept`, { cookie, form: { back: '/admin/orders/shipping' } });
  assert.equal(bad.status, 303); assert.equal(u3.status, 'pending');
  await req(base, 'POST', `/admin/orders/shipping/fwd/${u3.id}/accept`, { cookie, form: { container: c.id, v_ata: '2026-12-04', back: '/admin/orders/shipping' } });
  assert.equal(u3.status, 'accepted'); assert.equal(C().fwd.ata, '2026-12-04');
  const FW = require('../src/forwarding');
  assert.equal(FW.stageOf(C().fwd), 'arrived');

  // dropping a screenshot on the shipment creates an update for that shipment; detach → unmatched; dismiss
  const fd = new FormData(); fd.append('back', `/admin/orders/view?supplier=${h.id}&po=800018`); fd.append('file', new Blob([Buffer.from('png')], { type: 'image/png' }), 'wechat.png');
  aiAnswer = { doc_type: 'eta_update', eta: '2026-12-05', summary: 'New ETA.' };
  const up = await fetch(`${base}/admin/orders/shipping/fwd/container/${c.id}`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  assert.equal(up.status, 303);
  const u4 = db.tables.fwd_updates[3];
  assert.equal(u4.container_id, c.id); assert.equal(u4.source, 'upload'); assert.match(up.headers.get('location'), new RegExp(`#fwd-${u4.id}$`));
  const file = await fetch(`${base}/admin/orders/shipping/fwd/${u4.id}/files/0?inline=1`, { headers: { cookie } });
  assert.equal(file.headers.get('x-frame-options'), 'SAMEORIGIN');
  await req(base, 'POST', `/admin/orders/shipping/fwd/${u4.id}/detach`, { cookie, form: { back: '/admin/orders/shipping' } });
  assert.equal(u4.container_id, null);
  await req(base, 'POST', `/admin/orders/shipping/fwd/${u4.id}/dismiss`, { cookie, form: { back: '/admin/orders/shipping' } });
  assert.equal(u4.status, 'dismissed');
  assert.match((await req(base, 'GET', '/admin', { cookie })).text, /Shipping documents to review|Forwarder updates/);
});

test('rate history: priced quotes are copied, kept after the container is deleted, compared per lane and type, LCL per W/M', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const h = await db.insert('suppliers', { name: 'Huanger' });
  const RH = require('../src/rate-history');
  const c1 = await db.insert('plan_containers', { port: 'CNYTN', box: '40HQ', status: 'requested', created_at: '2026-11-01T00:00:00Z' });
  await db.insert('plan_orders', { supplier_id: h.id, po: '1', port: 'CNYTN', cbm: 30, gross_kg: 4000, container_id: c1.id });
  const mk = (cid, company, total, extra = {}) => db.insert('plan_quotes', { container_id: cid, code: `LBQ-${company.slice(0, 5).toUpperCase()}`, company, status: 'replied', total_usd: total, ocean_usd: total ? total - 400 : null, sent_at: '2026-11-12T00:00:00Z', replied_at: '2026-11-12T05:00:00Z', transit_days: 27, ...extra });
  const a = await mk(c1.id, 'Sino Freight', 2390); await mk(c1.id, 'Topocean', 2520); await mk(c1.id, 'Dimerco', null, { status: 'sent', replied_at: null });
  const c2 = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'requested', created_at: '2026-11-02T00:00:00Z' });
  await db.insert('plan_orders', { supplier_id: h.id, po: '2', port: 'CNYTN', cbm: 12.2, gross_kg: 1182, container_id: c2.id });
  await mk(c2.id, 'Sino LCL', 905);

  // older quotes are copied once when the page opens (priced only)
  const pg = await req(base, 'GET', '/admin/logistics/rates', { cookie });
  assert.equal(pg.status, 200);
  assert.equal(db.tables.freight_quotes.length, 3);
  assert.match(pg.text, /Yantian → Los Angeles \/ Long Beach/); assert.match(pg.text, /Same request, side by side/); assert.match(pg.text, /Forwarders on this lane/);
  assert.match(pg.text, /\$2,390[\s\S]*\$2,520/);
  const lcl = db.tables.freight_quotes.find((r) => r.box === 'LCL');
  assert.equal(lcl.wm, 12.2); assert.equal(lcl.per_wm, 74.18); assert.equal(lcl.reply_hours, 5);
  assert.match((await req(base, 'GET', '/admin/logistics/rates?lane=CNYTN%3ELALB&box=LCL', { cookie })).text, /\$74 \/W\/M/);

  // choosing updates the copy; deleting the container keeps the history
  await req(base, 'POST', `/admin/logistics/planning/quotes/${a.id}/choose`, { cookie, form: {} });
  assert.equal(db.tables.freight_quotes.find((r) => r.quote_id === a.id).chosen, true);
  await req(base, 'POST', `/admin/logistics/planning/containers/${c1.id}/delete`, { cookie, form: {} });
  db.tables.plan_quotes = db.tables.plan_quotes.filter((q) => q.container_id !== c1.id);   // cascade
  const after = await req(base, 'GET', '/admin/logistics/rates', { cookie });
  assert.match(after.text, /Sino Freight[\s\S]*Chosen/);
  assert.equal(db.tables.freight_quotes.filter((r) => r.box === '40HQ').length, 2);

  // forwarder stats: cheapest in the same request, won
  const st = RH.forwarderStats(db.tables.freight_quotes.filter((r) => r.box === '40HQ'));
  assert.deepEqual(st.map((s) => [s.company, s.cheapest, s.won]), [['Sino Freight', 1, 1], ['Topocean', 0, 0]]);

  // leave out of the comparison; CSV export
  const tp = db.tables.freight_quotes.find((r) => r.company === 'Topocean');
  await req(base, 'POST', `/admin/logistics/rates/${tp.id}/exclude`, { cookie, form: { excluded: '1' } });
  assert.equal(tp.excluded, true);
  const csv = await req(base, 'GET', '/admin/logistics/rates/export.csv', { cookie });
  assert.match(csv.text, /Quoted,Forwarder,From,To,Type/); assert.match(csv.text, /Topocean,CNYTN,Los Angeles \/ Long Beach,40HQ,30/);
});

test('forwarder: a shipping advice before the ETD is not "sailed" yet; supplier B/L fills the house B/L', async () => {
  const FW = require('../src/forwarding');
  const day = '2026-11-15';
  assert.equal(FW.stageOf({ sailed: true, etd: '2026-11-18', eta: '2026-12-01' }, day), 'booked');
  assert.equal(FW.stageOf({ sailed: true, etd: '2026-11-18', eta: '2026-12-01' }, '2026-11-18'), 'on_water');
  const db = seedDb();
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'shipped', fwd: { forwarder: 'Affinity', booking_no: 'YN0013', sailed: true, etd: PL_add(3), eta: PL_add(16), pod: 'Los Angeles' } });
  await db.insert('plan_orders', { supplier_id: 's', po: '800018', port: 'CNYTN', container_id: c.id, shipped: true });
  const FR = require('../src/routes/forwarding');
  const box = String(await FR.fwdBox(db, c.id, '/x', { supplierBl: 'HKAL2611031A' }));
  assert.match(box, /HKAL2611031A[\s\S]*from the supplier&#39;s B\/L|HKAL2611031A[\s\S]*from the supplier's B\/L/);
  assert.match(box, /<span>ETD<\/span>/);
  // marked shipped (by you) stays shipped even though the ship hasn't sailed yet
  assert.equal(db.tables.plan_containers[0].status, 'shipped'); assert.equal(db.tables.plan_orders[0].shipped, true);
});
function PL_add(n) { return new Date(Date.now() + n * 864e5).toISOString().slice(0, 10); }

test('split by quantity: whole cartons, linked parts, auto-merge when they meet again, merge back, partial quantity in the supplier email', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const h = await db.insert('suppliers', { name: 'Yuanyi' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: '20GP', status: 'planned', created_at: new Date().toISOString() });
  const l = await db.insert('plan_orders', { supplier_id: h.id, po: '500024', product: 'Silicone bib', qty: 8400, cartons: 210, units_per_carton: 40, cbm: 8.4, gross_kg: 1029, port: 'CNYTN', container_id: c.id, ready_date: '2026-11-15' });
  const P = '/admin/logistics/planning';
  const rows = () => db.tables.plan_orders.filter((x) => x.po === '500024');

  // the load page carries what the split dialog needs
  const page = (await req(base, 'GET', `${P}/load?port=CNYTN`, { cookie })).text;
  assert.match(page, /&quot;upc&quot;:40/); assert.match(page, /&quot;root&quot;:/);

  // invalid amounts
  let r = await req(base, 'POST', `${P}/split`, { cookie, form: { order: l.id, keep: '210' } });
  assert.equal(JSON.parse(r.text).ok, false);

  r = JSON.parse((await req(base, 'POST', `${P}/split`, { cookie, form: { order: l.id, keep: '93' } })).text);
  assert.ok(r.ok);
  assert.deepEqual([r.kept.cartons, r.kept.qty, r.kept.cbm, r.kept.kg, r.kept.part, r.kept.container], [93, 3720, 3.72, 455.7, 1, c.id]);
  assert.deepEqual([r.part.cartons, r.part.qty, r.part.cbm, r.part.kg, r.part.part, r.part.root, r.part.container], [117, 4680, 4.68, 573.3, 2, l.id, null]);
  assert.equal(rows().length, 2);
  const p2 = rows().find((x) => x.split_no === 2);
  assert.equal(p2.product, 'Silicone bib'); assert.equal(p2.ready_date, '2026-11-15'); assert.equal(p2.split_of, l.id);

  // supplier shipping email for the container says it is partial
  const SD = require('../src/shipdocs');
  const sc = await db.insert('ship_confirmations', { supplier_id: h.id, pos: ['500024'], order_ids: [l.id], container_id: c.id, mode: 'FCL', status: 'pending', log: [] });
  const facts = await SD.factsOf(db, sc);
  const parts = SD.draftParts(sc, facts, { kind: 'request', list: SD.checklistOf(sc, [], null, '2026-11-01') });
  assert.match(parts.rows[0].product, /partial: 93 of 210 cartons, the rest ships later/);

  // loading part 2 into the same container joins the parts again
  r = JSON.parse((await req(base, 'POST', `${P}/assign`, { cookie, form: { order: p2.id, container: c.id } })).text);
  assert.deepEqual(r.removed, [p2.id]);
  assert.equal(rows().length, 1);
  assert.deepEqual([rows()[0].cartons, rows()[0].qty, rows()[0].cbm, rows()[0].split_no], [210, 8400, 8.4, null]);

  // split again, then "Merge back" from the pool part
  r = JSON.parse((await req(base, 'POST', `${P}/split`, { cookie, form: { order: l.id, keep: '200' } })).text);
  r = JSON.parse((await req(base, 'POST', `${P}/merge`, { cookie, form: { order: r.part.id } })).text);
  assert.ok(r.ok); assert.equal(rows().length, 1); assert.equal(rows()[0].container_id, c.id); assert.equal(rows()[0].cartons, 210);

  // without carton data: split by pieces, volume marked estimated; deleting the container rejoins pool parts
  const l2 = await db.insert('plan_orders', { supplier_id: h.id, po: '500030', product: 'Cup', qty: 1000, cbm: 2, port: 'CNYTN', container_id: c.id });
  r = JSON.parse((await req(base, 'POST', `${P}/split`, { cookie, form: { order: l2.id, keep: '250' } })).text);
  assert.deepEqual([r.kept.qty, r.kept.cbm, r.kept.est, r.part.qty, r.part.cbm], [250, 0.5, true, 750, 1.5]);
  r = JSON.parse((await req(base, 'POST', `${P}/containers/${c.id}/delete`, { cookie, form: {} })).text);
  assert.equal(r.merged, true);
  assert.equal(db.tables.plan_orders.filter((x) => x.po === '500030').length, 1);

  // pieces never exceed the line: 3,520 pcs in 50 cartons with "100 pcs/carton" on file splits by share
  const SPL = require('../src/split');
  const d = SPL.divide({ qty: 3520, cartons: 50, units_per_carton: 100, cbm: 1.01 }, 40);
  assert.deepEqual([d.a.qty, d.b.qty, d.a.cartons, d.b.cartons], [2816, 704, 40, 10]);
  assert.throws(() => SPL.divide({ qty: 5000, cartons: 50, cbm: 1 }, 50), /between 1 and 49/);
  assert.throws(() => SPL.divide({ qty: 5000, cartons: 50, cbm: 1 }, 75), /between 1 and 49/);
  // urgent flag
  await req(base, 'POST', `${P}/urgent`, { cookie, form: { order: l.id, urgent: '1' } });
  assert.equal(db.tables.plan_orders.find((x) => x.id === l.id).urgent, true);
});

test('forwarder update check on a container: reads subject-style booking emails, flags problems, updates only ticked fields, keeps a log', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch; let aiAnswer = null; let aiPrompt = '';
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('api.anthropic.com')) { aiPrompt = opts.body; return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_forwarder_update', input: aiAnswer }] }), { status: 200 }); }
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s1 = await db.insert('suppliers', { name: 'MGTT Corp' }); const s2 = await db.insert('suppliers', { name: 'Shenzhen Kean Silicone Product' }); const s3 = await db.insert('suppliers', { name: 'Guangzhou Yuanyi Commodity Co.,ltd' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: '20GP', status: 'booked', created_at: new Date().toISOString() });
  const C = () => db.tables.plan_containers.find((x) => x.id === c.id);
  await db.insert('plan_orders', { supplier_id: s1.id, po: '400001', cbm: 9.26, port: 'CNYTN', container_id: c.id, ready_date: '2026-10-27' });
  await db.insert('plan_orders', { supplier_id: s2.id, po: 'PO900018', cbm: 6.14, port: 'CNYTN', container_id: c.id, ready_date: '2026-10-30' });
  await db.insert('plan_orders', { supplier_id: s3.id, po: '500024', cbm: 14.26, port: 'CNYTN', container_id: c.id, ready_date: '2026-11-17' });
  aiAnswer = { doc_type: 'booking_confirmation', booking_no: 'YN0012', container_type: "20'GP", container_count: 1, carrier: 'MSC', pol: 'Yantian', pod: 'Los Angeles', si_cutoff: '2026-11-11', cy_cutoff: '2026-11-13', etd: '2026-11-18', eta: '2026-12-03', transit: '16-18 days', ocean_usd: 6500, rate_valid: '2026-11-14', volume_cbm: 28.51, shippers: ['MGTT Corp.', 'Shenzhen Kean Silicone Products', 'Yuanyi Trading'], consignee: 'Lulyboo Baby LLC', pos: ['400001', '500024', '900018'], summary: 'Booking YN0012 on MSC.' };
  const fd = new FormData(); fd.append('container', c.id);
  fd.append('text', "YN0012 - S/MGTT, S/YUANYI, S/KEAN | C/LULYBOO BABY | YTN - LAX | 1 x 20'GP | PO# 400001 + 500024 + 900018 | 11/04/26\nCarrier: MSC\nOcean Freight: $6500 per 20'GP valid until 11/14");
  const r = await (await fetch(`${base}/admin/orders/shipping/fwd/check`, { method: 'POST', body: fd, headers: { cookie } })).json();
  assert.ok(r.ok, r.error);
  assert.match(aiPrompt, /US format/); assert.match(aiPrompt, /YTN = Yantian/);
  const v = r.view; const txt = v.alerts.map((a) => `${a.level}: ${a.text}`).join('\n');
  assert.match(txt, /bad: Cargo ready after the CY cut-off: 500024 ready Nov 17 — CY cut-off is Nov 13/);
  assert.match(txt, /bad: Rate valid until Nov 14, but ETD is Nov 18/);
  assert.match(txt, /warn: Volume: they have 28\.51 m³, the portal has 29\.66 m³ loaded \(1\.15 m³ more\)/);
  assert.match(txt, /warn: 29\.66 m³ is above the 25 m³ practical load/);
  assert.match(txt, /ok: POs match: 400001, PO900018, 500024/);
  assert.match(txt, /ok: Shippers match/);
  assert.doesNotMatch(txt, /Container type/);
  assert.equal(v.alerts[0].level, 'bad');
  const row = (k) => v.rows.find((x) => x.key === k);
  assert.equal(row('booking_no').value, 'YN0012'); assert.equal(row('etd').value, 'Nov 18'); assert.equal(row('ocean_usd').value, '$6,500'); assert.equal(row('cy_cutoff').state, 'new');
  assert.deepEqual([row('loading_date').value, row('loading_date').state, row('loading_date').tick], ['Nov 12', 'suggest', true]);
  assert.ok(!v.rows.some((x) => x.key === 'volume_cbm'));

  // a 40' booking for a 20' plan is flagged with a switch action
  const FW = require('../src/forwarding');
  const ctx = await FW.context(db, C());
  const al = FW.checks(C(), FW.factsFrom({ ...aiAnswer, container_type: "1 x 40'HQ", pos: ['400001', 'PO900018'] }), ctx, { box: require('../src/routes/loadplan').BOX });
  assert.equal(al[0].action.box, '40HQ');
  assert.ok(al.some((a) => /500024 isn't in their booking/.test(a.text) && a.action.kind === 'copy'));

  // the load page shows the pending update and the button
  const lp = (await req(base, 'GET', '/admin/logistics/planning/load?port=CNYTN', { cookie })).text;
  assert.match(lp, new RegExp(`&quot;fwdReview&quot;:\\[&quot;${v.id}&quot;\\]`));

  // apply only some fields
  const ap = JSON.parse((await req(base, 'POST', `/admin/orders/shipping/fwd/${v.id}/apply`, { cookie, form: { only: 'booking_no,carrier,etd,eta,cy_cutoff,loading_date,ocean_usd' } })).text);
  assert.ok(ap.ok, ap.error);
  assert.equal(C().fwd.booking_no, 'YN0012'); assert.equal(C().fwd.carrier, 'MSC'); assert.equal(C().fwd.cy_cutoff, '2026-11-13'); assert.equal(C().loading_date, '2026-11-12');
  assert.equal(C().fwd.si_cutoff, undefined); assert.equal(C().fwd.transit, undefined);
  assert.equal(ap.container.fwd.booking, 'YN0012'); assert.equal(ap.log, 1);
  // booking rate goes to the rate history (no chosen quote in the portal)
  const fq = db.tables.freight_quotes.find((x) => x.container_id === c.id);
  assert.equal(fq.ocean_usd, 6500); assert.equal(fq.code, 'YN0012'); assert.equal(fq.box, '20GP');

  // the next email with the booking number in the subject matches by itself; log only
  aiAnswer = { doc_type: 'eta_update', booking_no: 'YN0012', summary: 'Vessel on schedule.' };
  const u2 = await FW.createUpdate(db, {}, { source: 'email', subject: 'YN0012 - update', text: 'on schedule', notify: false });
  assert.equal(u2.container_id, c.id); assert.match(u2.match_reason, /booking no\. YN0012/);
  await req(base, 'POST', `/admin/orders/shipping/fwd/${u2.id}/logonly`, { cookie, form: {} });
  const log = JSON.parse((await req(base, 'GET', `/admin/orders/shipping/fwd/container/${c.id}/log`, { cookie })).text).log;
  assert.equal(log.length, 2);
  assert.match(log.find((x) => x.status === 'accepted').changes.join(', '), /ETD Nov 18.*Loading date Nov 12/);
  assert.equal(log.find((x) => x.status === 'logged').changes.length, 0);
});

test('customs entries: AI reads a 7501, links container / POs / products, checks math and past entries, HTS suggestion, save, product + PO pages', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch; let hts = null;
  const entry = {
    is_entry_summary: true, entry_no: '9T2-0090981-5', entry_type: '01 ABI/P', summary_date: '2026-11-25', entry_date: '2026-11-21', import_date: '2026-11-21', export_date: '2026-11-04', port_code: '2704', carrier: 'ONE FORWARD', voyage: '011E',
    mbl: 'ONEY SZPGX1565502', hbls: ['RSLC SNAL2610035A', 'RSLC SNAL2610035B'], importer_no_last4: '3600', broker: 'PING JU YANG DBA EAL CHB', broker_file: '90981',
    entered_value: 18729, duty: 3234.43, other: 88.29, total: 3322.72, mpf: 64.88, hmf: 23.41, pos: ['PO#310002', 'PO#610000'],
    lines: [
      { line_no: '001', description: 'BIDETS,LAV PANS,SANITARY WARES', hts: '3922.90.0000', rate: '6.3%', duty: 179.80, extras: [{ code: '9903.88.03', label: 'ARTICLE OF CHINA,US NTE 20(F)', rate: '25%', amount: 713.50 }, { code: '9903.05.31', label: 'PRDTS OF CHINA, NOTE 52', rate: '12.5%', amount: 356.75 }], gross_kg: 1859, qty: 1968, qty_unit: 'NO', value: 2854, mpf: 9.89, hmf: 3.57, product_codes: ['DPS 001'] },
      { line_no: '002', description: 'OTHER, OTHER, OTHER TOYS, NSPF', hts: '9503.00.0073', rate: 'FREE', duty: 0, extras: [{ code: '9903.05.31', label: 'PRDTS OF CHINA, NOTE 52', rate: '12.5%', amount: 1984.38 }], gross_kg: 2583, qty: 7632, qty_unit: 'NO', value: 15875, mpf: 54.99, hmf: 19.84, product_codes: ['SWS 001', 'SST 001'], pos: ['310002', '610000'] },
    ],
    summary: 'Two lines, duty $3,234.43.',
  };
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('api.anthropic.com')) {
      const b = JSON.parse(opts.body);
      const name = b.tool_choice?.name || b.tools?.[0]?.name;
      if (name === 'review_hts') { hts = b; return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name, input: { lines: [{ line_no: '001', verdict: 'ok', reason: 'Plastic potty seat is sanitary ware of plastics.', confidence: 'high' }, { line_no: '002', verdict: 'suggest', suggested_hts: '9503.00.0071', reason: 'Both toys are for 6 months+, under 3 years of age.', confidence: 'high', same_duty: true }] } }] }), { status: 200 }); }
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name, input: entry }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Shenzhen Kean' });
  const dps = await db.insert('products', { supplier_id: s.id, product_name: 'Potty seat', supplier_sku: 'DPS 001', materials: 'PP plastic', category: 'Infant/Toddler', status: 'Selected', hts_verified_code: '3922900000' });
  const sws = await db.insert('products', { supplier_id: s.id, product_name: 'Silicone water squirt', supplier_sku: 'SWS 001', materials: 'silicone', category: 'Infant/Toddler', description: 'Bath toy, 6 months+', status: 'Selected' });
  const sst = await db.insert('products', { supplier_id: s.id, product_name: 'Silicone stacking toy', supplier_sku: 'SST 001', materials: 'silicone', category: 'Infant/Toddler', status: 'Selected' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'shipped', fwd: { hbl_no: 'SNAL2610035A' }, created_at: new Date().toISOString() });
  await db.insert('plan_orders', { supplier_id: s.id, po: '800022', sku: 'DPS 001', product: 'Potty seat', qty: 1968, unit_price: 1.45, port: 'CNYTN', container_id: c.id });
  await db.insert('plan_orders', { supplier_id: s.id, po: 'PO310002', sku: 'SWS 001', product: 'Silicone water squirt', qty: 3816, unit_price: 2.5, port: 'CNYTN', container_id: c.id });
  await db.insert('plan_orders', { supplier_id: s.id, po: 'PO610000', sku: 'SST 001', product: 'Silicone stacking toy', qty: 3816, unit_price: 1.66, port: 'CNYTN', container_id: c.id });
  // an earlier entry for the potty seat, before Note 52
  await db.insert('customs_entries', { entry_no: '9T2-0087455-1', entry_date: '2026-09-02', status: 'saved', entered_value: 3552, duty: 1111.78, lines: [{ no: '001', hts: '3922.90.0000', rate: 6.3, extras: [{ code: '9903.88.03', rate: 25 }], duty: 1111.78, value: 3552, products: [{ product_id: dps.id, code: 'DPS 001', qty: 2400, per_pc: 0.46 }] }] });

  // Customs page: the button, empty state
  let pg = (await req(base, 'GET', '/admin/logistics/customs', { cookie })).text;
  assert.match(pg, /data-cu-add/); assert.match(pg, /customs@in\.lulyboo\.space/);

  const fd = new FormData(); fd.append('file', new Blob([Buffer.from('%PDF-1.4 7501')], { type: 'application/pdf' }), '7501.pdf');
  const r = await (await fetch(`${base}/admin/logistics/customs/read`, { method: 'POST', body: fd, headers: { cookie } })).json();
  assert.ok(r.ok, r.error);
  const v = r.view;
  assert.equal(v.status, 'pending'); assert.equal(v.entry_no, '9T2-0090981-5');
  assert.equal(v.container.id, c.id); assert.match(v.container.reason, /house B\/L SNAL2610035A/);
  assert.ok(v.meta.includes('Importer ••••3600'));
  assert.deepEqual(v.lines[0].products.map((p) => p.product_id), [dps.id]);
  assert.deepEqual(v.lines[1].products.map((p) => p.product_id), [sws.id, sst.id]);
  assert.equal(v.lines[1].basis, 'PO value');
  const [a, b] = v.lines[1].products;
  assert.equal(a.duty + b.duty, 1984.38); assert.ok(a.duty > b.duty);
  assert.equal(v.lines[0].rate_total, 43.8);
  assert.equal(v.lines[0].products[0].per_pc, 0.642);
  const txt = v.checks.map((x) => `${x.level}: ${x.text}`).join('\n');
  assert.match(txt, /ok: Duty math checks out/);
  assert.match(txt, /warn: DPS 001 \(Potty seat\): same HTS, duty up from 31\.3% \(Sep 2\) to 43\.8% — new 9903\.05\.31 \(prdts of china, note 52\) \+12\.5%/);
  assert.equal(v.suggestions, 1);
  assert.equal(v.lines[1].suggestion.hts, '9503.00.0071');
  assert.match(JSON.stringify(hts), /6 months\+/);   // catalog facts went to the HTS review

  // use the suggested code → saved on both products
  const h = JSON.parse((await req(base, 'POST', `/admin/logistics/customs/${v.id}/hts`, { cookie, form: { line: '002', use: 'suggested' } })).text);
  assert.ok(h.ok, h.error); assert.equal(h.products, 2);
  assert.equal(db.tables.products.find((x) => x.id === sws.id).hts_verified_code, '9503000071');

  // save: in the statistics, the 7501 on each PO's documents
  const sv = JSON.parse((await req(base, 'POST', `/admin/logistics/customs/${v.id}/save`, { cookie, form: {} })).text);
  assert.ok(sv.ok, sv.error); assert.equal(sv.view.status, 'saved');
  assert.ok(db.tables.plan_files.some((f) => f.kind === 'Customs entry' && f.pos.includes('800022')));
  pg = (await req(base, 'GET', '/admin/logistics/customs', { cookie })).text;
  assert.match(pg, /9T2-0090981-5/); assert.match(pg, /3922\.90\.0000/); assert.match(pg, /Effective duty rate by month/);

  // product page and PO page
  const prod = (await req(base, 'GET', `/admin/products/${dps.id}`, { cookie })).text;
  assert.match(prod, /Customs records/); assert.match(prod, /43\.8%/); assert.match(prod, /was \$0\.46/);
  // the rate paid on the latest import becomes the product's duty for pricing
  assert.equal(db.tables.products.find((x) => x.id === dps.id).duty_paid_pct, 43.8); assert.match(prod, /Pricing uses <b>43\.8%<\/b>/);
  const po = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=800022`, { cookie })).text;
  assert.match(po, /id="customs"/); assert.match(po, /duty <b>\$1,250\.05<\/b>/);

  // CSV
  const csv = (await req(base, 'GET', '/admin/logistics/customs/export.csv', { cookie })).text;
  assert.match(csv, /9T2-0090981-5,2026-11-21,002,"OTHER, OTHER, OTHER TOYS, NSPF",9503\.00\.0073/);
});

test('shipments: shipped containers and courier parcels, stages and flags, detail page, mark delivered with a shortage', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const PL = require('../src/planning');
  const today = PL.today(); const d = (n) => PL.addDays(today, n);
  const s = await db.insert('suppliers', { name: 'Shenzhen Kean' });
  // on the water, ETA slipped, docs missing
  const c1 = await db.insert('plan_containers', { port: 'CNYTN', box: '20GP', status: 'shipped', created_at: '2026-01-01T00:00:00Z', fwd: { forwarder: 'Sino Freight', booking_no: 'YN0012', carrier: 'MSC', atd: d(-5), etd: d(-5), eta: d(5), eta_prev: d(2), ocean_usd: 6500 } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '500024', sku: 'SB 001', product: 'Silicone bib', qty: 8400, cartons: 210, cbm: 8.4, unit_price: 1.2, container_id: c1.id, shipped: true });
  await db.insert('ship_confirmations', { supplier_id: s.id, pos: ['500024'], container_id: c1.id, mode: 'FCL', status: 'received', missing: ['Bill of lading'], log: [] });
  // arrived, free time over, customs entry saved
  const c2 = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'shipped', created_at: '2026-01-02T00:00:00Z', fwd: { forwarder: 'Affinity', hbl_no: 'SNAL2610035A', atd: d(-20), eta: d(-3), ata: d(-3), free_until: d(-1) } });
  const l2 = await db.insert('plan_orders', { supplier_id: s.id, po: '800022', sku: 'DPS 001', product: 'Potty seat', qty: 1968, cartons: 492, cbm: 6, unit_price: 1.45, container_id: c2.id, shipped: true });
  const l3 = await db.insert('plan_orders', { supplier_id: s.id, po: 'PO310002', sku: 'SWS 001', product: 'Water squirt', qty: 3816, cartons: 159, cbm: 6, unit_price: 2.5, container_id: c2.id, shipped: true });
  await db.insert('customs_entries', { entry_no: '9T2-0090981-5', entry_date: d(-2), status: 'saved', container_id: c2.id, duty: 3234.43, fees: 88.29, lines: [{ no: '001', products: [{ code: 'DPS 001', line_id: l2.id, per_pc: 0.642 }] }] });
  // courier parcel
  await db.insert('ship_confirmations', { supplier_id: s.id, pos: ['DP-0144'], mode: 'COURIER', status: 'complete', confirmed_at: d(-2), facts: { carrier: 'DHL', tracking_no: '4482119022' }, missing: [], log: [] });
  // planned container: not a shipment
  await db.insert('plan_containers', { port: 'CNYTN', box: '40HQ', status: 'planned', created_at: '2026-01-03T00:00:00Z' });

  let pg = (await req(base, 'GET', '/admin/orders/shipments', { cookie })).text;
  assert.match(pg, /At port \/ customs/); assert.match(pg, /On the water/); assert.match(pg, /Courier/);
  assert.match(pg, /· 20′ GP · Yantian → LA/); assert.match(pg, /YN0012/);
  assert.match(pg, /ETA \+3 days/); assert.match(pg, />Missing: CI · PL · BL</); assert.match(pg, /BL: PO 500024/); assert.match(pg, /Arrives in 5 days/);
  assert.match(pg, /Free time over/); assert.match(pg, /7501 ✓ duty \$3,234/);
  assert.match(pg, /Courier · Shenzhen Kean/); assert.match(pg, /DHL · 4482119022/);
  assert.doesNotMatch(pg, /Container 3/);
  // search and tiles
  assert.doesNotMatch((await req(base, 'GET', '/admin/orders/shipments?q=DPS001', { cookie })).text, /YN0012/);
  assert.match((await req(base, 'GET', '/admin/orders/shipments?tile=soon', { cookie })).text, /YN0012/);

  // detail: landed cost per piece, timeline, cost
  const det = (await req(base, 'GET', `/admin/orders/shipments/${c2.id}`, { cookie })).text;
  assert.match(det, /Arrived · customs/); assert.match(det, /Customs entry 9T2-0090981-5/);
  assert.match(det, /Voyage/); assert.match(det, /Container &amp; booking/); assert.match(det, /Record →/); assert.match(det, /SNAL2610035A/);
  assert.doesNotMatch(det, /Landed \/ pc/);
  assert.match(det, /Mark delivered…/);

  // mark delivered with a 2-carton shortage
  const fd = new FormData(); fd.append('date', today); fd.append('to', 'Lake Forest warehouse'); fd.append(`r_${l2.id}`, '492'); fd.append(`r_${l3.id}`, '157'); fd.append('note', '2 cartons missing');
  fd.append('file', new Blob([Buffer.from('%PDF pod')], { type: 'application/pdf' }), 'POD.pdf');
  const r = await fetch(`${base}/admin/orders/shipments/${c2.id}/delivered`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  assert.equal(r.status, 303);
  const C2 = db.tables.plan_containers.find((x) => x.id === c2.id);
  assert.equal(C2.delivered_at, today); assert.equal(C2.delivery_files.length, 1);
  assert.equal(C2.received.find((x) => x.line_id === l3.id).received, 157);
  assert.equal(db.tables.plan_orders.find((x) => x.id === l3.id).received_qty, 157);
  assert.match(db.tables.supplier_activities.at(-1).summary, /Shortage on delivery .*PO PO310002 SWS 001 −2 ctns — 2 cartons missing/);
  pg = (await req(base, 'GET', '/admin/orders/shipments?view=delivered', { cookie })).text;
  assert.match(pg, /Short 2 ctns/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/orders/shipments', { cookie })).text, /SNAL2610035A/);
  // reopen
  await req(base, 'POST', `/admin/orders/shipments/${c2.id}/reopen`, { cookie, form: {} });
  assert.equal(db.tables.plan_containers.find((x) => x.id === c2.id).delivered_at, null);
});

test('one shipping-document request per PO: adopted by the container, duplicates merged, signature logos skipped, finished shipment collapsed', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const PL = require('../src/planning'); const SD = require('../src/shipdocs');
  const s = await db.insert('suppliers', { name: 'Huanger' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'planned', loading_date: PL.today(), created_at: '2026-01-01T00:00:00Z' });
  const l = await db.insert('plan_orders', { supplier_id: s.id, po: '800018', product: 'Bath toy', qty: 1000, cartons: 20, cbm: 0.85 });
  // asked before the PO was planned
  const first = await db.insert('ship_confirmations', { code: 'LBS-AAAAA', token: 't1', supplier_id: s.id, pos: ['800018'], order_ids: [l.id], mode: 'LCL', status: 'complete', missing: [], log: [], actual: { cbm: 0.9, planned_cbm: 0.85 }, accepted_at: '2026-11-10T00:00:00Z', created_at: '2026-11-01T00:00:00Z' });
  await db.update('plan_orders', { id: l.id }, { container_id: c.id });
  await SD.syncScheduled(db, PL.today());
  let rows = db.tables.ship_confirmations;
  assert.equal(rows.length, 1, 'no second request');
  assert.equal(rows[0].container_id, c.id); assert.match(rows[0].log.at(-1).text, /Linked to the LCL shipment/);
  assert.equal((await SD.createFor(db, { supplierId: s.id, po: '800018' })).id, first.id);

  // an older duplicate is offered for merging; merge moves its files and stops it
  const dup = await db.insert('ship_confirmations', { code: 'LBS-BBBBB', token: 't2', supplier_id: s.id, pos: ['800018'], order_ids: [l.id], container_id: c.id, mode: 'LCL', status: 'sent', sent_at: '2026-11-17T00:00:00Z', missing: ['Bill of lading'], log: [{ at: '2026-11-17T00:00:00Z', text: 'Sent' }], created_at: '2026-11-17T00:00:00Z' });
  await db.update('ship_confirmations', { id: first.id }, { container_id: null });
  const f = await db.insert('plan_files', { supplier_id: s.id, name: 'BL.pdf', size: 10, pos: ['800018'], kind: 'Bill of lading', shipment_id: dup.id });
  let pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=800018`, { cookie })).text;
  assert.match(pg, /Duplicate request/); assert.match(pg, /Merge into LBS-AAAAA/);
  assert.match(pg, /Show details/); assert.match(pg, /Volume · loaded/); assert.match(pg, /plan 0\.85 m³ · \+6%/);
  assert.doesNotMatch(pg, /<span>Waiting on Lulyboo<\/span>/);
  const r = await req(base, 'POST', `/admin/orders/shipping/${dup.id}/merge`, { cookie, form: { into: first.id } });
  assert.equal(r.status, 303);
  rows = db.tables.ship_confirmations;
  assert.equal(rows.find((x) => x.id === dup.id).status, 'cancelled');
  const kept = rows.find((x) => x.id === first.id);
  assert.equal(kept.container_id, c.id); assert.ok(kept.log.some((x) => /LBS-BBBBB: Sent/.test(x.text)));
  assert.equal(db.tables.plan_files.find((x) => x.id === f.id).shipment_id, first.id);
  pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=800018`, { cookie })).text;
  assert.doesNotMatch(pg, /Duplicate request/);

  // signature logos in emails are not saved as loading photos
  assert.equal(SD.isSignatureImage({ name: 'huanger logo.jpg', type: 'image/jpeg', buffer: Buffer.alloc(90000) }), true);
  assert.equal(SD.isSignatureImage({ name: 'image001.png', type: 'image/png', buffer: Buffer.alloc(90000) }), true);
  assert.equal(SD.isSignatureImage({ name: 'IMG_2231.jpg', type: 'image/jpeg', buffer: Buffer.alloc(900000) }), false);
  assert.equal(SD.isSignatureImage({ name: 'tiny.png', type: 'image/png', buffer: Buffer.alloc(4000) }), true);
  assert.equal(SD.isSignatureImage({ name: 'PL.pdf', type: 'application/pdf', buffer: Buffer.alloc(100) }), false);
});

test('shipping documents card: "Docs complete" label, placeholder numbers hidden, a wrong file can be removed', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const SD = require('../src/shipdocs');
  assert.equal(SD.cleanNo('<UNKNOWN>'), null); assert.equal(SD.cleanNo('N/A'), null); assert.equal(SD.cleanNo('TBA'), null); assert.equal(SD.cleanNo('szpl ax6901410v'), 'SZPLAX6901410V');
  const s = await db.insert('suppliers', { name: 'Huanger' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '800018', product: 'Teether ball', qty: 8028, cartons: 223, cbm: 10.15 });
  const sc = await db.insert('ship_confirmations', { code: 'LBS-LTRH3', token: 't', supplier_id: s.id, pos: ['800018'], mode: 'LCL', status: 'complete', accepted_at: '2026-11-15T00:00:00Z', bl_no: 'HKAL2611031A', container_no: '<UNKNOWN>', facts: { container_no: '<UNKNOWN>', bl_no: 'HKAL2611031A' }, missing: [], log: [] });
  const logo = await db.insert('plan_files', { supplier_id: s.id, name: 'huanger logo.jpg', size: 9000, content_type: 'image/jpeg', kind: 'Loading photos', pos: ['800018'], shipment_id: sc.id, path: 'x/logo.jpg' });
  let pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=800018`, { cookie })).text;
  assert.match(pg, /Docs complete/); assert.match(pg, /<h2>Shipping documents/);
  assert.doesNotMatch(pg, /UNKNOWN/); assert.match(pg, /B\/L <b>HKAL2611031A/);
  assert.match(pg, new RegExp(`/files/${logo.id}/remove`));
  const r = await req(base, 'POST', `/admin/orders/shipping/${sc.id}/files/${logo.id}/remove`, { cookie, form: {} });
  assert.equal(r.status, 303);
  assert.ok(!db.tables.plan_files.some((x) => x.id === logo.id));
  assert.match(db.tables.ship_confirmations[0].log.at(-1).text, /Removed huanger logo\.jpg/);
});

test('forwarder update button on Shipments (list + detail) and the PO page', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Huanger' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'shipped', created_at: '2026-01-01T00:00:00Z', fwd: {} });
  await db.insert('plan_orders', { supplier_id: s.id, po: '800018', product: 'Teether ball', qty: 8028, container_id: c.id, shipped: true });
  const u = await db.insert('fwd_updates', { container_id: c.id, status: 'pending', facts: {}, created_at: '2026-11-17T00:00:00Z' });
  await db.insert('fwd_updates', { container_id: c.id, status: 'logged', facts: {}, created_at: '2026-11-16T00:00:00Z' });
  const list = (await req(base, 'GET', '/admin/orders/shipments', { cookie })).text;
  assert.match(list, new RegExp(`data-fwc="${c.id}" data-fwc-rev="${u.id}"`)); assert.match(list, /1 to review/);
  const det = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(det, /＋ Forwarder update/); assert.match(det, /1 update to review/); assert.match(det, /Forwarder log \(1\)/);
  const po = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=800018`, { cookie })).text;
  assert.ok(/＋ Forwarder update/.test(po) || !/id="forwarder"/.test(po));
});

test('shipment detail: pick the forwarder from the list, delete a wrong file', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Huanger' });
  await db.insert('forwarders', { company: 'Affinity', active: true });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'shipped', created_at: '2026-01-01T00:00:00Z', fwd: { booking_no: 'YN0013' } });
  const l = await db.insert('plan_orders', { supplier_id: s.id, po: '800018', product: 'Teether ball', qty: 8028, container_id: c.id, shipped: true });
  const sc = await db.insert('ship_confirmations', { code: 'LBS-X', supplier_id: s.id, pos: ['800018'], order_ids: [l.id], container_id: c.id, mode: 'LCL', status: 'complete', missing: [], log: [] });
  const logo = await db.insert('plan_files', { supplier_id: s.id, name: 'huanger logo.jpg', content_type: 'image/jpeg', kind: 'Loading photos', pos: ['800018'], shipment_id: sc.id, path: 'x' });
  let pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(pg, /Choose forwarder/); assert.match(pg, /name="forwarder" value="Affinity"/);
  assert.match(pg, /dx-chip ok/); assert.match(pg, /doc\/remove/);
  let r = await req(base, 'POST', `/admin/orders/shipments/${c.id}/forwarder`, { cookie, form: { forwarder: 'Affinity' } });
  assert.equal(r.status, 303); assert.equal(db.tables.plan_containers.find((x) => x.id === c.id).fwd.forwarder, 'Affinity');
  assert.equal(db.tables.plan_containers.find((x) => x.id === c.id).fwd.booking_no, 'YN0013');
  assert.equal((await req(base, 'POST', `/admin/orders/shipments/${c.id}/forwarder`, { cookie, form: { forwarder: 'Nobody' } })).status, 400);
  r = await req(base, 'POST', `/admin/orders/shipments/${c.id}/doc/remove`, { cookie, form: { src: 'plan', ref: logo.id } });
  assert.equal(r.status, 303); assert.ok(!db.tables.plan_files.some((x) => x.id === logo.id));
  pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.doesNotMatch(pg, /huanger logo/); assert.match(pg, /<b title="Affinity">Affinity<\/b>/);
});

test('customs: misread entered value is spotted; email draft to the broker lists what does not match', async () => {
  const db = seedDb();
  const CU = require('../src/customs');
  const e = { entry_no: '9T2-0090973-2', entry_date: '2026-11-12', facts: { broker: 'Expeditors', broker_file: '3301' }, hbls: ['HKAL2611031A'], duty: 2354.75, total: null, lines: [
    { no: '003', hts: '9603.21.0000', description: 'TOOTH BRUSHES', value: 1000, rate: 0, base_duty: 0, extras: [{ code: '9903.88.15', rate: 7.5, amount: 345 }, { code: '9903.05.31', rate: 12.5, amount: 575 }], duty: 920, products: [] },
    { no: '005', hts: '9603.21.0000', description: 'TOOTH BRUSHES', value: 7130, rate: 0, base_duty: 0, extras: [{ code: '9903.88.15', rate: 7.5, amount: 534.75 }, { code: '9903.05.31', rate: 12.5, amount: 900 }], duty: 1434.75, products: [] },
  ] };
  e.checks = await CU.checks(db, e);
  const m = e.checks.find((c) => c.kind === 'math');
  assert.match(m.text, /line 003: the duty amounts fit an entered value of \$4,600\.00, not \$1,000\.00/);
  assert.match(m.text, /line 005: 9903\.05\.31 12\.5% of \$7,130\.00 is \$891\.25, entry says \$900\.00/);
  const d = CU.brokerDraft(e, { to: 'ops@broker.com' });
  assert.equal(d.to, 'ops@broker.com'); assert.match(d.subject, /9T2-0090973-2 — please check 2 items/);
  assert.match(d.body, /Hello Expeditors team/); assert.match(d.body, /your file 3301/); assert.match(d.body, /- Line 003 \(HTS 9603\.21\.0000, tooth brushes\): the duty amounts/);
  assert.match(d.body, /corrected 7501/);
  assert.equal(CU.brokerDraft({ ...e, checks: [{ level: 'ok', text: 'fine' }], lines: [] }), null);
});

test('HTS hover card: official USITC text + AI one-liner, cached', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  const realFetch = global.fetch; let usitc = 0; let ai = 0;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://hts.usitc.gov')) { usitc++; return new Response(JSON.stringify([{ htsno: '9603', description: 'Brooms, brushes...' }, { htsno: '9603.21.00', description: 'Tooth brushes, including dental-plate brushes', general: 'Free' }, { htsno: '9603.21.00.00', description: '' }]), { status: 200 }); }
    if (u.startsWith('https://api.anthropic.com')) { ai++; const b = JSON.parse(opts.body); return new Response(JSON.stringify({ model: 'x', usage: {}, content: [{ type: 'tool_use', name: b.tool_choice.name, input: { title: 'Toothbrushes', summary: 'Manual toothbrushes and dental-plate brushes.' } }] }), { status: 200 }); }
    return realFetch(url, opts);
  };
  process.env.ANTHROPIC_API_KEY = 'test';
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  let j = JSON.parse((await req(base, 'GET', '/admin/logistics/customs/hts?code=9603.21.0000', { cookie })).text);
  assert.ok(j.ok); assert.equal(j.hts.title, 'Toothbrushes'); assert.equal(j.hts.general, 'Free'); assert.equal(j.hts.chain[0].code, '9603');
  j = JSON.parse((await req(base, 'GET', '/admin/logistics/customs/hts?code=9603210000', { cookie })).text);
  assert.equal(ai, 1, 'second hover is cached');
  assert.equal((await req(base, 'GET', '/admin/logistics/customs/hts?code=12', { cookie })).status, 400);
});

test('orders@: a PO by email waits under Import orders; check & save stores lines and the file; discard', async (t) => {
  process.env.MAILGUN_SIGNING_KEY = 'mg-key'; process.env.ANTHROPIC_API_KEY = 'test';
  const db = seedDb();
  const { server, base } = await startServer(db);
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.anthropic.com')) {
      const b = JSON.parse(opts.body);
      return new Response(JSON.stringify({ model: 'x', usage: {}, content: [{ type: 'tool_use', name: b.tool_choice.name, input: { supplier_name: 'Huanger Baby Products Co., Ltd', orders: [{ po: '800031', sku: 'TBT 001', product: 'Teether Ball Toy', qty: 6000, unit_price: 1.05, ready_date: '2026-12-20' }] } }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.MAILGUN_SIGNING_KEY; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const crypto = require('node:crypto');
  const s = await db.insert('suppliers', { name: 'Huanger Baby Products', email: 'sales5@huanger.com.cn' });
  const send = (over, file = true) => { const ts = String(Math.floor(Date.now() / 1000)); const token = 'tok' + Math.random(); const fd = new FormData();
    for (const [k, v] of Object.entries({ timestamp: ts, token, signature: crypto.createHmac('sha256', 'mg-key').update(ts + token).digest('hex'), from: 'Marsel <marsel@lulyboo.com>', recipient: 'orders@in.lulyboo.space', subject: 'Fwd: PO 800031', 'body-plain': 'Please confirm the attached PO.', ...over })) fd.append(k, v);
    if (file) { fd.append('attachment-1', new Blob([Buffer.from('%PDF-1.4 po')], { type: 'application/pdf' }), 'PO 800031.pdf'); fd.append('attachment-2', new Blob([Buffer.from('x')], { type: 'image/png' }), 'image001.png'); }
    return fetch(`${base}/hooks/mailgun-inbound`, { method: 'POST', body: fd }).then((r) => r.json()); };
  const r = await send({});
  assert.ok(r.orders); assert.equal(r.lines, 1); assert.equal(r.supplier, s.id);
  const imp = db.tables.order_imports[0];
  assert.equal(imp.status, 'pending'); assert.equal(imp.files.length, 1, 'signature image skipped'); assert.equal(imp.matched_by, 'name on the PO');
  assert.equal((db.tables.plan_orders || []).length, 0, 'nothing saved before checking');
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const pg = (await req(base, 'GET', '/admin/logistics/planning/import', { cookie })).text;
  assert.match(pg, /orders@in\.lulyboo\.space/); assert.match(pg, /PO 800031/); assert.match(pg, /1 to check/);
  const chk = (await req(base, 'GET', `/admin/logistics/planning/import/inbox/${imp.id}`, { cookie })).text;
  assert.match(chk, /Check what AI read/); assert.match(chk, new RegExp(`name="inbox_id" value="${imp.id}"`));
  const js = chk.match(/name="r0_json" value="([^"]+)"/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const sv = await req(base, 'POST', '/admin/logistics/planning/save', { cookie, form: { supplier_id: s.id, n: '1', inbox_id: imp.id, source: 'PO 800031.pdf', r0_on: '1', r0_json: js, r0_po: '800031', r0_sku: 'TBT 001', r0_product: 'Teether Ball Toy', r0_qty: '6000', r0_price: '1.05', r0_ready: '2026-12-20' } });
  assert.equal(sv.status, 303);
  assert.equal(db.tables.plan_orders.length, 1); assert.equal(db.tables.plan_orders[0].po, '800031');
  assert.equal(db.tables.order_imports[0].status, 'saved');
  assert.ok(db.tables.plan_files.some((f) => f.name === 'PO 800031.pdf' && (f.pos || []).includes('800031')));
  // unknown supplier → choose first; discard
  global.fetch = async (url, opts) => { if (String(url).startsWith('https://api.anthropic.com')) { const b = JSON.parse(opts.body); return new Response(JSON.stringify({ model: 'x', usage: {}, content: [{ type: 'tool_use', name: b.tool_choice.name, input: { supplier_name: 'Brand New Factory', orders: [{ po: '900001', product: 'Bib', qty: 100 }] } }] }), { status: 200 }); } return realFetch(url, opts); };
  const r2 = await send({ subject: 'PO 900001' });
  assert.equal(r2.supplier, null);
  const imp2 = db.tables.order_imports.find((x) => x.id === r2.id);
  assert.match((await req(base, 'GET', `/admin/logistics/planning/import/inbox/${imp2.id}`, { cookie })).text, /Which supplier is this PO for\?/);
  assert.equal((await req(base, 'POST', `/admin/logistics/planning/import/inbox/${imp2.id}/discard`, { cookie, form: {} })).status, 303);
  assert.equal(db.tables.order_imports.find((x) => x.id === imp2.id).status, 'discarded');
});

test('PO page: To do & notes block (waiting on us, inspection deadline, notes) and actions', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const PL = require('../src/planning');
  const s = await db.insert('suppliers', { name: 'Yuanyi' });
  const ready = PL.addDays(PL.today(), 30);
  const W = 'Pre-production sample approval (factory to send photos/video within 7-10 days of PO date)';
  for (const [prod, note] of [['Breast Pump', 'Testing: Lulyboo pays up to 2,000 units.'], ['Milk Collector', 'Testing: Lulyboo pays up to 2,000 units.']]) await db.insert('plan_orders', { supplier_id: s.id, po: '500026', product: prod, qty: 3000, ready_date: ready, port: 'CNYTN', pending_from_us: W, inspection_note: 'to be booked (at least 7 days before FOB ready date)', notes: note });
  let pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=500026`, { cookie })).text;
  assert.match(pg, /Waiting on you: Pre-production sample approval/); assert.match(pg, /all 2 lines/);
  assert.match(pg, new RegExp(`Book inspection by ${PL.short(PL.addDays(ready, -7))}`));
  assert.match(pg, /Notes <span class="sub">1<\/span>/);
  assert.doesNotMatch(pg, /<th>Inspection<\/th>/); assert.doesNotMatch(pg, /<th>Waiting on us<\/th>/);
  const ids = db.tables.plan_orders.map((o) => o.id).join(',');
  assert.equal((await req(base, 'POST', '/admin/orders/todo', { cookie, form: { supplier: s.id, ids, what: 'done', back: '/admin/orders' } })).status, 303);
  assert.ok(db.tables.plan_orders.every((o) => !o.pending_from_us));
  await req(base, 'POST', '/admin/orders/todo', { cookie, form: { supplier: s.id, ids, what: 'inspection', date: PL.addDays(ready, -10) } });
  assert.ok(db.tables.plan_orders.every((o) => o.inspection_date === PL.addDays(ready, -10) && !o.inspection_note));
  pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=500026`, { cookie })).text;
  assert.match(pg, /Inspection booked for/); assert.doesNotMatch(pg, /Waiting on you/);
});

test('payments: terms → installments, dates follow the shipment, mark paid, reminders, weekly PDF, broker email', async (t) => {
  const PM = require('../src/payments'); const PL = require('../src/planning');
  assert.deepEqual(PM.parseTerms('20% against BOL + 80% 50 days after arrival').map((x) => [x.pct, x.trigger, x.offset_days]), [[20, 'bl', 0], [80, 'arrival', 50]]);
  assert.deepEqual(PM.parseTerms('30% deposit, 70% before shipment').map((x) => [x.pct, x.trigger]), [[30, 'po'], [70, 'before_shipment']]);
  assert.equal(PM.parseTerms('net 30'), null);
  const db = seedDb();
  const realFetch = global.fetch; const tgSent = []; const mails = [];
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://api.telegram.org')) { tgSent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }); }
    if (u.startsWith('https://api.resend.com')) { mails.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'm1' }), { status: 200 }); }
    return realFetch(url, opts);
  };
  process.env.TELEGRAM_BOT_TOKEN = 'tg'; process.env.RESEND_API_KEY = 're';
  const { server, base } = await startServer(db);
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.RESEND_API_KEY; });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const today = PL.today();
  db.tables.settings = [{ id: 1, telegram_chat_id: '42', accountant_email: 'acc@books.com', payment_remind_days: 3 }];
  const s = await db.insert('suppliers', { name: 'Huanger' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'shipped', fwd: { atd: PL.addDays(today, -60), ata: PL.addDays(today, -47), eta: PL.addDays(today, -47), hbl_no: 'HKAL1' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '800018', product: 'Teether', qty: 8000, unit_price: 0.5, container_id: c.id, po_terms: 'Payment: 20% against BOL + 80% 50 days after arrival.', created_at: PL.addDays(today, -90) + 'T00:00:00Z' });
  // page builds the schedule from the PO's terms
  let pg = (await req(base, 'GET', '/admin/orders/payments', { cookie })).text;
  assert.equal(db.tables.po_payments.length, 2);
  const { rows } = await PM.list(db);
  const bl = rows.find((r) => r.trigger === 'bl'); const bal = rows.find((r) => r.trigger === 'arrival');
  assert.equal(bl.amount, 800); assert.equal(bl.due, PL.addDays(today, -60)); assert.ok(bl.fixed);
  assert.equal(bal.amount, 3200); assert.equal(bal.due, PL.addDays(today, 3)); assert.ok(bal.fixed);
  assert.match(pg, /Overdue/); assert.match(pg, /\$3,200\.00/);
  // partial then full payment
  let r = await req(base, 'POST', `/admin/orders/payments/${bl.id}/paid`, { cookie, form: { date: today, amount: '500', ref: 'TT1' } });
  assert.equal(r.status, 303); assert.equal(db.tables.po_payments.find((x) => x.id === bl.id).status, 'open');
  await req(base, 'POST', `/admin/orders/payments/${bl.id}/paid`, { cookie, form: { date: today, amount: '300' } });
  assert.equal(db.tables.po_payments.find((x) => x.id === bl.id).status, 'paid');
  // PO page card
  pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=800018`, { cookie })).text;
  assert.match(pg, /id="payments"/); assert.match(pg, /80% 50 days after port arrival — \$3,200\.00/); assert.match(pg, /id="pm-paid"/);
  // reminders: due in 3 days → Telegram with buttons + email digest (local time must be past 9:00 for this to run)
  const C = require('../src/crm');
  if (C.localNow().hour >= 9) {
    await PM.runReminders({ db, config: { publicUrl: 'https://x' } });
    // Telegram and email are weekly: one summary on Mondays only
    const monday = new Date(C.localNow().date + 'T00:00:00Z').getUTCDay() === 1;
    const m = tgSent.find((x) => /Supplier payments this week/.test(x.text));
    assert.equal(!!m, monday); if (m) assert.match(m.text, /PO 800018 · \$3,200\.00/);
    assert.equal(tgSent.filter((x) => /Payment due|Overdue \d+ day/.test(x.text)).length, 0, 'no per-payment messages');
    assert.equal(mails.some((x) => /\[Payments\]/.test(x.subject)), monday);
  }
  // Telegram "Mark paid" button
  assert.match(await PM.handleCallback(db, `pp:${bal.id}`), /Paid \$3,200\.00/);
  assert.equal(db.tables.po_payments.find((x) => x.id === bal.id).status, 'paid');
  // terms edit rebuilds open installments
  await db.insert('plan_orders', { supplier_id: s.id, po: '800031', product: 'Ball', qty: 1000, unit_price: 2, ready_date: PL.addDays(today, 20) });
  r = await req(base, 'POST', '/admin/orders/payments/terms', { cookie, form: { supplier: s.id, po: '800031', terms: '30% deposit, 70% before shipment', po_date: PL.addDays(today, -2), default: '1' } });
  assert.equal(r.status, 303);
  const p2 = (await PM.list(db)).rows.filter((x) => x.po === '800031');
  assert.equal(p2.length, 2); assert.equal(p2[0].due, PL.addDays(today, -2)); assert.equal(p2[1].due, PL.addDays(today, 20)); assert.equal(p2[1].amount, 1400);
  assert.equal(db.tables.suppliers.find((x) => x.id === s.id).payment_terms, '30% deposit, 70% before shipment');
  // weekly PDF, emailed to the accountant
  r = await req(base, 'POST', '/admin/orders/payments/report', { cookie, form: { from: PM.weekOf(today), send: '1' } });
  assert.equal(r.status, 303);
  const rep = db.tables.payment_reports.at(-1); // the one just sent (on report day a scheduled one may already exist) assert.equal(rep.sent_to, 'acc@books.com');
  const pdfRes = await fetch(`${base}/admin/orders/payments/reports/${rep.id}`, { headers: { cookie } });
  const buf = Buffer.from(await pdfRes.arrayBuffer());
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf'); assert.equal(buf.slice(0, 5).toString(), '%PDF-'); assert.match(buf.toString('latin1'), /Huanger/);
  assert.ok(mails.some((x) => x.to.includes('acc@books.com') && x.attachments?.[0]?.filename.endsWith('.pdf')));
  // docs to the broker
  await db.update('plan_containers', { id: c.id }, { fwd: { eta: PL.addDays(today, 4) } });
  const sc = await db.insert('ship_confirmations', { code: 'LBS-B', supplier_id: s.id, pos: ['800018'], container_id: c.id, status: 'complete', missing: [], log: [] });
  await db.insert('plan_files', { supplier_id: s.id, name: 'CI.pdf', kind: 'Invoice', path: 'x/ci.pdf', content_type: 'application/pdf', pos: ['800018'], shipment_id: sc.id });
  db.files.set('docs/x/ci.pdf', Buffer.from('%PDF ci'));
  const det = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(det, /Customs documents<\/h2>/); assert.match(det, /send by/);
  r = await req(base, 'POST', `/admin/orders/shipments/${c.id}/broker`, { cookie, form: { to: 'ops@broker.com', subject: 'Docs', body: 'Hi', doc: '0', go: 'send' } });
  assert.equal(r.status, 303);
  assert.ok(db.tables.plan_containers.find((x) => x.id === c.id).broker_docs_sent_at);
  assert.ok(mails.some((x) => x.to.includes('ops@broker.com') && x.attachments?.[0]?.filename === 'CI.pdf'));
  assert.equal(db.tables.settings[0].broker_email, 'ops@broker.com');
  // download the ticked files as one .zip (a folder per PO) — nothing emailed, To not needed
  { assert.match((await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text, /data-bd-zip/);
    const n0 = mails.length; const zr = await fetch(`${base}/admin/orders/shipments/${c.id}/broker`, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams([['to', ''], ['doc', '0'], ['go', 'zip']]).toString(), redirect: 'manual' });
    assert.equal(zr.status, 200); assert.equal(zr.headers.get('content-type'), 'application/zip'); assert.match(zr.headers.get('content-disposition'), /customs%20docs\.zip/);
    const zb = Buffer.from(await zr.arrayBuffer()); assert.equal(zb.slice(0, 2).toString(), 'PK'); assert.ok(zb.includes(Buffer.from('PO 800018/CI.pdf')));
    assert.equal(mails.length, n0, 'nothing emailed');
    const none = await req(base, 'POST', `/admin/orders/shipments/${c.id}/broker`, { cookie, form: { go: 'zip' } }); assert.equal(none.status, 303); }
  // several recipients, comma separated, + CC
  r = await req(base, 'POST', `/admin/orders/shipments/${c.id}/broker`, { cookie, form: { to: 'annie.yang@lax.aftyusa.com, op@lax.aftyusa.com; mandy.yu@lax.aftyusa.com', cc: 'marsel@lulyboo.com', subject: 'Docs', body: 'Hi', doc: '0', go: 'send' } });
  assert.equal(r.status, 303);
  assert.deepEqual(mails.at(-1).to, ['annie.yang@lax.aftyusa.com', 'op@lax.aftyusa.com', 'mandy.yu@lax.aftyusa.com']); assert.deepEqual(mails.at(-1).cc, ['marsel@lulyboo.com']);
  // the picker lists this shipment's forwarder only — not every forwarder
  await db.insert('forwarders', { company: 'Topocean Consolidation', contact_name: 'Lily Chen', email: 'lily@topocean.com', active: true });
  await db.insert('forwarders', { company: 'Flexport', contact_name: 'Mark Ruiz', email: 'ocean@flexport.com', active: true });
  await db.update('plan_containers', { id: c.id }, { fwd: { ...(db.tables.plan_containers.find((x) => x.id === c.id).fwd || {}), forwarder: 'Topocean Consolidation' } });
  const pk = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(pk, /Forwarder · Topocean Consolidation/); assert.match(pk, /lily@topocean\.com/); assert.doesNotMatch(pk, /ocean@flexport\.com/); assert.doesNotMatch(pk, /Other forwarders/);
  // long names are shortened (PO, document, date received), previews on hover, two-step delete
  await db.insert('plan_files', { supplier_id: s.id, name: 'BL-PO777777.pdf', kind: 'Bill of lading', path: 'x/bl7.pdf', content_type: 'application/pdf', pos: ['777777'], shipment_id: sc.id });
  const longF = await db.insert('plan_files', { supplier_id: s.id, name: 'Invoice - PI_MTY-MG-0919_PO_TBD (1)_20261008222136.pdf', kind: 'Invoice', path: 'x/pi.pdf', content_type: 'application/pdf', pos: ['800018', 'PO800018'], created_at: '2026-11-18T10:00:00Z' });
  db.files.set('docs/x/pi.pdf', Buffer.from('%PDF pi'));
  const det2 = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(det2, />PO800018-PI-2026-11-18\.pdf</); assert.match(det2, /value="\d+" ><span class="bd-po away"[^>]*>PO 777777</); assert.match(det2, /data-hoverprev=/); assert.match(det2, /data-arm/); assert.match(det2, /class="bd-po "[^>]*>PO 800018</);
  const docs = await PM.brokerDocs(db, db.tables.plan_containers.find((x) => x.id === c.id));
  const k = docs.findIndex((x) => x.id === longF.id);
  r = await req(base, 'POST', `/admin/orders/shipments/${c.id}/broker`, { cookie, form: { to: 'ops@broker.com', subject: 'Docs', body: 'Hi', doc: String(k), go: 'send' } });
  assert.equal(mails.at(-1).attachments[0].filename, 'PO800018-PI-2026-11-18.pdf');
  r = await req(base, 'POST', `/admin/orders/shipments/${c.id}/doc/remove`, { cookie, form: { src: 'plan', ref: longF.id, i: '', back: 'broker' } });
  assert.equal(r.status, 303); assert.match(r.location, /#docs$/);
  assert.ok(!db.tables.plan_files.some((x) => x.id === longF.id));
});

test('payments: Telegram reminders can be turned off in settings', async (t) => {
  const PM = require('../src/payments'); const PL = require('../src/planning'); const C = require('../src/crm');
  const db = seedDb(); const realFetch = global.fetch; const sent = [];
  global.fetch = async (url, opts) => { if (String(url).startsWith('https://api.telegram.org')) { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }); } return realFetch(url, opts); };
  process.env.TELEGRAM_BOT_TOKEN = 'tg'; process.env.EMAIL_DEV_LOG = 'true';
  const { server, base } = await startServer(db);
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.EMAIL_DEV_LOG; });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  db.tables.settings = [{ id: 1, telegram_chat_id: '42' }];
  let pg = (await req(base, 'GET', '/admin/orders/payments', { cookie })).text;
  assert.match(pg, /name="payment_telegram" value="1" checked/);
  await req(base, 'POST', '/admin/orders/payments/settings', { cookie, form: { payment_remind_days: '3', broker_remind_days: '5', payment_email: '1', report_weekday: '5', report_hour: '16' } });
  const st = db.tables.settings[0];
  assert.equal(st.payment_telegram, false); assert.equal(st.payment_email, true); assert.equal(st.broker_telegram, false);
  pg = (await req(base, 'GET', '/admin/orders/payments', { cookie })).text;
  assert.doesNotMatch(pg, /name="payment_telegram" value="1" checked/);
  const s = await db.insert('suppliers', { name: 'H' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '1', qty: 10, unit_price: 1, po_terms: 'Payment: 100% before shipment.', ready_date: PL.addDays(PL.today(), -1) });
  if (C.localNow().hour >= 9) { await PM.runReminders({ db, config: { publicUrl: 'x' } }); assert.ok(!sent.some((x) => /Overdue/.test(x.text)), 'no payment Telegram when switched off'); }
});

test('supplier profile: compact layout with orders (open by default, all on request)', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const PL = require('../src/planning');
  const s = await db.insert('suppliers', { name: 'MGTT', crm_status: 'Active', contact_name: 'Jenna', email: 'sales21@jinlf.com' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '400001', product: 'Night light', qty: 3000, unit_price: 3, ready_date: PL.addDays(PL.today(), 10) });
  await db.insert('plan_orders', { supplier_id: s.id, po: '399999', product: 'Old lamp', qty: 100, unit_price: 2, shipped: true });
  let pg = (await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie })).text;
  assert.match(pg, /class="sp-kpi"/); assert.match(pg, /id="orders"/);
  assert.match(pg, /<b>400001<\/b>/); assert.doesNotMatch(pg, /<b>399999<\/b>/);
  assert.match(pg, /\$9,000/); assert.match(pg, /mailto:sales21@jinlf\.com/);
  pg = (await req(base, 'GET', `/admin/suppliers/${s.id}?orders=all`, { cookie })).text;
  assert.match(pg, /<b>399999<\/b>/);
});

test('shipment: each PO needs its own CI and PL; alert after shipping; request from suppliers', async (t) => {
  const D = require('../src/podocs');
  assert.equal(D.classify({ name: 'Invoice - PI_MTY-MG-0919.pdf', kind: 'Invoice' }), 'PI');
  assert.equal(D.classify({ name: 'PI&PL PO#400001.xlsx', kind: 'Packing list' }), 'PIPL');
  assert.equal(D.classify({ name: 'CI-PO800018.pdf', kind: 'Invoice' }), 'CI');
  const db = seedDb(); const realFetch = global.fetch; const mails = [];
  global.fetch = async (url, opts) => { if (String(url).startsWith('https://api.resend.com')) { mails.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'm' }), { status: 200 }); } return realFetch(url, opts); };
  process.env.RESEND_API_KEY = 're';
  const { server, base } = await startServer(db);
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.RESEND_API_KEY; });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const h = await db.insert('suppliers', { name: 'Huanger', email: 'h@huanger.cn' });
  const m = await db.insert('suppliers', { name: 'MGTT', email: 'sales21@jinlf.com' });
  const y = await db.insert('suppliers', { name: 'Yuanyi', email: 'y@yuanyi.cn' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: '20GP', status: 'shipped', created_at: '2026-01-01T00:00:00Z', fwd: { atd: '2026-11-13', eta: '2026-12-01' } });
  for (const [sid, po] of [[h.id, '800018'], [m.id, '400001'], [y.id, '500024']]) await db.insert('plan_orders', { supplier_id: sid, po, product: 'x', qty: 10, container_id: c.id, shipped: true });
  await db.insert('plan_files', { supplier_id: h.id, name: 'CI-PO800018.pdf', kind: 'Invoice', pos: ['800018'], path: 'a' });
  await db.insert('plan_files', { supplier_id: h.id, name: 'PL-PO800018.pdf', kind: 'Packing list', pos: ['800018'], path: 'b' });
  await db.insert('plan_files', { supplier_id: m.id, name: 'Invoice - PI_MTY.pdf', kind: 'Invoice', pos: ['400001'], path: 'c' });
  await db.insert('plan_files', { supplier_id: m.id, name: 'PI&PL PO#400001.xlsx', kind: 'Packing list', pos: ['400001'], path: 'd' });
  const chk = await D.check(db, c);
  assert.ok(chk.alert); assert.deepEqual(chk.open.map((p) => [p.po, p.missing.join('+')]), [['400001', 'CI'], ['500024', 'CI+PL']]);
  const det = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(det, /2 POs without a commercial invoice or a packing list/); assert.match(det, /id="docs"/); assert.match(det, /dx-chip pi[^>]*>PI only/); assert.match(det, /Request 3 missing…/);
  const list = (await req(base, 'GET', '/admin/orders/shipments', { cookie })).text;
  assert.match(list, /Missing: CI ×2 · PL</);
  const r = await req(base, 'POST', `/admin/orders/shipments/${c.id}/request-docs`, { cookie, form: { it: [`${m.id}|400001|CI`, `${y.id}|500024|CI`, `${y.id}|500024|PL`] } });
  assert.equal(r.status, 303);
  assert.equal(mails.length, 2);
  const ym = mails.find((x) => x.to.includes('y@yuanyi.cn'));
  assert.match(ym.subject, /PO 500024/); assert.match(ym.text, /Commercial invoice for PO 500024/); assert.match(ym.text, /Packing list for PO 500024/);
  assert.ok(db.tables.ship_confirmations.some((s) => s.supplier_id === y.id && (s.log || []).some((l) => /Asked for CI 500024, PL 500024/.test(l.text))));
  // per-PO dialog: choose what to ask — a received PL again, the B/L, something else, with a note
  assert.match(det, /id="pd-po-0"/); assert.match(det, /Request documents · PO 400001/); assert.match(det, /Warehouse receipt/);
  const n = mails.length;
  const r2 = await req(base, 'POST', `/admin/orders/shipments/${c.id}/request-docs`, { cookie, form: { one: `${h.id}|800018`, it: [`${h.id}|800018|PL`, `${h.id}|800018|BL`], other: 'Certificate of origin', note: 'Carton count differs from the B/L.' } });
  assert.equal(r2.status, 303); assert.equal(mails.length, n + 1);
  const hm = mails[mails.length - 1];
  assert.match(hm.text, /Packing list for PO 800018/); assert.match(hm.text, /Bill of lading for PO 800018/); assert.match(hm.text, /Certificate of origin/); assert.match(hm.text, /Carton count differs/);
  assert.doesNotMatch(hm.text, /Commercial invoice for PO 800018/);
  // "CL&PL" next to a packing list counts as CI and PL (combined)
  assert.equal(D.classify({ name: 'PO900018 CL&PL-Lulyboo.pdf' }), 'CIPL');
  // + Add file: filed to the PO, chip turns green
  const fd = new FormData(); fd.append('po', `${y.id}|500024`); fd.append('kind', 'Invoice');
  fd.append('file', new Blob([Buffer.from('%PDF ci')], { type: 'application/pdf' }), 'CI 500024.pdf');
  const up = await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
  assert.equal(up.status, 303); assert.match(up.headers.get('location'), /#docs$/);
  assert.ok(db.tables.plan_files.some((x) => x.name === 'CI 500024.pdf' && x.kind === 'Invoice' && x.pos.includes('500024')));
  assert.deepEqual((await D.check(db, c)).pos.find((p) => p.po === '500024').missing, ['PL']);
  const det3 = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(det3, /data-popcard[^>]*>✓ CI/); assert.match(det3, /id="dx-rm-0"/); assert.match(det3, /id="broker"/);
  // + Add file as Bill of lading for POs with no shipping-docs request: shows under Whole container
  const bl = () => { const x = new FormData(); x.append('pos', `${y.id}|500024`); x.append('kind', 'Bill of lading'); x.append('file', new Blob([Buffer.from('%PDF telex BL')], { type: 'application/pdf' }), 'telex release BL TLX-NBAF2610333A.pdf'); return x; };
  db.tables.ship_confirmations = db.tables.ship_confirmations.filter((s) => s.supplier_id !== y.id);
  assert.equal((await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', headers: { cookie }, body: bl(), redirect: 'manual' })).status, 303);
  const blRow = (t) => t.slice(t.indexOf('<b>Bill of lading</b>'), t.indexOf('</tr>', t.indexOf('<b>Bill of lading</b>')));
  assert.match(blRow((await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text), /telex release BL TLX-NBAF2610333A\.pdf/);
  // the same file again, earlier filed as something else: the type chosen by hand wins
  db.tables.plan_files.find((x) => /TLX-NBAF/.test(x.name)).kind = 'Other';
  const again = await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', headers: { cookie }, body: bl(), redirect: 'manual' });
  assert.equal(db.tables.plan_files.filter((x) => /TLX-NBAF/.test(x.name)).length, 1); assert.equal(db.tables.plan_files.find((x) => /TLX-NBAF/.test(x.name)).kind, 'Bill of lading');
  assert.match(decodeURIComponent(again.headers.get('set-cookie') || ''), /already on file/);
});

test('accountant: finance pages only, document checks, bank details, mark paid with slip, owner notified, reports', async (t) => {
  const PM = require('../src/payments'); const PL = require('../src/planning'); const FN = require('../src/finance');
  const db = seedDb();
  const realFetch = global.fetch; const tgSent = []; const mails = [];
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://api.telegram.org')) { tgSent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }); }
    if (u.startsWith('https://api.resend.com')) { mails.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'm1' }), { status: 200 }); }
    return realFetch(url, opts);
  };
  process.env.TELEGRAM_BOT_TOKEN = 'tg'; process.env.RESEND_API_KEY = 're';
  const { server, base } = await startServer(db);
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.RESEND_API_KEY; });
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const flashOf = (r) => { const c = r.cookies.find((x) => x.startsWith('lb_flash=')); return c ? decodeURIComponent(c.split(';')[0].slice(9)) : ''; };
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const today = PL.today();
  db.tables.settings = [{ id: 1, telegram_chat_id: '42' }];
  const s = await db.insert('suppliers', { name: 'Huanger', bank_beneficiary: 'Huanger Baby Co', bank_name: 'Bank of China', bank_swift: 'BKCHCNBJ', bank_account: '6216 6100 0001 2345' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'shipped', fwd: { atd: PL.addDays(today, -40), ata: PL.addDays(today, -2), eta: PL.addDays(today, -2) } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '800018', product: 'Teether', qty: 8000, unit_price: 0.5, container_id: c.id, po_terms: 'Payment: 20% against BOL + 80% 5 days after arrival.', created_at: PL.addDays(today, -90) + 'T00:00:00Z' });
  const poFile = await db.insert('plan_files', { supplier_id: s.id, name: 'PO 800018.pdf', kind: 'PO', path: 'x/po.pdf', content_type: 'application/pdf', pos: ['800018'] });
  db.files.set('docs/x/po.pdf', Buffer.from('%PDF po'));

  // owner adds the accountant
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Anna', username: 'anna', email: 'anna@books.com', role: 'accountant', password: 'temp-pass-1234' } });
  assert.equal(db.tables.staff_users.find((u) => u.username === 'anna').role, 'accountant');
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'anna', password: 'temp-pass-1234' } }));
  const anna = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'anna-pass-5678', confirm: 'anna-pass-5678' } }));
  assert.equal((await req(base, 'GET', '/admin', { cookie: anna })).location, '/admin/finance');
  for (const p of ['/admin/products', '/admin/suppliers', '/admin/orders/payments', `/admin/suppliers/${s.id}`, '/admin/logistics/planning', '/admin/quick?q=a']) assert.equal((await req(base, 'GET', p, { cookie: anna })).status, 403, p);
  assert.equal((await req(base, 'POST', `/admin/suppliers/${s.id}/bank`, { cookie: anna, form: { bank_name: 'X' } })).status, 403);
  assert.equal((await req(base, 'POST', '/admin/orders/payments/terms', { cookie: anna, form: { supplier: s.id, po: '800018', terms: '100% deposit' } })).status, 403);

  // queue: B/L installment is overdue; its PO is on file but not signed, the B/L is missing
  let pg = (await req(base, 'GET', '/admin/finance', { cookie: anna })).text;
  assert.match(pg, /Supplier payments/); assert.match(pg, /Docs to check/); assert.doesNotMatch(pg, /Container planning/);
  assert.match(pg, /fn-chip warn[^>]*>PO/); assert.match(pg, /fn-chip miss[^>]*>B\/L/);
  assert.match(pg, /•••• 2345/); assert.doesNotMatch(pg, /6216 6100/); assert.match(pg, /BKCHCNBJ/);
  const { rows } = await PM.list(db); const bl = rows.find((r) => r.trigger === 'bl'); const bal = rows.find((r) => r.trigger === 'arrival');
  // arrival-based balance needs PO + B/L + arrival notice
  await db.insert('fwd_updates', { container_id: c.id, status: 'accepted', facts: { doc_type: 'arrival_notice' }, files: [{ name: 'AN.pdf', path: 'x/an.pdf', type: 'application/pdf' }] });
  await db.insert('fwd_updates', { container_id: c.id, status: 'accepted', facts: { doc_type: 'bill_of_lading' }, files: [{ name: 'HBL.pdf', path: 'x/bl.pdf', type: 'application/pdf' }] });
  db.files.set('docs/x/an.pdf', Buffer.from('%PDF an'));
  let d = FN.docsFor(await FN.preload(db), { ...bal, container: c });
  assert.deepEqual(d.need, ['PO', 'PI', 'BL', 'AN']); assert.deepEqual(d.missing, ['PI'], 'the proforma invoice is checked too');
  assert.match((await req(base, 'GET', '/admin/finance', { cookie: anna })).text, /fn-chip miss[^>]*>PI/);
  // a PI that names the PO counts as the proforma invoice, not as a second PO
  await db.insert('plan_files', { supplier_id: s.id, name: 'PI PO800018 Huanger.pdf', kind: null, path: 'x/pi.pdf', content_type: 'application/pdf', pos: ['800018'] });
  d = FN.docsFor(await FN.preload(db), { ...bal, container: c });
  assert.deepEqual(d.missing, []); assert.equal(d.PI.length, 1); assert.equal(d.PO.length, 1); assert.ok(d.unsigned); assert.ok(!d.ok);
  assert.match((await req(base, 'GET', `/admin/finance?id=${bal.id}`, { cookie: anna })).text, /Proforma invoice<\/b>[\s\S]*PI PO800018 Huanger\.pdf/);
  // owner ticks the PO as signed on the PO page
  assert.match((await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=800018`, { cookie: owner })).text, /signed\?/);
  await req(base, 'POST', `/admin/logistics/planning/files/${poFile.id}/signed`, { cookie: owner, form: { back: '/admin/orders/view' } });
  d = FN.docsFor(await FN.preload(db), { ...bal, container: c }); assert.ok(d.ok);
  pg = (await req(base, 'GET', `/admin/finance?id=${bal.id}`, { cookie: anna })).text;
  assert.match(pg, /AN\.pdf/); assert.match(pg, /HBL\.pdf/); assert.match(pg, />signed</);
  { const earlier = rows.filter((r) => r.no < bal.no && r.status !== 'paid'); assert.ok(earlier.length); if (earlier.length) { assert.match(pg, /fn-warn/); assert.match(pg, new RegExp(`Installment ${earlier[0].no} \\(`)); assert.match(pg, /not paid · due|due /); } }
  // the accountant can open the documents to verify, but not delete them
  assert.equal((await req(base, 'GET', `/admin/logistics/planning/files/${poFile.id}?inline=1`, { cookie: anna })).status, 200);
  const an = db.tables.fwd_updates.find((u) => u.facts.doc_type === 'arrival_notice');
  assert.equal((await req(base, 'GET', `/admin/orders/shipping/fwd/${an.id}/files/0`, { cookie: anna })).status, 200);
  assert.equal((await req(base, 'POST', `/admin/logistics/planning/files/${poFile.id}/delete`, { cookie: anna })).status, 403);

  // full account number on request, logged
  const acct = await req(base, 'GET', `/admin/finance/bank/${s.id}`, { cookie: anna });
  assert.equal(JSON.parse(acct.text).account, '6216 6100 0001 2345');
  assert.ok(db.tables.staff_audit.some((a) => a.action === 'Viewed bank account' && a.staff_name === 'Anna'));

  // mark paid: slip required for the accountant
  let r = await req(base, 'POST', `/admin/finance/${bl.id}/paid`, { cookie: anna, form: { date: today, amount: '800', ref: 'TT88' } });
  assert.match(flashOf(r), /Attach the bank slip/); assert.equal(db.tables.po_payments.find((x) => x.id === bl.id).status, 'open');
  const fd = new FormData(); fd.append('date', today); fd.append('amount', '800'); fd.append('ref', 'TT88');
  fd.append('file', new Blob([Buffer.from('%PDF slip')], { type: 'application/pdf' }), 'slip.pdf');
  const res = await fetch(`${base}/admin/finance/${bl.id}/paid`, { method: 'POST', headers: { cookie: anna }, body: fd, redirect: 'manual' });
  assert.equal(res.status, 303);
  const paid = db.tables.po_payments.find((x) => x.id === bl.id);
  assert.equal(paid.status, 'paid'); assert.equal(paid.paid_by, 'Anna'); assert.equal(paid.paid_files[0].name, 'slip.pdf'); assert.equal(paid.paid_files[0].by, 'Anna');
  assert.ok(tgSent.some((x) => /Paid by Anna/.test(x.text) && /TT88/.test(x.text)));
  assert.ok(mails.some((x) => /Anna paid \$800\.00/.test(x.subject)));
  assert.ok(db.tables.staff_audit.some((a) => a.action === 'Marked payment paid'));
  // shows as paid everywhere, with who and the slip
  assert.match((await req(base, 'GET', '/admin/finance?tab=paid', { cookie: anna })).text, /by Anna/);
  const po = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=800018`, { cookie: owner })).text;
  assert.match(po, /by Anna/); assert.match(po, new RegExp(`/admin/finance/slips/${bl.id}/0`));
  assert.match((await req(base, 'GET', '/admin/orders/payments', { cookie: owner })).text, /by Anna/);
  const slip = await req(base, 'GET', `/admin/finance/slips/${bl.id}/0`, { cookie: owner }); assert.equal(slip.text, '%PDF slip');

  // question to Lulyboo
  r = await req(base, 'POST', `/admin/finance/${bal.id}/ask`, { cookie: anna, form: { text: 'Pay in full or wait?' } });
  assert.equal(r.status, 303);
  assert.ok(tgSent.some((x) => /Anna asks about a payment/.test(x.text)));
  assert.ok(mails.some((x) => /Question from Anna/.test(x.subject) && x.reply_to === 'anna@books.com' || /Question from Anna/.test(x.subject)));
  assert.match(db.tables.po_payments.find((x) => x.id === bal.id).log.at(-1).text, /Question from Anna/);

  // documents page, reports, CSV
  assert.match((await req(base, 'GET', '/admin/finance/docs', { cookie: anna })).text, /PO 800018\.pdf/);
  r = await req(base, 'POST', '/admin/finance/reports', { cookie: anna, form: { from: PM.weekOf(today) } });
  assert.equal(r.status, 303); const rep = db.tables.payment_reports[0];
  assert.match((await req(base, 'GET', '/admin/finance/reports', { cookie: anna })).text, /Weekly payment plan/);
  assert.match((await req(base, 'GET', `/admin/finance/reports/${rep.id}`, { cookie: anna })).text, /^%PDF-/);
  const paidCsv = (await req(base, 'GET', `/admin/finance/export.csv?kind=paid&month=${today.slice(0, 7)}`, { cookie: anna })).text;
  assert.match(paidCsv, /Paid on,Supplier/); assert.match(paidCsv, /Huanger,800018,.*800\.00.*TT88,Anna,slip\.pdf/);
  const openCsv = (await req(base, 'GET', '/admin/finance/export.csv?kind=open', { cookie: anna })).text;
  assert.match(openCsv, /3200\.00/);

  // bank details: admin edits; an empty account field keeps the number; managers can't see them
  await req(base, 'POST', `/admin/suppliers/${s.id}/bank`, { cookie: owner, form: { bank_beneficiary: 'Huanger Baby Co Ltd', bank_name: 'Bank of China', bank_swift: 'BKCHCNBJ', bank_account: '' } });
  assert.equal(db.tables.suppliers.find((x) => x.id === s.id).bank_account, '6216 6100 0001 2345');
  assert.equal(db.tables.suppliers.find((x) => x.id === s.id).bank_beneficiary, 'Huanger Baby Co Ltd');
  const sp = (await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie: owner })).text;
  assert.match(sp, /id="bank"/); assert.match(sp, /•••• 2345/); assert.doesNotMatch(sp, /6216 6100/);
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Max', username: 'max', email: 'max@lulyboo.com', role: 'manager', password: 'manager-pass-1' } });
  const m1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'max', password: 'manager-pass-1' } }));
  const max = ck(await req(base, 'POST', '/admin/profile/password', { cookie: m1, form: { password: 'manager-pass-2x', confirm: 'manager-pass-2x' } }));
  assert.doesNotMatch((await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie: max })).text, /id="bank"/);
  assert.equal((await req(base, 'GET', `/admin/suppliers/${s.id}/bank`, { cookie: max })).status, 403);
  assert.equal((await req(base, 'GET', `/admin/finance/bank/${s.id}`, { cookie: max })).status, 403);
});

test('view as: an Admin sees another role\'s menu and limits, actions recorded as them, back to Admin always works', async (t) => {
  const db = seedDb();
  db.tables.suppliers = [{ id: 'sup1', name: 'Acme', active: true }];
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  assert.match((await req(base, 'GET', '/admin', { cookie: owner })).text, /View as/);
  const sw = await req(base, 'POST', '/admin/view-as', { cookie: owner, form: { role: 'accountant' } });
  assert.equal(sw.location, '/admin/finance');
  const asAcc = `${owner}; ${ck(sw)}`;
  assert.equal((await req(base, 'GET', '/admin', { cookie: asAcc })).location, '/admin/finance');
  assert.equal((await req(base, 'GET', '/admin/products', { cookie: asAcc })).status, 403);
  assert.equal((await req(base, 'GET', '/admin/users', { cookie: asAcc })).status, 403);
  const fin = (await req(base, 'GET', '/admin/finance', { cookie: asAcc })).text;
  assert.match(fin, /class="va-bar"/); assert.match(fin, /Viewing as <b>Accountant<\/b>/); assert.doesNotMatch(fin, /Container planning/);
  assert.ok(db.tables.staff_audit.some((a) => a.action === 'View as' && a.detail === 'Accountant'));
  // the way back works from the restricted view
  const back = await req(base, 'POST', '/admin/view-as', { cookie: asAcc, form: { role: '' } });
  assert.equal(back.location, '/admin');
  const plain = `${owner}; ${ck(back)}`;
  assert.equal((await req(base, 'GET', '/admin/products', { cookie: plain })).status, 200);
  assert.doesNotMatch((await req(base, 'GET', '/admin/products', { cookie: plain })).text, /class="va-bar"/);
  // as Manager: deletes are blocked
  const asMgr = `${owner}; ${ck(await req(base, 'POST', '/admin/view-as', { cookie: owner, form: { role: 'manager' } }))}`;
  assert.equal((await req(base, 'POST', '/admin/suppliers/sup1/delete', { cookie: asMgr })).status, 403);
  // a non-admin cannot switch, and a copied cookie does nothing for them
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Anna', username: 'anna', email: 'anna@books.com', role: 'accountant', password: 'temp-pass-1234' } });
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'anna', password: 'temp-pass-1234' } }));
  const anna = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'anna-pass-5678', confirm: 'anna-pass-5678' } }));
  assert.equal((await req(base, 'POST', '/admin/view-as', { cookie: anna, form: { role: 'manager' } })).status, 403);
  assert.equal((await req(base, 'GET', '/admin/products', { cookie: `${anna}; ${ck(sw)}` })).status, 403);
  assert.doesNotMatch((await req(base, 'GET', '/admin/finance', { cookie: anna })).text, /View as/);
});

test('shipment names: container no. → house B/L (LCL) → booking → planned sailing', () => {
  const S = require('../src/shipname');
  assert.equal(S.shipName({ port: 'CNYTN', box: '20GP', fwd: { container_no: 'ZCSU7687624', booking_no: 'YN0013' } }), 'YN0013 · ZCSU 7687624 · 20′ GP · Yantian → LA');
  assert.equal(S.shipName({ port: 'CNYTN', box: '20GP', fwd: { container_no: 'ZCSU7687624' } }), 'ZCSU 7687624 · 20′ GP · Yantian → LA');
  assert.equal(S.shipName({ port: 'CNYTN', box: 'LCL', fwd: { hbl_no: 'HKAL2611031A', booking_no: 'YN0013' } }), 'YN0013 · HBL HKAL2611031A · LCL · Yantian → LA');
  assert.equal(S.shipRef({ box: '20GP', fwd: { container_no: 'ZCSU7687624', booking_no: 'YN0013' } }), 'YN0013');
  assert.equal(S.shipName({ port: 'CNYTN', box: '20GP', fwd: { booking_no: 'YN0013' } }), 'YN0013 · 20′ GP · Yantian → LA');
  assert.equal(S.shipName({ port: 'CNYTN', box: '40HQ' }, { sailing: { etd: '2026-12-01' } }), 'Sails ~Dec 1 · 40′ HQ · Yantian → LA');
  const n = S.shipNames([{ id: 'a', port: 'CNYTN', box: '40HQ', loading_date: '2026-12-01' }, { id: 'b', port: 'CNYTN', box: '40HQ', loading_date: '2026-12-01' }]);
  assert.equal(n.b, 'Sails ~Dec 1 · 40′ HQ · Yantian → LA #2');
  assert.equal(S.shipRef({ box: '40HQ', fwd: {} }), null);
});

test('a line left open in a shipped container is healed to shipped and leaves Container planning / Load containers', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Yuanyi' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: '20GP', status: 'shipped' });
  const l = await db.insert('plan_orders', { supplier_id: s.id, po: '500024', product: '3 Stage Self-Feeder', qty: 12000, cbm: 14.26, port: 'CNYTN', ready_date: '2026-11-15', container_id: c.id, shipped: false });
  const lp = await req(base, 'GET', '/admin/logistics/planning/load?port=CNYTN', { cookie });
  assert.equal(lp.status, 200);
  assert.equal(db.tables.plan_orders.find((x) => x.id === l.id).shipped, true);
  assert.doesNotMatch(lp.text, /3 Stage Self-Feeder/);
});

test('PO page: add a line to a container (also a shipped one), move it, take it out', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Dongguan Xing Fuming' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: '40HQ', status: 'shipped', fwd: { booking_no: 'YN0011' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '70011', product: 'Easy Spoon - Blue', qty: 5040, port: 'CNYTN', container_id: c.id, shipped: true });
  const pink = await db.insert('plan_orders', { supplier_id: s.id, po: '70011', product: 'Easy Spoon - Pink', qty: 5040, port: 'CNYTN', shipped: false });
  const pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=70011`, { cookie })).text;
  assert.match(pg, new RegExp(`id="mv-${pink.id}"`)); assert.match(pg, /class="or-chip add"[^>]*title="Add to container"/); assert.doesNotMatch(pg, /Add to container…|<th>Status<\/th>|<th>Port<\/th>/); assert.match(pg, /YN0011 · 40′ HQ · Yantian → LA/);
  let r = await req(base, 'POST', `/admin/logistics/planning/line/${pink.id}/move`, { cookie, form: { container_id: c.id, back: `/admin/orders/view?supplier=${s.id}&po=70011` } });
  assert.equal(r.status, 303);
  let row = db.tables.plan_orders.find((x) => x.id === pink.id);
  assert.equal(row.container_id, c.id); assert.equal(row.shipped, true);
  r = await req(base, 'POST', `/admin/logistics/planning/line/${pink.id}/move`, { cookie, form: { container_id: 'none' } });
  row = db.tables.plan_orders.find((x) => x.id === pink.id);
  assert.equal(row.container_id, null); assert.equal(row.shipped, false);
});

test('add a document: one file for several POs (stored once), one supplier only, AI suggests the POs and checks the quantities', async (t) => {
  const db = seedDb();
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.anthropic.com')) return new Response(JSON.stringify({ content: [{ type: 'tool_use', name: 'record_shipment', input: { summary: 'PL', invoice_no: 'XF-1107', lines: [{ po: '70011', product: 'Easy Spoon Squeeze Feeder - Blue', qty: 5040, cartons: 63 }, { po: '700013', product: 'Freezer Set', qty: 2880, cartons: 40 }, { po: '999', product: 'Unknown toy', qty: 10 }] } }] }), { status: 200 });
    return realFetch(url, opts);
  };
  process.env.ANTHROPIC_API_KEY = 'k';
  const { server, base } = await startServer(db);
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const x = await db.insert('suppliers', { name: 'Dongguan Xing Fuming' }); const y = await db.insert('suppliers', { name: 'Yuanyi' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: '40HQ', status: 'shipped', fwd: { booking_no: 'YN0011', atd: '2026-11-10', eta: '2026-12-01' } });
  await db.insert('plan_orders', { supplier_id: x.id, po: '70011', product: 'Easy Spoon Squeeze Feeder - Blue', qty: 5040, container_id: c.id, port: 'CNYTN' });
  await db.insert('plan_orders', { supplier_id: x.id, po: '700013', product: 'Freezer Set', qty: 3000, container_id: c.id, port: 'CNYTN' });
  await db.insert('plan_orders', { supplier_id: y.id, po: '500015', product: 'Infant Feeder', qty: 3072, container_id: c.id, port: 'CNYTN' });
  const det = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(det, /data-adddoc=/); assert.match(det, /name="pos" value="[^"]*\|70011"/); assert.match(det, /CI \+ PL/);
  const mk = () => { const fd = new FormData(); fd.append('file', new Blob([Buffer.from('%PDF cipl')], { type: 'application/pdf' }), 'CI&PL XF.pdf'); return fd; };
  // AI read: suggests both Xing Fuming POs, flags the short line
  const sc = await (await fetch(`${base}/admin/orders/shipments/${c.id}/upload/scan`, { method: 'POST', headers: { cookie }, body: mk() })).json();
  assert.equal(sc.ai, true); assert.equal(sc.kind, 'CIPL');
  assert.deepEqual(sc.suggest.map((s) => s.po).sort(), ['700013', '70011']);
  assert.equal(sc.checks.find((k) => k.po === '700013').diff, -4); assert.equal(sc.checks.find((k) => k.po === '70011').diff, 0);
  assert.equal(sc.extra.length, 1);
  // two suppliers in one file: refused
  let fd = mk(); fd.append('pos', `${x.id}|70011`); fd.append('pos', `${y.id}|500015`); fd.append('kind', 'CIPL');
  assert.equal((await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' })).status, 400);
  // one file, both POs
  fd = mk(); fd.append('pos', `${x.id}|70011`); fd.append('pos', `${x.id}|700013`); fd.append('kind', 'CIPL');
  assert.equal((await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' })).status, 303);
  const saved = db.tables.plan_files.filter((f) => f.name === 'CI&PL XF.pdf');
  assert.equal(saved.length, 1); assert.deepEqual(saved[0].pos.sort(), ['700013', '70011']); assert.equal(saved[0].kind, 'Invoice & packing list');
  const st = await require('../src/podocs').check(db, c);
  assert.deepEqual(st.pos.filter((p) => p.sid === x.id).map((p) => p.missing), [[], []]);
  // a bill of lading can cover the whole container: POs of both suppliers, filed to each, listed once, deleted together
  const det2 = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(det2, /data-allpos hidden>Whole container — all 3 POs/);
  const blf = () => { const b = new FormData(); b.append('file', new Blob([Buffer.from('%PDF master BL')], { type: 'application/pdf' }), 'MBL YN0011.pdf'); b.append('kind', 'Bill of lading'); for (const v of [`${x.id}|70011`, `${x.id}|700013`, `${y.id}|500015`]) b.append('pos', v); return b; };
  delete process.env.ANTHROPIC_API_KEY;
  const up = await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', headers: { cookie }, body: blf(), redirect: 'manual' });
  assert.equal(up.status, 303); assert.match(decodeURIComponent(up.headers.get('set-cookie') || ''), /\(2 suppliers\)/);
  const bls = db.tables.plan_files.filter((f) => f.name === 'MBL YN0011.pdf');
  assert.equal(bls.length, 2); assert.deepEqual(bls.map((f) => f.supplier_id).sort(), [x.id, y.id].sort()); assert.ok(bls.every((f) => f.kind === 'Bill of lading'));
  const det3 = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  const row = det3.slice(det3.indexOf('<b>Bill of lading</b>'), det3.indexOf('</tr>', det3.indexOf('<b>Bill of lading</b>')));
  assert.equal((row.match(/<b title="MBL YN0011\.pdf">/g) || []).length, 1, 'shown once'); assert.match(row, /✓ on file/);
  await req(base, 'POST', `/admin/orders/shipments/${c.id}/doc/remove`, { cookie, form: { src: 'plan', ref: bls[0].id, back: '' } });
  assert.equal(db.tables.plan_files.filter((f) => f.name === 'MBL YN0011.pdf').length, 0, 'both copies removed');
  // an arrival notice: its own type in the form, whole container too, listed in the Arrival notice row
  assert.match(det3, /name="kind" value="Arrival notice"/);
  const an = new FormData(); an.append('file', new Blob([Buffer.from('%PDF arrival')], { type: 'application/pdf' }), 'AN YN0011.pdf'); an.append('kind', 'Arrival notice'); for (const v of [`${x.id}|70011`, `${y.id}|500015`]) an.append('pos', v);
  assert.equal((await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', headers: { cookie }, body: an, redirect: 'manual' })).status, 303);
  assert.ok(db.tables.plan_files.filter((f) => f.name === 'AN YN0011.pdf').every((f) => f.kind === 'Arrival notice'));
  const det4 = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  const anRow = det4.slice(det4.indexOf('<b>Arrival notice</b>'), det4.indexOf('</tr>', det4.indexOf('<b>Arrival notice</b>')));
  assert.equal((anRow.match(/<b title="AN YN0011\.pdf">/g) || []).length, 1); assert.match(anRow, /✓ on file/);
  assert.equal(require('../src/shipdocs').kindOf('Arrival Notice ONEY123.pdf'), 'Arrival notice');
});

test('record-only shipments: create, list in Records (not active), detail, from a forwarder update, edit, make full, delete', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const k = await db.insert('suppliers', { name: 'Kean Silicone' });
  const line = await db.insert('plan_orders', { supplier_id: k.id, po: '310002', product: 'Toothbrush', qty: 1000, port: 'CNYTN', shipped: false });
  let r = await req(base, 'POST', '/admin/orders/shipments/records/new', { cookie, form: { name: 'ONE 011E · ONEYSZPGX1565502', atd: '2026-11-04', ata: '2026-11-21', duty: '3,234.43', fees: '79.12', freight: '', pos: 'PO310002, 999999', entry_no: '9T2-0090981-5' } });
  assert.equal(r.status, 303);
  const rec = db.tables.plan_containers.find((c) => c.record_only);
  assert.ok(rec); assert.equal(rec.record.duty, 3234.43); assert.deepEqual(rec.record.pos, [{ sid: k.id, po: '310002' }]); assert.deepEqual(rec.record.pos_text, ['310002', '999999']);
  assert.equal(db.tables.plan_orders.find((x) => x.id === line.id).shipped, false);   // not ticked → lines untouched
  const active = (await req(base, 'GET', '/admin/orders/shipments', { cookie })).text;
  assert.doesNotMatch(active, /shp-row rec/); assert.match(active, /Records <span class="sub">1/);
  const recs = (await req(base, 'GET', '/admin/orders/shipments?view=records', { cookie })).text;
  assert.match(recs, /shp-st rec">Record</); assert.match(recs, /\$3,314/);
  const det = (await req(base, 'GET', r.location, { cookie })).text;
  assert.match(det, /Record only/); assert.match(det, /\$3,234\.43/); assert.match(det, /999999 <span class="sub">not in the portal/); assert.match(det, /Make it a full shipment/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/logistics/planning/load?port=CNYTN', { cookie })).text, /ONEYSZPGX1565502/);
  assert.match((await req(base, 'GET', `/admin/orders/view?supplier=${k.id}&po=310002`, { cookie })).text, /📦 Record · ONE 011E/);
  // edit: tick "mark shipped"
  await req(base, 'POST', `/admin/orders/shipments/${rec.id}/record`, { cookie, form: { name: 'ONE 011E', atd: '2026-11-04', ata: '2026-11-21', duty: '3234.43', fees: '79.12', freight: '1,850', pos: '310002', mark_shipped: '1' } });
  assert.equal(db.tables.plan_containers.find((c) => c.id === rec.id).record.freight, 1850);
  assert.equal(db.tables.plan_orders.find((x) => x.id === line.id).shipped, true);
  // from a forwarder update
  const u = await db.insert('fwd_updates', { status: 'pending', facts: { doc_type: 'arrival_notice', carrier: 'MSC', vessel: 'MSC ANNA', voyage: '2547W', mbl_no: 'MEDU123', ata: '2026-09-02', pos: ['310002'], pol: '57078', pod: '2704' }, files: [], created_at: new Date().toISOString() });
  const sd = (await req(base, 'GET', '/admin/orders/shipping', { cookie })).text;
  assert.match(sd, new RegExp(`rec-u-${u.id}`)); assert.match(sd, /Save as record only/); assert.match(sd, /value="MSC · MSC ANNA 2547W · MEDU123"/);
  r = await req(base, 'POST', `/admin/orders/shipping/fwd/${u.id}/record`, { cookie, form: { name: 'MSC 2547W', ata: '2026-09-02', pos: '310002', freight: '1240' } });
  const rec2 = db.tables.plan_containers.find((c) => c.record_only && c.id !== rec.id);
  assert.equal(r.location, `/admin/orders/shipments/${rec2.id}`);
  const uu = db.tables.fwd_updates.find((x) => x.id === u.id); assert.equal(uu.status, 'logged'); assert.equal(uu.container_id, rec2.id);
  assert.equal(rec2.fwd.vessel, 'MSC ANNA'); assert.equal(rec2.fwd.pol, 'Yantian');
  // make full, delete
  await req(base, 'POST', `/admin/orders/shipments/${rec2.id}/record/full`, { cookie });
  assert.equal(db.tables.plan_containers.find((c) => c.id === rec2.id).record_only, false);
  await req(base, 'POST', `/admin/orders/shipments/${rec.id}/record/delete`, { cookie });
  assert.ok(!db.tables.plan_containers.some((c) => c.id === rec.id));
});

test('7501 review: products linked by SKU / to confirm / not found, confirm, link by search, HTS differs, rate paid on the product', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Xing Fuming' });
  const a = await db.insert('products', { supplier_id: s.id, supplier_sku: 'FRT 001', product_name: 'Flower rattle', hts_verified_code: '3924104000' });
  const b = await db.insert('products', { supplier_id: s.id, supplier_sku: 'SST 001', product_name: 'Sea Spinner Toy' });
  const e = await db.insert('customs_entries', { status: 'pending', entry_no: '9T2-1', entry_date: '2026-11-21', facts: {}, pos: [], files: [],
    lines: [{ no: '002', description: 'Silicone teethers', hts: '3926.90.9985', rate: 5.3, extras: [{ code: '9903.88.15', rate: 7.5 }], qty: 5040, duty: 100, products: [{ code: 'FRT 001', how: 'name', product_id: a.id, name: 'Flower rattle', hts_on_file: '3924104000', qty: 5040, per_pc: 0.02 }] },
      { no: '003', description: 'Toys', hts: '9503.00.0073', rate: 0, extras: [{ code: '9903.88.15', rate: 25 }], qty: 1200, duty: 50, products: [{ code: 'SST 001', how: null, product_id: null, qty: 1200, per_pc: 0.04 }] }] });
  const v = JSON.parse((await req(base, 'GET', `/admin/logistics/customs/${e.id}/view`, { cookie })).text).view;
  assert.deepEqual([v.linkSum.total, v.linkSum.linked, v.linkSum.toConfirm, v.linkSum.none, v.linkSum.htsDiff.length], [2, 0, 1, 1, 1]);
  const post = async (form) => JSON.parse((await req(base, 'POST', `/admin/logistics/customs/${e.id}/link`, { cookie, form })).text).view;
  let w = await post({ line: '002', i: '0' });
  assert.equal(w.lines[0].products[0].how, 'confirmed');
  const found = JSON.parse((await req(base, 'GET', '/admin/logistics/customs/products?q=sst', { cookie })).text).products;
  assert.equal(found[0].id, b.id);
  w = await post({ line: '003', i: '0', product: b.id });
  assert.equal(w.lines[1].products[0].product_id, b.id); assert.equal(w.linkSum.linked, 2); assert.equal(w.linkSum.none, 0);
  // saving: each linked product's duty for pricing = the rate paid
  await req(base, 'POST', `/admin/logistics/customs/${e.id}/save`, { cookie });
  assert.equal(db.tables.products.find((x) => x.id === a.id).duty_paid_pct, 12.8);
  assert.equal(db.tables.products.find((x) => x.id === b.id).duty_paid_pct, 25);
  const pg = (await req(base, 'GET', `/admin/products/${a.id}`, { cookie })).text;
  assert.match(pg, /Customs records/); assert.match(pg, /Use declared code/);
  await req(base, 'POST', `/admin/products/${a.id}/hts/use-declared`, { cookie, form: { hts: '3926909985' } });
  assert.equal(db.tables.products.find((x) => x.id === a.id).hts_verified_code, '3926909985');
});

test('HTS classification: AI classifies once, rates from USITC, checked save keeps the original, pricing + 7501 comparison', async (t) => {
  const realFetch = global.fetch; let sent = null; const calls = [];
  const ROWS2 = {
    '3922.20': [{ htsno: '3922.20.00.00', description: 'Seats and covers', general: '3.4%', footnotes: [{ value: 'See 9903.88.03.' }] }],
    '3922.90': [{ htsno: '3922.90.00.00', description: 'Other', general: '6.3%', footnotes: [{ value: 'See 9903.88.03.' }] }],
    '9503.00': [{ htsno: '9503.00.00.73', description: 'Toys, other', general: 'Free', footnotes: [] }],
    '9903.88.03': [{ htsno: '9903.88.03', description: 'Section 301', general: 'The duty provided in the applicable subheading + 25%' }],
  };
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://hts.usitc.gov')) { const k = decodeURIComponent(u.split('keyword=')[1]); const hit = Object.keys(ROWS2).find((x) => k.startsWith(x)); return new Response(JSON.stringify(hit ? ROWS2[hit] : []), { status: 200 }); }
    if (u.startsWith('https://api.anthropic.com')) {
      sent = JSON.parse(opts.body); calls.push(sent); const name = sent.tool_choice.name;
      const input = { customs_description: 'Child toilet training seat of molded PP plastic, fits an adult toilet, for ages 1–4.', summary: 'Potty seat insert',
        candidates: [{ hts: '3922.20.0000', title: 'Lavatory seats and covers', fit: 'strong', why: 'GRI 1: heading names lavatory seats.' }, { hts: '3922.90.0000', title: 'Other sanitary ware', fit: 'possible', why: 'Residual.' }, { hts: '9503.00.0073', title: 'Toys', fit: 'weak', why: 'Not a toy.' }], missing_facts: ['Exact age grade on the label'] };
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name, input }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  process.env.ANTHROPIC_API_KEY = 'sk-test'; Duty._cache.clear();
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; Duty._cache.clear(); server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Kean' });
  const p = await db.insert('products', { supplier_id: s.id, product_name: 'Dino potty seat', supplier_sku: 'DPS 001', materials: 'PP', unit_price: 1.45, currency: 'USD', status: 'Selected', hts_verified_code: '3922900000', country_of_origin: 'China' });
  // last import: 3922.90 at 6.3 + 25 + 12.5 (country-wide 9903.01.25)
  const line = { no: '001', hts: '3922.90.0000', rate: 6.3, extras: [{ code: '9903.88.03', rate: 25 }, { code: '9903.05.31', rate: 12.5 }], value: 2854, qty: 1968, duty: 1250, products: [{ code: 'DPS 001', product_id: p.id, value: 2854, qty: 1968, per_pc: 0.64 }] };
  await db.insert('customs_entries', { entry_no: 'E-1', entry_date: '2026-10-01', status: 'saved', lines: [line], facts: {}, from_email: 'Broker <chb@broker.test>' });

  // not classified yet → the card offers the AI run
  let r = await req(base, 'GET', `/admin/products/${p.id}`, { cookie });
  assert.match(r.text, /HTS classification[\s\S]*Classify with AI/);
  r = await req(base, 'POST', `/admin/products/${p.id}/hts/classify`, { cookie });
  assert.equal(r.status, 303); assert.match(r.location, /\?hts=1#tab-customs/);
  let pr = await db.get('products', p.id);
  assert.match(pr.customs_description, /toilet training seat/);
  assert.equal(pr.hts_original_code, '3922900000');
  const c1 = pr.hts_review.candidates;
  assert.deepEqual(c1.map((c) => [c.hts, c.total]), [['3922.20.0000', 40.9], ['3922.90.0000', 43.8], ['9503.00.0073', 37.5]]);
  assert.equal(c1[0].duty_pc, 0.593); // $1.45 × 40.9%
  assert.equal(pr.hts_review.original_rate.paid, 43.8);
  assert.ok(sent.messages[0].content[0].text.includes('3922.90.0000'), 'declared history goes to the model');
  // card + popup: recommended, comparison per pc and per import, weak cheaper code not recommended
  r = await req(base, 'GET', `/admin/products/${p.id}?hts=1`, { cookie });
  assert.match(r.text, /data-autoopen/);
  assert.match(r.text, /Recommended/);
  assert.match(r.text, /Saves \$0\.042\/pc · ≈ \$83 per import \(1,968 pcs at \$1\.45\)/);
  assert.doesNotMatch(r.text, /Cheaper but less certain/); assert.match(r.text, /9503\.00\.0073[\s\S]*hc-fit fw">weak/);
  assert.match(r.text, /hts-mail[\s\S]*chb@broker\.test/);
  // save needs the "I checked" tick
  r = await req(base, 'POST', `/admin/products/${p.id}/hts/declare`, { cookie, form: { code: '3922200000' } });
  assert.equal((await db.get('products', p.id)).hts_declare_code ?? null, null);
  r = await req(base, 'POST', `/admin/products/${p.id}/hts/declare`, { cookie, form: { code: '3922200000', checked: '1' } });
  pr = await db.get('products', p.id);
  assert.equal(pr.hts_declare_code, '3922200000'); assert.equal(pr.hts_verified_code, '3922200000'); assert.equal(pr.hts_original_code, '3922900000'); assert.equal(pr.hts_declare_pct, 40.9);
  const ctx = await require('../src/services').getCtx(db);
  assert.equal(calc.analyzeProduct(pr, ctx).duty_source, 'HTS to declare');
  // a new 7501 that still declares the old code → alert with $ impact and a broker ask
  const CU = require('../src/customs');
  const e2 = { entry_no: 'E-2', lines: [{ ...line, no: '001', products: [{ ...line.products[0] }] }] };
  const ch = await CU.checks(db, e2);
  const dec = ch.find((x) => x.kind === 'declare');
  assert.ok(dec, 'declare alert');
  assert.match(dec.text, /declared 3922\.90\.0000 — your checked code is 3922\.20\.0000 \(\+2\.9 pts ≈ \+\$0\.042\/pc · \$82\.77 more on this entry\)/);
  assert.match(CU.brokerDraft({ ...e2, checks: ch, facts: {} }).body, /Our checked classification for this product is 3922\.20\.0000/);
  // declared the checked code → good news, not a warning
  const e3 = { entry_no: 'E-3', lines: [{ ...line, hts: '3922.20.0000', rate: 3.4, products: [{ ...line.products[0] }] }] };
  const ch3 = await CU.checks(db, e3);
  assert.ok(ch3.some((x) => x.level === 'ok' && /declared the checked code 3922\.20\.0000/.test(x.text)));
  assert.ok(!ch3.some((x) => x.kind === 'declare' || (x.kind === 'hts_prev' && x.level === 'warn')));
  // re-check rates: Section 301 goes up → reported
  ROWS2['9903.88.03'][0].general = 'The duty provided in the applicable subheading + 50%'; Duty._cache.clear();
  r = await req(base, 'POST', `/admin/products/${p.id}/hts/recheck`, { cookie });
  pr = await db.get('products', p.id);
  assert.equal(pr.hts_declare_pct, 65.9);
  // back to the original
  r = await req(base, 'POST', `/admin/products/${p.id}/hts/keep`, { cookie });
  pr = await db.get('products', p.id);
  assert.equal(pr.hts_declare_code, null); assert.equal(pr.hts_verified_code, '3922900000');
  // a 10-digit statistical line has no rate of its own: the 8-digit line's rate is used; a code not in the schedule gets no rate
  ROWS2['9401.80'] = [{ htsno: '9401.80.60', description: 'Of rubber or plastics', general: '5.3%', footnotes: [{ value: 'See 9903.88.03.' }] }, { htsno: '9401.80.60.10', description: 'For children', general: '' }];
  const HC = require('../src/hts-classify');
  const r1 = await HC.rateOf('9401806010', { originExtras: [{ code: '9903.05.31', rate: 12.5 }] });
  assert.equal(r1.base, 5.3); assert.equal(r1.found, true); assert.match(r1.official, /Of rubber or plastics › For children/);
  assert.equal(r1.total, 67.8); // 5.3 + 301 (raised to 50% above) + 12.5
  const r0 = await HC.rateOf('9403200080', {});
  assert.equal(r0.found, false); assert.equal(r0.total, null);
  // Section 301 paid on the last import but not listed for a new code → assumed, flagged
  const r2 = await HC.rateOf('9503000073', { s301: { code: '9903.88.03', rate: 25 }, lastHts: '3922.90.0000' });
  assert.equal(r2.total, 25); assert.ok(r2.extras.some((x) => x.from === 'assumed'));
  // re-run reuses the saved customs description: no photos or documents sent
  calls.length = 0;
  await req(base, 'POST', `/admin/products/${p.id}/hts/classify`, { cookie });
  assert.equal(calls[0].tool_choice.name, 'classify_product'); assert.equal(calls[1].tool_choice.name, 'verify_codes');
  const firstCall = JSON.stringify(calls[0].messages[0].content);
  assert.match(firstCall, /toilet training seat/);
  assert.ok(!/"type":"image"|"type":"document"/.test(firstCall));
  assert.match((await db.get('products', p.id)).hts_review.sources.reused ? 'reused' : '', /reused/);
  // a code with no rate cannot be saved as the code to declare
  const pr2 = await db.get('products', p.id);
  pr2.hts_review.candidates.push({ hts: '9403.20.0080', fit: 'strong', why: 'x', found: false, total: null });
  await db.update('products', { id: p.id }, { hts_review: pr2.hts_review });
  await req(base, 'POST', `/admin/products/${p.id}/hts/declare`, { cookie, form: { code: '9403200080', checked: '1' } });
  assert.equal((await db.get('products', p.id)).hts_declare_code, null);
});

test('PO page: totals row with qty, amount, CBM, cartons and weight', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Kean' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '700020', product: 'Toothbrush', qty: 5000, unit_price: 0.46, currency: 'USD', cbm: 1.01, units_per_carton: 200, carton_gw_kg: 8.5 });
  await db.insert('plan_orders', { supplier_id: s.id, po: '700020', product: 'Rattle', qty: 3520, unit_price: 1.73, currency: 'USD', cbm: 0.73, cartons: 44, gross_kg: 396 });
  await db.insert('plan_orders', { supplier_id: s.id, po: '700020', product: 'Teether', qty: 2540, unit_price: 0.94, currency: 'USD', cbm: 1.03 });
  const page = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=700020`, { cookie })).text;
  const foot = page.slice(page.indexOf('<tfoot>'), page.indexOf('</tfoot>'));
  assert.match(foot, /<b>Order total<\/b> <span class="sub">· 3 lines<\/span><\/td><td class="r">11,060<\/td>/);
  assert.match(foot, /\$10,777\.20/);
  assert.match(foot, /<td class="r">69 <span class="sub or-miss" title="1 line without cartons">\+1\?<\/span><\/td>/); // 25 + 44
  assert.match(foot, /<td class="r">2\.77<\/td>/);
  assert.match(foot, /<td class="r">608\.5 <span class="sub or-miss"/);                                      // 25 × 8.5 + 396
  assert.match(foot, /Shipping: <b>LCL<\/b>/);
  assert.match(foot, /4% of a 40' HQ/);
  assert.doesNotMatch(foot, /Chargeable|Avg/);
  assert.match(foot, /class="or-fill"/); assert.equal((require('fs').readFileSync(require('path').join(__dirname, '../public/style.css'), 'utf8').match(/\.or-bar\{/g) || []).length, 1, '.or-bar is the list filter bar; the fill bar is .or-fill');
  assert.match(foot, /1 line without packing/);
  assert.match(page, /<th class="r">Cartons<\/th><th class="r">CBM<\/th><th class="r">Gross kg<\/th><th>Container<\/th>/);
  assert.match(page, /pieces · <b class="or-kp">69 cartons<\/b>/);
  assert.match(page, /<span class="or-est" title="Calculated from the item(?:'|&#39;)s packaging: 5,000 ÷ 200 pcs\/ctn">25<\/span>/); assert.doesNotMatch(page, / calc\.</);
  assert.match(page, /class="or-add"[^>]*title="Add pcs per carton">add<\/button>/);
});

test('customs: delete an entry — duty paid goes back to the previous import, PO copies and files go', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const p = await db.insert('products', { product_name: 'Seat', duty_paid_pct: 43.8, duty_paid_at: '2026-11-21', duty_paid_entry: 'E-2' });
  const q = await db.insert('products', { product_name: 'Bowl', duty_paid_pct: 30, duty_paid_at: '2026-11-21', duty_paid_entry: 'E-2' });
  const line = (rate, pid) => ({ no: '001', hts: '3922.90.0000', rate, extras: [{ code: '9903.88.03', rate: 25 }], products: [{ product_id: pid }] });
  await db.insert('customs_entries', { entry_no: 'E-1', entry_date: '2026-10-01', status: 'saved', lines: [line(6.3, p.id)] });
  const e2 = await db.insert('customs_entries', { entry_no: 'E-2', entry_date: '2026-11-21', status: 'saved', lines: [line(18.8, p.id), { ...line(5, q.id), no: '002' }], files: [{ name: '7501.pdf', path: 'customs/x.pdf', type: 'application/pdf' }] });
  db.files.set('docs/customs/x.pdf', Buffer.from('x'));
  await db.insert('plan_files', { supplier_id: 's', name: '7501.pdf', path: 'customs/x.pdf', kind: 'Customs entry' });
  const page = (await req(base, 'GET', '/admin/logistics/customs', { cookie })).text;
  assert.match(page, /cu-del-/);
  await req(base, 'POST', `/admin/logistics/customs/${e2.id}/delete`, { cookie, form: {} });
  assert.ok(!db.tables.customs_entries.some((x) => x.id === e2.id));
  const p2 = db.tables.products.find((x) => x.id === p.id); const q2 = db.tables.products.find((x) => x.id === q.id);
  assert.equal(p2.duty_paid_pct, 31.3); assert.equal(p2.duty_paid_entry, 'E-1');   // back to the previous import
  assert.equal(q2.duty_paid_pct, null);                                             // no other import: cleared
  assert.ok(!db.tables.plan_files.some((x) => x.path === 'customs/x.pdf'));
});

test('costs & rates: compact table, one-rate dialog save with log, default star, use your quotes, delete, calculator, expired flag', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const hq = db.tables.logistics_options.find((o) => o.mode === 'FCL_40HQ');
  const lcl = db.tables.logistics_options.find((o) => o.mode === 'LCL');
  const d = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  for (const [v, n] of [[2700, 5], [2850, 12], [3100, 30], [2900, 200]]) await db.insert('freight_quotes', { box: '40HQ', pol: 'CNYTN', pod: 'LALB', ocean_usd: v, total_usd: v + 900, quoted_on: d(n), company: 'Xin Yuan', valid_until: d(-10) });
  await db.insert('freight_quotes', { box: 'LCL', pol: 'CNNGB', pod: 'LALB', ocean_usd: 400, wm: 4, quoted_on: d(3) });
  await db.update('logistics_options', { id: hq.id }, { rate_usd: 8000, valid_until: null });
  require('../src/services').invalidate('ctx');

  let r = await req(base, 'GET', '/admin/logistics', { cookie });
  assert.equal(r.status, 200);
  assert.match(r.text, /Costs &amp; rates/);
  assert.match(r.text, /median <b>\$2,850<\/b> · 3 quotes/); // the 200-day-old quote is left out
  assert.match(r.text, /rate is \+181%/);
  assert.match(r.text, /far from your quotes/);
  assert.match(r.text, /id="lr-new"/);
  assert.match(r.text, /median <b>\$100<\/b>\/W\/M · 1 quote/); // LCL: ocean / W/M

  // use your quotes → median, validity from the latest quote, logged
  r = await req(base, 'POST', `/admin/logistics/rate/${hq.id}/use-quotes`, { cookie, form: {} });
  let o = db.tables.logistics_options.find((x) => x.id === hq.id);
  assert.equal(o.rate_usd, 2850); assert.equal(o.valid_until, d(-10));
  assert.equal(o.rate_log.at(-1).from, 'quote'); assert.equal(o.rate_log.at(-1).old, 8000);

  // one-rate save: only this rate changes; default switch
  const lclBefore = lcl.rate_usd;
  r = await req(base, 'POST', `/admin/logistics/rate/${hq.id}`, { cookie, form: { name: 'China → LA/LB · 40HQ', mode: 'FCL_40HQ', origin: 'Yantian', dest: 'LA/LB', rate: '3000', fees: '1500', days: '18', valid: d(-30), min: '0', active: '1', default: '1' } });
  assert.equal(r.status, 303);
  o = db.tables.logistics_options.find((x) => x.id === hq.id);
  assert.equal(o.rate_usd, 3000); assert.equal(o.transit_days, 18); assert.equal(o.rate_log.at(-1).from, 'manual');
  assert.equal(db.tables.logistics_options.find((x) => x.id === lcl.id).rate_usd, lclBefore);
  assert.equal(db.tables.settings[0].default_logistics_option_id, hq.id);
  await req(base, 'POST', `/admin/logistics/rate/${lcl.id}/default`, { cookie, form: {} });
  assert.equal(db.tables.settings[0].default_logistics_option_id, lcl.id);

  // add + delete
  await req(base, 'POST', '/admin/logistics/rate/new', { cookie, form: { name: 'Test air', mode: 'AIR', rate: '6.5', fees: '300', active: '1' } });
  const air = db.tables.logistics_options.find((x) => x.name === 'Test air');
  assert.ok(air && air.active);
  await req(base, 'POST', `/admin/logistics/rate/${air.id}/delete`, { cookie, form: {} });
  assert.ok(!db.tables.logistics_options.some((x) => x.id === air.id));

  // calculator: one carton field
  r = await req(base, 'GET', '/admin/logistics?dims=50x35x30&gw=10.6&upc=24&qty=1000&price=3.2', { cookie });
  assert.match(r.text, /28,800 units/);

  // an expired default rate is flagged on products
  await db.update('logistics_options', { id: lcl.id }, { valid_until: '2020-01-01' });
  require('../src/services').invalidate('ctx');
  const ctx = await require('../src/services').getCtx(db);
  const a = calc.analyzeProduct({ id: 'x', units_per_carton: 24, carton_l_cm: 50, carton_w_cm: 35, carton_h_cm: 30, carton_gw_kg: 10, unit_price: 3, currency: 'USD', moq: 500 }, ctx);
  assert.ok(a.issues.some((i) => /expired 2020-01-01/.test(i)), a.issues.join('|'));
});

test('record documents: AI reads each upload, 7501 → customs entry, found values applied, cross-checks, change type, re-read, dismiss', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch; const calls = [];
  const docs = {
    'TELEX RELEASE - SNAL2610035B.pdf': { doc_type: 'telex_release', hbl_no: 'SNAL2610035B', mbl_no: 'ONEYSZPGX1565502', carrier: 'ONE', vessel: 'ONE FORWARD', voyage: '011E', pol: 'Yantian', pod: 'Long Beach', release_date: '2026-11-18', summary: 'Telex release' },
    'INV-8812.pdf': { doc_type: 'invoice', doc_no: 'INV-8812', hbl_no: 'SNAL2610035B', ocean_usd: 2150, charges: [{ name: 'THC', usd: 210 }, { name: 'Doc fee', usd: 75 }, { name: 'ISF', usd: 125 }], ata: '2026-11-20', summary: 'Freight invoice' },
    '7501.pdf': { doc_type: 'customs_entry', summary: '7501' },
  };
  const entry = { is_entry_summary: true, entry_no: '9T2-0090981-5', entry_date: '2026-11-21', hbls: ['RSLC SNAL2610035A', 'RSLC SNAL2610035B'], entered_value: 18729, duty: 3234.43, mpf: 64.88, hmf: 23.41, total: 3322.72, pos: ['PO#310002'],
    lines: [{ line_no: '001', description: 'Toys', hts: '9503.00.0073', rate: 'FREE', duty: 3234.43, extras: [], qty: 100, qty_unit: 'NO', value: 18729, product_codes: [] }] };
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('api.anthropic.com')) {
      const b = JSON.parse(opts.body); const name = b.tool_choice.name; calls.push(name);
      let input = {};
      if (name === 'read_shipping_document') { const fn = /File name: ([^\n]+?)\. Read/.exec(b.messages[0].content.at(-1).text)[1]; input = docs[fn]; }
      else if (name === 'record_customs_entry') input = entry;
      else if (name === 'review_hts') input = { lines: [] };
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name, input }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const k = await db.insert('suppliers', { name: 'Kean' });
  await db.insert('plan_orders', { supplier_id: k.id, po: '310002', product: 'Toy', qty: 100, port: 'CNYTN', shipped: false });
  await req(base, 'POST', '/admin/orders/shipments/records/new', { cookie, form: { name: 'YN0009', atd: '2026-11-04', ata: '2026-11-21' } });
  const c = db.tables.plan_containers.find((x) => x.record_only);
  const fd = new FormData();
  for (const n of Object.keys(docs)) fd.append('file', new Blob([Buffer.from('%PDF-1.4 x')], { type: 'application/pdf' }), n);
  fd.append('ai', '1');
  let r = await fetch(`${base}/admin/orders/shipments/${c.id}/record/files`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
  assert.equal(r.status, 303);
  let rec = db.tables.plan_containers.find((x) => x.id === c.id).record;
  assert.deepEqual(rec.files.map((x) => x.ai.type), ['telex_release', 'invoice', 'customs_entry']);
  const e = db.tables.customs_entries.find((x) => x.entry_no === '9T2-0090981-5');
  assert.ok(e && e.status === 'pending' && e.container_id === c.id); assert.equal(rec.files[2].ai.entry_id, e.id);

  let page = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(page, /Found in documents/);
  assert.match(page, /HBL SNAL2610035B · MBL ONEYSZPGX1565502/);
  assert.match(page, /freight \$2,560\.00 \(incl\. 3 charges\)/);   // local charges count as freight
  assert.match(page, /Several house B\/Ls/);
  assert.match(page, /review in Customs/);
  // the arrival date on the invoice differs from the record → not ticked
  assert.match(page, /value="ata"\s+aria-label="Apply Arrived">/);
  assert.match(page, /value="freight" checked/);

  // apply: freight, duty, fees, entry no, POs, HBL; not the differing arrival date
  r = await req(base, 'POST', `/admin/orders/shipments/${c.id}/record/apply`, { cookie, form: { k: 'freight,duty,fees,entry_no,pos,hbl_no', mark_shipped: '1' } });
  const after = db.tables.plan_containers.find((x) => x.id === c.id);
  rec = after.record;
  assert.equal(rec.freight, 2560); assert.equal(rec.duty, 3234.43); assert.equal(rec.fees, 88.29); assert.equal(rec.entry_no, '9T2-0090981-5');
  assert.deepEqual(rec.pos.map((p) => p.po), ['310002']); assert.equal(after.fwd.hbl_no, 'SNAL2610035B'); assert.equal(after.fwd.ata, '2026-11-21');
  assert.equal(rec.src.freight, 'INV-8812.pdf');
  assert.ok(db.tables.plan_orders.every((l) => l.shipped));
  page = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(page, /rd-src[^>]*>INV-8812</);

  // a forwarder-update file shows as a row too, with its type and facts from the update
  await db.insert('fwd_updates', { container_id: c.id, status: 'accepted', facts: { doc_type: 'arrival_notice', hbl_no: 'NBAF2610333A', vessel: 'EVER FRANK', voyage: '1245E', atd: '2026-11-12' }, files: [{ name: 'HBL-NBAF2610333A.pdf', type: 'application/pdf', path: 'fwd/x.pdf' }] });
  page = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(page, /HBL-NBAF2610333A\.pdf<\/a><span class="rd-t">Arrival notice<\/span><span class="rd-t rd-fwd">from forwarder/);
  assert.match(page, /HBL NBAF2610333A · EVER FRANK 1245E · sailed Nov 12/);
  assert.match(page, /4 files · AI read 3 · 1 from forwarder/);
  // an arrival notice's ETA that has passed is offered as the arrival date; "V.1245E" = "1245E"
  const RD = require('../src/record-docs');
  const c2 = { record: { files: [{ name: 'AN.pdf', ai: { type: 'arrival_notice', label: 'Arrival notice', facts: { eta: '2026-11-01', voyage: '1245E', charges: [], pos: [] } } }] }, fwd: { atd: '2026-10-12', voyage: 'V.1245E' } };
  const s2 = RD.suggest(c2, []).items;
  assert.deepEqual(s2.map((x) => [x.key, x.value, x.differs]), [['ata', '2026-11-01', false]]);
  assert.match(RD.factsLine(c2.record.files[0].ai), /ETA Nov 1/);
  const c3 = { record: { files: [{ name: 'AN.pdf', ai: { type: 'arrival_notice', label: 'Arrival notice', facts: { eta: '2099-01-05', charges: [], pos: [] } } }] }, fwd: {} };
  assert.deepEqual(RD.suggest(c3, []).items.map((x) => x.key), ['eta']);
  // dismiss what's left; change a type; re-read uses the AI again but keeps the same customs entry
  await req(base, 'POST', `/admin/orders/shipments/${c.id}/record/dismiss`, { cookie, form: {} });
  page = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.doesNotMatch(page, /to apply/);
  await req(base, 'POST', `/admin/orders/shipments/${c.id}/record/files/0/type`, { cookie, form: { type: 'bill_of_lading' } });
  assert.equal(db.tables.plan_containers.find((x) => x.id === c.id).record.files[0].ai.label, 'Bill of lading');
  const n = calls.length;
  await req(base, 'POST', `/admin/orders/shipments/${c.id}/record/files/2/read`, { cookie, form: {} });
  assert.equal(calls.length, n + 1);   // read only — no second customs entry
  assert.equal(db.tables.customs_entries.filter((x) => x.entry_no === '9T2-0090981-5').length, 1);
});

test('weekly payments email: overdue + due this week, grouped by supplier, tables; nothing to send → null', () => {
  const PM = require('../src/payments');
  const r = (id, supplier, po, due, left, extra = {}) => ({ id, supplier, supplier_id: 's-' + supplier, po, describe: 'Balance 70%', due, fixed: true, left, status: 'due', ...extra });
  const rows = [r(1, 'Level 10 Fashion', '310002', '2026-10-01', 4762.75), r(2, 'MGTT', '400002', '2026-10-12', 24062.4), r(3, 'MGTT', '400001', '2026-11-16', 3859.2),
    r(4, 'Huanger', '800019', '2026-11-23', 2914.33), r(5, 'Paid Co', '1', '2026-11-01', 0, { status: 'paid' }), r(6, 'Later', '2', '2026-12-30', 999)];
  const m = PM.weeklyDigest(rows, '2026-11-20', 'https://x');
  assert.match(m.subject, /\$32,684\.35 overdue · \$2,914\.33 due this week/);
  assert.match(m.html, /Supplier payments this week/);
  assert.match(m.html, /MGTT<span[^>]*> · 2 payments · \$27,921\.60/);  // grouped by supplier with subtotal
  assert.match(m.html, /50 days late/);
  assert.match(m.html, /3 · oldest 50 days/);
  assert.doesNotMatch(m.html, /Later|Paid Co/);
  assert.match(m.text, /OVERDUE — \$32,684\.35/);
  assert.equal(PM.weeklyDigest([rows[5]], '2026-11-20'), null);
  const tg = PM.weeklyTelegram(rows, '2026-11-20');
  assert.match(tg, /Overdue <b>\$32,684\.35<\/b> \(3\)/);
  assert.match(tg, /<b>MGTT<\/b> · \$27,921\.60\n  PO 400002 · \$24,062\.40 · 39d late/);
  assert.match(tg, /Due this week<\/b>\n<b>Huanger<\/b>\n  PO 800019 · \$2,914\.33 · Nov 23/);
  assert.equal(PM.weeklyTelegram([rows[5]], '2026-11-20'), null);
});

test('freight costs: offers read from PDF / email, all-in compare with estimates, choose, charges catalog, actual invoices, overview', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch;
  const affinity = { company: 'Affinity Shipping (USA), Inc.', ref: 'REF261120-01', quoted_on: '2026-11-20', valid_until: '2099-11-30', pol: 'Ningbo', pod: 'Los Angeles', box: '40HQ', ocean_usd: 6200, carrier: 'Various', delivery_to: '15041 Bake Parkway Suite K, Irvine, CA 92618',
    charges: [{ name: 'Documentation', amount: 75, unit: 'bl', when: 'always' }, { name: 'Pier Pass', amount: 81.26, unit: 'container', when: 'always' }, { name: 'Clean Truck Fee', amount: 20, unit: 'container', when: 'always' },
      { name: 'ISF', amount: 35, unit: 'entry', when: 'always' }, { name: 'Customs Entry', amount: 85, unit: 'entry', when: 'always', note: 'first 5 lines incl.' }, { name: 'CPSC Fee', amount: 35, unit: 'line', when: 'always' },
      { name: 'Drayage', amount: 650, unit: 'container', when: 'always' }, { name: 'Fuel Surcharge', amount: 20, unit: 'pct_drayage', when: 'always' }, { name: 'Chassis', amount: 55, unit: 'day', min: 2, when: 'always' },
      { name: 'Prepull', amount: 135, unit: 'container', when: 'if_needed' }, { name: 'Chassis Split', amount: 100, unit: 'each', when: 'if_needed' }, { name: 'Driver Detention', amount: 85, unit: 'hour', free: 2, when: 'if_needed' }, { name: 'Drop Fee', amount: 400, unit: 'container', when: 'if_needed' }],
    notes: 'Rate for reference only, subject to space' };
  const fwdB = { company: 'Pacific Link Logistics', box: '40HQ', pol: 'Ningbo', ocean_usd: 5850, carrier: 'ONE', etd: '2099-12-04', eta: '2099-12-18', transit_days: 13, cutoff: '2099-12-01',
    charges: [{ name: 'Pre-pull', amount: 150, unit: 'container', when: 'if_needed' }, { name: 'ISF', amount: 50, unit: 'entry', when: 'always' }, { name: 'Customs clearance', amount: 125, unit: 'entry', when: 'always' }, { name: 'CPSC', unit: 'line', when: 'at_cost' }, { name: 'Documentation', amount: 75, unit: 'bl', when: 'always' }] };
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('api.anthropic.com')) {
      const b = JSON.parse(opts.body); const name = b.tool_choice?.name; const txt = JSON.stringify(b.messages);
      let input = {};
      if (name === 'read_freight_offer') input = /Carrier: ONE/.test(txt) ? fwdB : affinity;
      else if (name === 'read_shipping_document') input = { doc_type: 'invoice', issuer: 'Affinity Shipping', doc_no: 'AF-7781', ocean_usd: 6100, charges: [{ name: 'Documentation', usd: 75 }, { name: 'Chassis usage 4 days', usd: 220 }, { name: 'Pre-pull', usd: 135 }, { name: 'Yard storage', usd: 110 }, { name: 'Weird fee', usd: 12 }], summary: 'invoice' };
      else if (name === 'charge_note') input = { note: 'Trailer frame for the container. Per day.', aliases: ['chassis rental'] };
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name, input }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'planned' });
  const s = await db.insert('suppliers', { name: 'Kean' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '900001', product: 'Seat', qty: 1000, cbm: 68.4, ready_date: '2099-11-29', container_id: c.id });

  // the charge list is created on first view, with internal notes
  let r = await req(base, 'GET', '/admin/logistics/freight?tab=charges', { cookie });
  assert.equal(r.status, 200);
  assert.ok(db.tables.charge_types.length >= 18);
  assert.match(r.text, /Chassis[\s\S]*min 2/);

  // offers: a PDF and a pasted email
  const fd = new FormData(); fd.append('file', new Blob([Buffer.from('%PDF-1.4 x')], { type: 'application/pdf' }), 'LULYBOO_OCEAN_FREIGHT.pdf'); fd.append('c', c.id); fd.append('box', '40HQ');
  r = await fetch(`${base}/admin/logistics/freight/offers`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
  assert.equal(r.status, 303);
  await req(base, 'POST', '/admin/logistics/freight/offers', { cookie, form: { text: 'Carrier: ONE - $5850 ETD Dec 4 ETA Dec 18', c: c.id, box: '40HQ' } });
  const offers = db.tables.freight_quotes;
  assert.equal(offers.length, 2);
  const A = offers.find((o) => /Affinity/.test(o.company)); const B = offers.find((o) => /Pacific/.test(o.company));
  assert.equal(A.pol, 'CNNGB'); assert.equal(A.source, 'pdf'); assert.equal((A.files || []).length, 1); assert.equal(B.source, 'email');

  // all-in: Affinity fully quoted; Pacific's missing charges estimated from your typical
  const FC = require('../src/freight-costs');
  const types = db.tables.charge_types.sort((a, b) => a.sort - b.sort);
  const typ = FC.typicals(types, offers, []);
  const aA = FC.allIn(A, types, typ, { lines: 3 }); const aB = FC.allIn(B, types, typ, { lines: 3 });
  assert.equal(aA.total, 7491.26);   // 6200 + 75 + 35 + 85 + 105 + 81.26 + 20 + 650 + 130 + 110
  assert.deepEqual(aA.missing, []);
  assert.equal(aB.total, 7196.26);   // 5850 + 75 + 50 + 125 + 105 est + 81.26 est + 20 est + 650 est + 130 est + 110 est
  assert.deepEqual(aB.missing.sort(), ['CPSC fee', 'Chassis', 'Clean Truck Fee', 'Drayage', 'Fuel surcharge', 'Pier Pass (TMF)'].sort());

  let page = (await req(base, 'GET', `/admin/logistics/freight?c=${c.id}`, { cookie })).text;
  assert.match(page, /Compare offers/);
  assert.match(page, /\$7,196\.26/); assert.match(page, /\$7,491\.26/);
  assert.match(page, /Pacific Link Logistics<\/b> <span class="lr-c ok">best all-in/);
  assert.match(page, /is \$295 cheaper all-in<\/b> with a dated sailing \(ONE, Dec 4 → Dec 18\)/);
  assert.match(page, /2 days after ready ✓/);
  assert.match(page, /Ask for 6 missing/);
  assert.match(page, /fc-mail-[^"]+" class="rp-modal hc-dlg" data-mail/);

  // choose Pacific for this container
  await req(base, 'POST', `/admin/logistics/freight/offers/${B.id}/choose`, { cookie, form: { c: c.id } });
  assert.ok(db.tables.freight_quotes.find((o) => o.id === B.id).chosen);
  page = (await req(base, 'GET', `/admin/logistics/freight?c=${c.id}`, { cookie })).text;
  assert.match(page, /Quoted Nov 20 · <span class="">valid to Nov 30/);
  assert.match(page, /Unchoose/);
  await req(base, 'POST', `/admin/logistics/freight/offers/${B.id}/unchoose`, { cookie, form: { c: c.id } });
  assert.ok(!db.tables.freight_quotes.find((o) => o.id === B.id).chosen);
  // hide → listed under "Hidden" with "show" → back
  await req(base, 'POST', `/admin/logistics/freight/offers/${A.id}/exclude`, { cookie, form: { c: c.id } });
  page = (await req(base, 'GET', `/admin/logistics/freight?c=${c.id}`, { cookie })).text;
  assert.match(page, /Hidden:<\/span>[\s\S]*Affinity Shipping \(USA\), Inc\. · Nov 20 · \$6,200/);
  await req(base, 'POST', `/admin/logistics/freight/offers/${A.id}/include`, { cookie, form: { c: c.id } });
  assert.ok(!db.tables.freight_quotes.find((o) => o.id === A.id).excluded);
  // delete a quote line on the Quotes list (files go too); an RFQ reply goes from Load containers as well
  const extra = await db.insert('freight_quotes', { company: 'Old quote', quoted_on: '2026-10-01', pol: 'CNNGB', pod: 'LALB', box: '40HQ', ocean_usd: 6000 });
  const pq = await db.insert('plan_quotes', { container_id: c.id, company: 'RFQ Co', code: 'LBQ-ABCDE', status: 'replied', ocean_usd: 5900, total_usd: 7000, replied_at: '2026-11-18T10:00:00Z' });
  let rq = (await req(base, 'GET', '/admin/logistics/rates?lane=CNNGB>LALB&box=40HQ', { cookie })).text;
  assert.match(rq, /rh-del-/);
  const rfqRow = db.tables.freight_quotes.find((x) => x.quote_id === pq.id);
  assert.ok(rfqRow);
  await req(base, 'POST', `/admin/logistics/rates/${extra.id}/delete`, { cookie, form: {} });
  await req(base, 'POST', `/admin/logistics/rates/${rfqRow.id}/delete`, { cookie, form: {} });
  assert.ok(!db.tables.freight_quotes.some((x) => x.id === extra.id || x.id === rfqRow.id));
  assert.ok(!db.tables.plan_quotes.some((x) => x.id === pq.id));
  await req(base, 'GET', '/admin/logistics/rates', { cookie });
  assert.ok(!db.tables.freight_quotes.some((x) => x.quote_id === pq.id), 'not copied back');
  await req(base, 'POST', `/admin/logistics/freight/offers/${B.id}/choose`, { cookie, form: { c: c.id } });

  // charges: edit, AI note, add a new one
  const ch = types.find((x) => x.code === 'chassis');
  await req(base, 'POST', `/admin/logistics/freight/charges/${ch.id}/note`, { cookie, form: {} });
  assert.match(db.tables.charge_types.find((x) => x.id === ch.id).note, /Trailer frame/);
  await req(base, 'POST', '/admin/logistics/freight/charges/new', { cookie, form: { name: 'Weird fee', grp: 'extra', unit: 'container', when: 'if_needed', aliases: 'weird fee' } });
  assert.ok(db.tables.charge_types.some((x) => x.name === 'Weird fee'));
  // hover explanation: a charge without a note gets one from AI on first hover, saved for next time
  const wf = db.tables.charge_types.find((x) => x.name === 'Weird fee');
  const ex = await (await fetch(`${base}/admin/logistics/freight/charges/${wf.id}/explain`, { method: 'POST', headers: { cookie } })).json();
  assert.equal(ex.saved, true); assert.match(db.tables.charge_types.find((x) => x.id === wf.id).note, /Trailer frame/);
  const ex2 = await (await fetch(`${base}/admin/logistics/freight/charges/${wf.id}/explain`, { method: 'POST', headers: { cookie } })).json();
  assert.equal(ex2.ai, undefined); // saved note, no second AI call
  page = (await req(base, 'GET', `/admin/logistics/freight?c=${c.id}`, { cookie })).text;
  assert.match(page, /class="fc-tip" tabindex="0" data-fc-tip="[^"]+"\s*>Documentation<span class="fc-tip-box" hidden><b>Documentation<\/b>[\s\S]*?bill of lading/);

  // an actual invoice: lines matched to charges, extras counted
  const fd2 = new FormData(); fd2.append('file', new Blob([Buffer.from('%PDF-1.4 y')], { type: 'application/pdf' }), 'AF-7781.pdf'); fd2.append('c', c.id);
  r = await fetch(`${base}/admin/logistics/freight/actuals`, { method: 'POST', headers: { cookie }, body: fd2, redirect: 'manual' });
  assert.equal(db.tables.freight_actuals.length, 1);
  const acts = await FC.actuals(db, db.tables.charge_types);
  assert.deepEqual(acts[0].lines.map((l) => l.type || (l.ocean ? 'ocean' : null)), ['ocean', 'docs', 'chassis', 'prepull', 'storage', db.tables.charge_types.find((x) => x.name === 'Weird fee').code]);
  page = (await req(base, 'GET', '/admin/logistics/freight?tab=actuals', { cookie })).text;
  assert.match(page, /Affinity Shipping · Invoice AF-7781/); assert.match(page, /\$6,652\.00/);
  // file previews may be shown inside the page (same origin), like the other document links
  for (const u of [`/admin/logistics/freight/offers/${A.id}/files/0?inline=1`, `/admin/logistics/freight/actuals/${db.tables.freight_actuals[0].id}/files/0?inline=1`]) {
    const fr = await fetch(base + u, { headers: { cookie } });
    assert.equal(fr.status, 200, u); assert.equal(fr.headers.get('x-frame-options'), 'SAMEORIGIN'); assert.match(fr.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  }
  assert.match(page, /actuals\/[^/]+\/files\/0\?inline=1/);

  // overview renders charts and the forwarder table
  page = (await req(base, 'GET', '/admin/logistics/freight?tab=overview', { cookie })).text;
  assert.match(page, /<svg viewBox/); assert.match(page, /Pacific Link Logistics/); assert.match(page, /Extras, last 6 months/);
  // the Logistics tab and the RFQ carry the delivery address
  assert.match(page, /href="\/admin\/logistics\/freight" class="lg-tab is-on"/);
  const Q = require('../src/quotes');
  assert.match(Q.rfqText({ container: c, box: { name: "40' HQ" }, lines: [], sups: {}, deliverTo: '15041 Bake Parkway' }).body, /Final delivery: +15041 Bake Parkway — please quote drayage/);
  // a quote forwarded to quotes@… (no LBQ code) becomes an offer, matched to the forwarder by the original sender
  await db.insert('forwarders', { company: 'Pacific Link Logistics', email: 'ops@pacificlink.test' });
  const prevKey = process.env.MAILGUN_SIGNING_KEY; process.env.MAILGUN_SIGNING_KEY = 'mg-key';
  t.after(() => { if (prevKey === undefined) delete process.env.MAILGUN_SIGNING_KEY; else process.env.MAILGUN_SIGNING_KEY = prevKey; });
  const ts = String(Math.floor(Date.now() / 1000)); const token = 'tok' + Math.random();
  const before = db.tables.freight_quotes.length;
  const out = await (await fetch(`${base}/hooks/mailgun-inbound`, { method: 'POST', body: new URLSearchParams({ timestamp: ts, token, signature: require('node:crypto').createHmac('sha256', 'mg-key').update(ts + token).digest('hex'),
    recipient: 'quotes@in.lulyboo.space', from: 'Marsel <marsel@lulyboo.com>', subject: 'Fwd: Ningbo to LA quote', 'body-plain': '---------- Forwarded message ---------\nFrom: Ops <ops@pacificlink.test>\nCarrier: ONE - $5850 ETD Dec 4 ETA Dec 18', 'Message-Id': '<q1@x>' }) })).json();
  assert.equal(out.offer, true);
  assert.equal(db.tables.freight_quotes.length, before + 1);
  const em = db.tables.freight_quotes.at(-1);
  assert.equal(em.company, 'Pacific Link Logistics'); assert.ok(em.forwarder_id); assert.equal(em.source, 'email'); assert.equal(em.ocean_usd, 5850);
});

test('PO totals check: repeated SKUs are added up, read vs printed totals, PO page match / mismatch, re-read, merge keeps quantity', async (t) => {
  const PL = require('../src/planning');
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch;
  const L = (n, sku, name, qty, p, a) => ({ po: 'PO900020', line_no: n, sku, product: `${sku} - ${name}`, qty, unit_price: p, amount: a, currency: 'USD', ready_date: '2026-11-25', port: 'Yantian' });
  const full = [L(1, 'FRTS 001', 'Flower rattle & teether set of 2', 3520, 1.73, 6089.6), L(2, 'FRTS 001', 'Flower rattle & teether set of 2', 3500, 1.73, 6055), L(3, 'CITG 001', 'Infant Toothbrush - Cactus - Green', 5000, 0.46, 2300),
    L(4, 'FRT 001', 'Flower rattle & teether', 2540, 0.94, 2387.6), L(5, 'FRT 001', 'Flower rattle & teether', 2500, 0.94, 2350), L(6, 'CITB 001', 'Infant Toothbrush - Cactus - Blue', 5000, 0.46, 2300),
    L(7, 'CITG 001', 'Infant Toothbrush - Cactus - Green', 5000, 0.46, 2300), L(8, 'CITP 001', 'Infant Toothbrush - Cactus - Pink', 5000, 0.46, 2300)];
  const totals = { total_qty: 32060, total_amount: 26082.2, currency: 'USD', line_count: 8 };
  let answer = { supplier_name: 'Kean', document_type: 'PO', document_totals: totals, orders: full };
  global.fetch = async (url, opts = {}) => (String(url).includes('api.anthropic.com') ? new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_orders', input: answer }] }), { status: 200 }) : realFetch(url, opts));
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const k = await db.insert('suppliers', { name: 'Kean' });
  const unesc = (v) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const formOf = (h) => { const f = {}; for (const m of h.matchAll(/<input(?: type="(?:hidden|checkbox|date)")? name="([^"]+)" value="([^"]*)"([^>]*)>/g)) { if (/type="checkbox"/.test(m[0]) && !/checked/.test(m[3])) continue; f[m[1]] = unesc(m[2]); } return f; };
  const review = async () => { const fd = new FormData(); fd.append('supplier_id', k.id); fd.append('file', new Blob([Buffer.from('%PDF-1.4 po')], { type: 'application/pdf' }), 'PO900020_Kean_Signed.pdf'); return (await fetch(`${base}/admin/logistics/planning/import`, { method: 'POST', body: fd, headers: { cookie } })).text(); };

  // 1. review: 8 printed lines → 5 products, totals match
  let rev = await review();
  assert.match(rev, /32,060 pcs <i aria-label="matches">✓<\/i>/);
  assert.match(rev, /\$26,082\.20 <i aria-label="matches">✓<\/i>/);
  assert.match(rev, /8 lines → 5 products/); assert.match(rev, /3 repeated SKUs combined/);
  assert.match(rev, /3,520 \+ 3,500/); assert.match(rev, /2 PO lines combined/);
  assert.match(rev, /Save checked lines/); assert.doesNotMatch(rev, /pk-ban/);
  const save = await req(base, 'POST', '/admin/logistics/planning/save', { cookie, form: formOf(rev) });
  assert.ok([302, 303].includes(save.status));
  const ls = () => db.tables.plan_orders.filter((o) => o.supplier_id === k.id);
  assert.equal(ls().length, 5);
  assert.equal(ls().find((o) => o.sku === 'CITG 001').qty, 10000); assert.equal(ls().find((o) => o.sku === 'FRTS 001').qty, 7020);
  assert.equal(ls().reduce((a, o) => a + o.qty, 0), 32060);
  assert.equal(db.tables.po_checks.length, 1); assert.equal(db.tables.po_checks[0].total_qty, 32060); assert.equal(db.tables.po_checks[0].po, '900020');
  const view = () => req(base, 'GET', `/admin/orders/view?supplier=${k.id}&po=900020`, { cookie }).then((r) => r.text);
  assert.match(await view(), /✓ Matches PO 900020 · 32,060 pcs · \$26,082\.20/);

  // 2. a line goes missing in the portal: PO page says what, list shows ⚠
  const citg = ls().find((o) => o.sku === 'CITG 001'); await db.update('plan_orders', { id: citg.id }, { qty: 5000 });
  let v = await view();
  assert.match(v, /⚠ PO 900020 says 32,060 pcs · \$26,082\.20 — 5,000 pcs \/ \$2,300\.00 not in the portal/);
  assert.match(v, /CITG 001 −5,000/); assert.match(v, /action="\/admin\/logistics\/planning\/po-recheck"/);
  assert.match((await req(base, 'GET', '/admin/orders', { cookie })).text, /class="or-pkw"[^>]*title="Doesn&#39;t match the PO: it says 32,060 pcs/);

  // 3. re-read the stored PO file fixes it
  const f = db.tables.plan_files.find((x) => x.name === 'PO900020_Kean_Signed.pdf'); assert.ok(f);
  const rr = await req(base, 'POST', '/admin/logistics/planning/po-recheck', { cookie, form: { supplier_id: k.id, po: '900020' } });
  assert.ok([302, 303].includes(rr.status));
  assert.equal(ls().find((o) => o.sku === 'CITG 001').qty, 10000);
  assert.match(await view(), /✓ Matches PO 900020/);

  // 4. a short read is flagged before saving
  answer = { ...answer, orders: full.filter((o) => o.line_no !== 7) };
  rev = await review();
  assert.match(rev, /class="pk-ban"/); assert.match(rev, /AI read 27,060 pcs · \$23,782\.20 — the PO says 32,060 pcs · \$26,082\.20/);
  assert.match(rev, /5,000 pcs missing/); assert.match(rev, /7 of 8 printed lines read/); assert.match(rev, /Save anyway/);
  // a misread line (qty × cost ≠ printed amount) is pointed at
  answer = { ...answer, orders: full.map((o) => (o.line_no === 4 ? { ...o, qty: 2500 } : o)) };
  rev = await review();
  assert.match(rev, /No\. 4: 2,500 × 0\.94 = \$2,350\.00, printed \$2,387\.60/);

  // 5. merge duplicates: two lines from one document are added up, a re-import duplicate keeps the newest
  const s2 = await db.insert('suppliers', { name: 'Other' });
  await db.insert('plan_orders', { supplier_id: s2.id, po: '1', product: 'Cup', sku: 'C1', qty: 100, batch: 'doc-a', created_at: '2026-01-01' });
  await db.insert('plan_orders', { supplier_id: s2.id, po: '1', product: 'Cup', sku: 'C1', qty: 50, batch: 'doc-a', created_at: '2026-01-01' });
  await db.insert('plan_orders', { supplier_id: s2.id, po: '2', product: 'Cup', sku: 'C1', qty: 100, batch: 'doc-a', created_at: '2026-01-01' });
  await db.insert('plan_orders', { supplier_id: s2.id, po: 'PO2', product: 'Cup', sku: 'C1', qty: 120, batch: 'doc-b', created_at: '2026-02-01' });
  await PL.mergeDuplicates(db, s2.id);
  const o2 = db.tables.plan_orders.filter((o) => o.supplier_id === s2.id);
  assert.equal(o2.find((o) => o.po === '1').qty, 150); assert.equal(o2.filter((o) => PL.normPo(o.po) === '2').length, 1); assert.equal(o2.find((o) => PL.normPo(o.po) === '2').qty, 120);
});

test('Purchase orders list: a partly shipped PO says which lines sailed and in which container', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const g = await db.insert('suppliers', { name: 'Guangzhou Yuanyi' });
  const c = await db.insert('plan_containers', { box: '20GP', port: 'CNYTN', status: 'shipped', fwd: { container_no: 'ZCSU7687624' }, created_at: '2026-11-01' });
  await db.insert('plan_orders', { supplier_id: g.id, po: '500024', product: 'Self-Feeder', qty: 12000, ready_date: '2026-11-15', port: 'CNYTN', container_id: c.id, shipped: true });
  await db.insert('plan_orders', { supplier_id: g.id, po: '500024', product: 'Nipples', qty: 12000, ready_date: '2026-11-17', port: 'CNYTN' });
  const t2 = (await req(base, 'GET', '/admin/orders?status=all', { cookie })).text;
  assert.match(t2, /<div class="or-part">1 of 2 lines shipped<\/div>/);
  assert.match(t2, /class="or-dot shipped"><\/i>Shipped · 1 of 2 lines/);
  assert.match(t2, /1 line not planned/);
});

test('Load containers: Confirm booking locks the container, its POs show Booked, unlock opens it again', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const k = await db.insert('suppliers', { name: 'Kean' });
  const c = await db.insert('plan_containers', { box: 'LCL', port: 'CNYTN', status: 'planned', created_at: '2026-11-01' });
  const c2 = await db.insert('plan_containers', { box: 'LCL', port: 'CNYTN', status: 'planned', created_at: '2026-11-02' });
  const a = await db.insert('plan_orders', { supplier_id: k.id, po: '900020', product: 'Brush', qty: 5000, cbm: 2, ready_date: '2020-01-01', port: 'CNYTN', container_id: c.id });
  const free = await db.insert('plan_orders', { supplier_id: k.id, po: '900021', product: 'Cup', qty: 100, cbm: 1, ready_date: '2020-01-01', port: 'CNYTN' });
  const B = '/admin/logistics/planning';
  const book = await req(base, 'POST', `${B}/containers/${c.id}/book`, { cookie, form: { booking: 'SZX2411587', forwarder: 'Affinity', cutoff: '2026-11-25', etd: '2026-12-02', ctns_0: '50', cbm_0: '2', kg_0: '220' } });
  assert.equal(book.status, 200, book.text);
  const cc = db.tables.plan_containers.find((x) => x.id === c.id);
  assert.equal(cc.status, 'booked'); assert.equal(cc.fwd.booking_no, 'SZX2411587'); assert.equal(cc.fwd.cfs_cutoff, '2026-11-25'); assert.equal(cc.fwd.confirmed.ctns, 50); assert.equal(cc.loading_date, '2026-11-25');
  // locked: nothing in or out, no box change, no delete
  for (const [u, f] of [[`${B}/assign`, { order: free.id, container: c.id }], [`${B}/assign`, { order: a.id, container: c2.id }], [`${B}/assign`, { order: a.id, container: '' }], [`${B}/containers/${c.id}`, { box: '20GP' }], [`${B}/containers/${c.id}/delete`, {}]]) {
    const r = await req(base, 'POST', u, { cookie, form: f }); assert.equal(r.status, 400, u); assert.match(r.text, /booked and locked/);
  }
  assert.equal(db.tables.plan_orders.find((x) => x.id === a.id).container_id, c.id);
  // PO page "move" is refused too
  await req(base, 'POST', `${B}/line/${a.id}/move`, { cookie, form: { container_id: 'none' } });
  assert.equal(db.tables.plan_orders.find((x) => x.id === a.id).container_id, c.id);
  // Purchase orders: Booked tab, not Late / Open
  const list = (await req(base, 'GET', '/admin/orders?status=booked', { cookie })).text;
  assert.match(list, />Booked <span class="or-n">1<\/span>/); assert.match(list, /href="\/admin\/orders\/view\?supplier=[^"]+&amp;po=900020"/);
  assert.match(list, />Late <span class="or-n">1<\/span>/);   // only 900021
  assert.match(list, /Booked · CFS Nov 25 · sails ~Dec 2/);
  // unlock: back to planning, the confirmation stays
  const un = await req(base, 'POST', `${B}/containers/${c.id}/unlock`, { cookie, form: {} });
  assert.equal(un.status, 200); assert.equal(db.tables.plan_containers.find((x) => x.id === c.id).status, 'planned');
  assert.equal(db.tables.plan_containers.find((x) => x.id === c.id).fwd.confirmed.ctns, 50);
  assert.equal((await req(base, 'POST', `${B}/assign`, { cookie, form: { order: free.id, container: c.id } })).status, 200);
  // forwarder picked from the list, or typed via "Other…"; the list includes names from earlier bookings
  await req(base, 'POST', `${B}/containers/${c.id}/book`, { cookie, form: { forwarder: '_other', forwarder_other: 'Panda Logistics', ctns_0: '50' } });
  assert.equal(db.tables.plan_containers.find((x) => x.id === c.id).fwd.forwarder, 'Panda Logistics');
  await db.insert('forwarders', { company: 'Affinity Logistics' });
  const pg = (await req(base, 'GET', `${B}/load?port=CNYTN`, { cookie })).text;
  assert.match(pg, /&quot;forwarders&quot;:\[&quot;Affinity Logistics&quot;\]/, 'only the Forwarders list — not names typed on earlier bookings');
  // spellings of one company show once; a typed spelling saves as the list's forwarder
  await db.insert('forwarders', { company: 'Affinity Shipping (USA) Inc' }); await db.insert('forwarders', { company: 'Affinity Shipping (USA), Inc.' }); await db.insert('forwarders', { company: 'Panda' });
  const pg2 = (await req(base, 'GET', `${B}/load?port=CNYTN`, { cookie })).text;
  assert.match(pg2, /&quot;forwarders&quot;:\[&quot;Affinity Logistics&quot;,&quot;Affinity Shipping \(USA\) Inc&quot;,&quot;Panda&quot;\]/);
  await req(base, 'POST', `${B}/containers/${c.id}/book`, { cookie, form: { forwarder: '_other', forwarder_other: 'Panda Logistics Co.,Ltd', ctns_0: '50' } });
  const pf = db.tables.plan_containers.find((x) => x.id === c.id).fwd; assert.equal(pf.forwarder, 'Panda'); assert.equal(pf.forwarder_id, db.tables.forwarders.find((x) => x.company === 'Panda').id);
});

test('Inspections: new PO alert → request with requirements file → confirmations (inspector + supplier) → report read by AI on each PO → decision → invoice in Accountant view', async (t) => {
  const IN = require('../src/inspections');
  const PL = require('../src/planning');
  const db = seedDb();
  const { server, base } = await startServer(db);
  process.env.RESEND_API_KEY = 're_test'; process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch; const sent = []; let ai = {};
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: `em_${sent.length}` }), { status: 200 }); }
    if (u.includes('api.anthropic.com')) return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'read_inspection_email', input: ai }] }), { status: 200 });
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const config = { publicUrl: 'http://t' };
  const today = PL.today(); const D = (n) => PL.addDays(today, n);
  const k = await db.insert('suppliers', { name: 'Shenzhen Kean', email: 'sales@kean.cn', address: 'Bao An, Shenzhen' });
  await db.insert('plan_orders', { supplier_id: k.id, po: '900020', product: 'Toothbrush', qty: 5000, units_per_carton: 100, ready_date: D(40), port: 'CNYTN' });
  await db.insert('plan_orders', { supplier_id: k.id, po: '900021', product: 'Rattle', qty: 2000, ready_date: D(42), port: 'CNYTN' });
  const co = await db.insert('inspection_companies', { name: 'QIMA', email: 'booking@qima.com', active: true });

  // 1. the hourly run creates a "to request" row per new PO, once
  assert.equal((await IN.runInspections({ db, config })).created, 2);
  assert.equal((await IN.runInspections({ db, config })).created, 0);
  const todo = db.tables.inspections.find((i) => i.pos[0] === '900020');
  assert.equal(todo.status, 'todo'); assert.equal(todo.target_date, D(37));
  const po = (await req(base, 'GET', `/admin/orders/view?supplier=${k.id}&po=900020`, { cookie })).text;
  // PO page: Inspection tile, last of the KPIs, with Schedule (date prefilled) and Not needed
  assert.match(po, /class="cp-kpi it[^"]*"[\s\S]*Not scheduled[\s\S]*inspect ~/); assert.match(po, new RegExp(`inspections/new\\?id=${todo.id}&amp;date=${D(37)}`)); assert.match(po, />Not needed</);
  assert.ok(po.lastIndexOf('class="cp-kpi') === po.indexOf('class="cp-kpi it'), 'the Inspection tile is the last tile'); assert.doesNotMatch(po, /Schedule the inspection\./);
  assert.match((await req(base, 'GET', `/admin/orders/inspections/new?supplier=${k.id}&po=900020&date=${D(30)}&type=loading`, { cookie })).text, new RegExp(`name="inspection_date" value="${D(30)}"`));
  assert.match((await req(base, 'GET', '/admin/orders/inspections?tab=todo', { cookie })).text, /To request <span class="or-n">2<\/span>/);

  { const nw = (await req(base, 'GET', `/admin/orders/inspections/new?supplier=${k.id}&po=900020`, { cookie })).text;
    assert.match(nw, /class="in-pop"[\s\S]*?Toothbrush/); assert.doesNotMatch(nw.match(/class="in-pop"[\s\S]*?<\/span><\/span><\/label>/)[0], /5,000/); }
  // 2. request: both POs, requirements file required (none yet), then sent with it
  const post = async (fields, file) => { const fd = new FormData(); for (const [a, b] of fields) fd.append(a, b); for (const fn of [].concat(file || [])) fd.append('req_file', new Blob([Buffer.from('%PDF req')], { type: 'application/pdf' }), fn); return fetch(`${base}/admin/orders/inspections/new`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' }); };
  const fields = [['id', todo.id], ['supplier_id', k.id], ['pos', '900020'], ['pos', '900021'], ['company_id', co.id], ['type', 'psi'], ['inspection_date', D(20)], ['aql', 'II · 2.5 / 4.0'], ['confirm_days', '7'], ['send', '1']];
  await db.insert('plan_files', { supplier_id: k.id, kind: 'PO', name: 'PO-900020.pdf', pos: ['900020'], path: 'po/900020.pdf', content_type: 'application/pdf' }); db.files.set('docs/po/900020.pdf', Buffer.from('%PDF po'));
  { // review before sending: the exact email, nothing saved, nothing sent
    const n0 = sent.length; const dr = async (extra) => { const fd = new FormData(); for (const [a, b] of [...fields, ...extra]) fd.append(a, b); return (await fetch(`${base}/admin/orders/inspections/draft`, { method: 'POST', body: fd, headers: { cookie } })).json(); };
    const bad = await dr([]); assert.equal(bad.ok, false); assert.match(bad.error, /requirements/);
    const ok = await dr([['req_name', 'Kean_testing_req.pdf'], ['req_name', 'Kean_spec_sheet.pdf']]); assert.ok(ok.cc.includes('marsel@lulyboo.com'), 'always copied'); assert.equal(ok.ok, true); assert.deepEqual(ok.to, ['booking@qima.com']); assert.ok(ok.cc.includes('sales@kean.cn'));
    assert.match(ok.subject, /PO 900020, 900021/); assert.match(ok.html, /Bao An, Shenzhen/); assert.match(ok.attachments[0], /Kean_testing_req\.pdf \(requirements v1\)/); assert.equal(ok.attachments.length, 2);
    assert.equal(sent.length, n0); assert.equal(db.tables.inspections.find((i) => i.id === todo.id).status, 'todo');
    assert.match((await req(base, 'GET', `/admin/orders/inspections/new?id=${todo.id}`, { cookie })).text, /data-in-review[\s\S]*data-in-dlg/);
  }
  await post(fields);
  assert.equal(db.tables.inspections.find((i) => i.id === todo.id).status, 'todo');   // refused: no requirements
  { // saved without sending: no requirements file needed yet
    const nIns = db.tables.inspections.length; const n0 = sent.length;
    const rs = await post([['supplier_id', k.id], ['pos', '900099'], ['company_id', co.id], ['type', 'psi'], ['inspection_date', D(25)], ['aql', 'II · 2.5 / 4.0'], ['confirm_days', '7'], ['send', '']]);
    assert.equal(rs.status, 303); assert.equal(db.tables.inspections.length, nIns + 1); assert.equal(sent.length, n0);
    const saved = db.tables.inspections.at(-1); assert.equal(saved.status, 'scheduled'); assert.equal(saved.req_file_id, null); assert.match(saved.log.at(-1).text, /requirements not attached yet/);
    assert.equal((await req(base, 'GET', `/admin/orders/inspections/${saved.id}`, { cookie })).status, 200);
    assert.equal((await req(base, 'GET', `/admin/orders/inspections/new?id=${saved.id}`, { cookie })).status, 200);
    assert.equal((await req(base, 'GET', '/admin/orders/inspections', { cookie })).status, 200);
  }
  const r1 = await post(fields, ['Kean_testing_req.pdf', 'Kean_spec_sheet.pdf']);
  assert.equal(r1.status, 303);
  let i = db.tables.inspections.find((x) => x.id === todo.id);
  assert.equal(i.status, 'requested'); assert.deepEqual(i.pos, ['900020', '900021']); assert.equal(i.req_version, 1);
  assert.equal(db.tables.inspections.find((x) => x.pos[0] === '900021' && x.id !== i.id).status, 'cancelled');   // replaced
  const reqMail = sent.at(-1);
  assert.deepEqual(reqMail.to, ['booking@qima.com']); assert.ok(reqMail.cc.includes('sales@kean.cn'));
  assert.match(reqMail.subject, new RegExp(`Inspection request ${i.ref} — PO 900020, 900021, Shenzhen Kean, PSI`));
  assert.ok(reqMail.attachments.some((a) => a.filename === 'Kean_testing_req.pdf')); assert.equal(reqMail.attachments.length, 2, 'both requirement files, no PO PDFs'); assert.ok(reqMail.attachments.some((a) => a.filename === 'Kean_spec_sheet.pdf')); assert.ok(reqMail.cc.includes('marsel@lulyboo.com'));
  { const v = await IN.reqVersions(db, k.id); assert.equal(v.length, 1); assert.equal(v[0].files.length, 2); }
  assert.match(reqMail.text, /Bao An, Shenzhen/); assert.match(reqMail.text, /50 cartons/);
  assert.match(reqMail.html, /Packing list<\/p>/); assert.match(reqMail.html, />SKU</); assert.match(reqMail.html, /PO 900021<\/td>/); assert.match(reqMail.html, /Total · 2 items · 2 POs/);
  assert.match(reqMail.text, /Packing list:\nPO 900020\n- — · Toothbrush · 5,000 pcs · 50 cartons/); assert.match(reqMail.text, /Total: 7,000 pcs/);
  assert.deepEqual(reqMail.reply_to, ['inspect@in.lulyboo.space']);

  // 3. confirmations: not yet (20 days out); after moving the date to 6 days out, both emails go
  assert.equal((await IN.runInspections({ db, config })).confirms, 0);
  await req(base, 'POST', `/admin/orders/inspections/${i.id}/date`, { cookie, form: { date: D(6) } });
  const n0 = sent.length;
  assert.equal((await IN.runInspections({ db, config })).confirms, 1);
  assert.equal(sent.length, n0 + 2);
  assert.match(sent[n0].subject, /Please confirm inspection/); assert.deepEqual(sent[n0].to, ['booking@qima.com']);
  assert.match(sent[n0 + 1].subject, /please confirm the date/); assert.deepEqual(sent[n0 + 1].to, ['sales@kean.cn']); assert.match(sent[n0 + 1].text, /80% packed/);
  i = db.tables.inspections.find((x) => x.id === i.id);
  assert.equal(i.inspector_confirm, 'asked'); assert.equal(i.supplier_confirm, 'asked');

  // 4. replies read by AI: supplier has an issue (new date), inspector confirms
  ai = { sender_role: 'supplier', message_type: 'date_issue', proposed_date: D(9), summary: 'Goods 70% packed — can we move?' };
  assert.equal((await IN.handleInspectionEmail({ db, config, from: 'Vivi <sales@kean.cn>', subject: `Re: Inspection ${i.ref}`, text: 'can we move?' })).matched, true);
  ai = { sender_role: 'inspection_company', message_type: 'date_confirmed', summary: 'Confirmed, inspector Li Wei' };
  await IN.handleInspectionEmail({ db, config, from: 'QIMA <ops@qima.com>', subject: `Re: Please confirm inspection ${i.ref}`, text: 'confirmed' });
  i = db.tables.inspections.find((x) => x.id === i.id);
  assert.equal(i.supplier_confirm, 'issue'); assert.equal(i.proposed_date, D(9)); assert.equal(i.inspector_confirm, 'confirmed'); assert.equal(i.status, 'scheduled');
  const det = (await req(base, 'GET', `/admin/orders/inspections/${i.id}`, { cookie })).text;
  assert.match(det, /Goods 70% packed/); assert.match(det, new RegExp(`Move to ${PL.short(D(9))}`));
  // move → both asked again
  const n1 = sent.length;
  await req(base, 'POST', `/admin/orders/inspections/${i.id}/move`, { cookie, form: { date: D(9) } });
  i = db.tables.inspections.find((x) => x.id === i.id);
  assert.equal(i.inspection_date, D(9)); assert.equal(sent.length, n1 + 2); assert.equal(i.supplier_confirm, 'asked');
  for (const side of ['inspector', 'supplier']) await req(base, 'POST', `/admin/orders/inspections/${i.id}/confirm`, { cookie, form: { side } });
  assert.equal(db.tables.inspections.find((x) => x.id === i.id).status, 'confirmed');

  // 5. report + invoice to inspect@ without the ref: found by PO number, filed on both POs
  ai = { sender_role: 'inspection_company', message_type: 'report_and_invoice', pos: ['900021'], result: 'fail', critical: 0, major: 5, limit_major: 3, minor: 6, limit_minor: 7, sampled: 200, findings: 'missing French warning label', summary: 'Failed on labels.', invoice_no: 'INV-31022', invoice_amount: 298, invoice_due: D(10),
    documents: [{ file_name: 'QIMA_RPT_88412.pdf', type: 'report' }, { file_name: 'INV-31022.pdf', type: 'invoice' }] };
  const out = await IN.handleInspectionEmail({ db, config, from: 'reports@qima.com', subject: 'Inspection report', text: 'see attached', files: [{ name: 'QIMA_RPT_88412.pdf', type: 'application/pdf', buffer: Buffer.from('%PDF report'.repeat(4000)) }, { name: 'INV-31022.pdf', type: 'application/pdf', buffer: Buffer.from('%PDF inv'.repeat(4000)) }] });
  assert.equal(out.matched, true); assert.equal(out.files, 2);
  i = db.tables.inspections.find((x) => x.id === i.id);
  assert.equal(i.status, 'report'); assert.equal(i.ai.result, 'fail'); assert.equal(i.invoice_amount, 298); assert.equal(i.invoice_no, 'INV-31022');
  const rep = db.tables.plan_files.find((f) => f.kind === 'Inspection report');
  assert.deepEqual(rep.pos, ['900020', '900021']); assert.equal(rep.inspection_id, i.id);
  const po2 = (await req(base, 'GET', `/admin/orders/view?supplier=${k.id}&po=900021`, { cookie })).text;
  assert.match(po2, /QIMA_RPT_88412\.pdf/); assert.match(po2, /it-tag warn">Report in</); assert.match(po2, /report received — decide/); assert.match(po2, />Review report</);
  assert.match((await req(base, 'GET', `/admin/orders/inspections/${i.id}`, { cookie })).text, /AI summary — suggests FAIL:<\/b> 0 critical · 5 \(limit 3\) major · 6 \(limit 7\) minor · 200 pcs sampled — missing French warning label/);
  // 6. your decision; the booking check sees it
  await req(base, 'POST', `/admin/orders/inspections/${i.id}/decide`, { cookie, form: { decision: 'fail', note: 'labels' } });
  i = db.tables.inspections.find((x) => x.id === i.id);
  assert.equal(i.status, 'failed');
  assert.deepEqual(IN.poGate(db.tables.inspections, k.id, '900020'), { need: true, ok: false, text: 'failed', ref: i.ref, id: i.id });
  // 7. Accountant view → Inspection invoices: row, file, mark paid, CSV, ZIP
  let fin = (await req(base, 'GET', '/admin/finance/inspections', { cookie })).text;
  assert.match(fin, /<td>Shenzhen Kean<\/td><td>900020, 900021<\/td><td>QIMA<\/td><td>INV-31022<\/td>\s*<td class="r">\$298\.00<\/td>/);
  assert.match(fin, /📎 INV-31022\.pdf/); assert.match(fin, /To pay ▾/);
  const csv = (await req(base, 'GET', '/admin/finance/inspections/export.csv', { cookie })).text;
  assert.match(csv, /Failed,Shenzhen Kean,900020 900021,QIMA,LBI-\w+,INV-31022,298/);
  const z = await fetch(`${base}/admin/finance/inspections/invoices.zip`, { headers: { cookie } });
  assert.equal(z.headers.get('content-type'), 'application/zip'); const zb = Buffer.from(await z.arrayBuffer()); assert.equal(zb.subarray(0, 2).toString(), 'PK');
  assert.ok(zb.includes(Buffer.from('INV-31022.pdf')));
  await req(base, 'POST', `/admin/finance/inspections/${i.id}/paid`, { cookie, form: { date: today, ref: 'TT-1' } });
  assert.equal(db.tables.inspections.find((x) => x.id === i.id).paid_at, today);
  fin = (await req(base, 'GET', '/admin/finance/inspections', { cookie })).text;
  assert.match(fin, new RegExp(`Paid ${PL.short(today)}`));
});

test('Development role: edits Development and Samples, reads Products; suppliers / RFQs only inside projects and samples; no orders, prices beyond FOB or deleting', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const s = await db.insert('suppliers', { name: 'Kean', bank_account: '6216 0000 1111' });
  const p = await db.insert('products', { supplier_id: s.id, product_name: 'Silicone bib', unit_price: 1.2, currency: 'USD', is_draft: false });
  await db.insert('plan_orders', { supplier_id: s.id, po: '900020', product: 'Bib', qty: 100 });
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Dana', username: 'dana', email: 'dana@lulyboo.com', role: 'development', password: 'temp-pass-1234' } });
  assert.equal(db.tables.staff_users.find((u) => u.username === 'dana').role, 'development');
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'dana', password: 'temp-pass-1234' } }));
  const dana = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'dana-pass-5678', confirm: 'dana-pass-5678' } }));
  assert.equal((await req(base, 'GET', '/admin', { cookie: dana })).location, '/admin/projects');
  // read: products, projects, samples
  for (const u of ['/admin/products', `/admin/products/${p.id}`, '/admin/projects', '/admin/samples']) assert.equal((await req(base, 'GET', u, { cookie: dana })).status, 200, u);
  // blocked: orders, logistics, pricing, payments, finance, inspections, settings, bank
  for (const u of ['/admin/suppliers', `/admin/suppliers/${s.id}`, '/admin/requests', '/admin/orders', '/admin/logistics/planning/load', '/admin/pricing', '/admin/orders/payments', '/admin/finance', '/admin/orders/inspections', '/admin/settings', `/admin/suppliers/${s.id}/bank`]) {
    const r = await req(base, 'GET', u, { cookie: dana }); assert.equal(r.status, 403, u);
  }
  assert.match((await req(base, 'GET', '/admin/orders', { cookie: dana })).text, /Not available for the Development role/);
  // write: suppliers / products refused; delete refused
  const w = await req(base, 'POST', `/admin/products/${p.id}/hts/keep`, { cookie: dana, form: {} });
  assert.equal(w.status, 403); assert.match(w.text, /can view products but not change them/);
  assert.match((await req(base, 'GET', `/admin/suppliers/${s.id}`, { cookie: dana })).text, /suppliers of a project are shown on its page/);
  assert.equal((await req(base, 'POST', `/admin/products/${p.id}/delete`, { cookie: dana, form: {} })).status, 403);
  // product page: no landed cost; the supplier's name shows, not as a link (supplier pages are closed)
  const pp = (await req(base, 'GET', `/admin/products/${p.id}`, { cookie: dana })).text;
  assert.match(pp, /Factory price/); assert.match(pp, /<span class="ro-link">Kean<\/span>/); assert.doesNotMatch(pp, /href="\/admin\/suppliers/);
  assert.doesNotMatch(pp, /class="nav[^"]*"[^>]*href="\/admin\/suppliers"/); assert.match(pp, /href="\/admin\/samples"/); assert.doesNotMatch(pp, /Landed estimate/); assert.doesNotMatch(pp, /data-tab="costing"/); assert.match(pp, /View only/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/products', { cookie: dana })).text, /<th class="r">Landed<\/th>/);
  // view-only styling on suppliers / products, never on Development or Samples pages (their forms stay usable)
  assert.match(pp, /<main[^>]*data-ro/);
  const proj = await db.insert('dev_projects', { code: 'DP-1005', name: 'Salon Teether set of 3', status: 'sourcing', created_at: new Date().toISOString() });
  const pj = await req(base, 'GET', `/admin/projects/${proj.id}`, { cookie: dana });
  assert.equal(pj.status, 200); assert.doesNotMatch(pj.text, /<main[^>]*data-ro/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/samples', { cookie: dana })).text, /<main[^>]*data-ro/);
  // the owner still sees everything
  assert.match((await req(base, 'GET', `/admin/products/${p.id}`, { cookie: owner })).text, /Landed estimate/);
});

test('Development: factory checklist Excel → category → project; supplier downloads and uploads it filled; spec drafts, publish, discard, history', async (t) => {
  const { hashPassword } = require('../src/auth');
  const CK = require('../src/checklists');
  const { zip } = require('../src/lib/zip');
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const col = 'ABCDEFGH';
  const mkXlsx = (title, rows, lists) => {
    const sheetRows = [[title], ['Factory instructions …'], [], ['Section', 'Question / Field', 'Factory Answer', 'Details', 'Link', 'AI Field Name', 'Required?', 'Accepted Options / Instructions'], ...rows]
      .map((r, i) => `<row r="${i + 1}">${r.map((v, c) => (v === '' || v == null ? '' : `<c r="${col[c]}${i + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`)).join('')}</row>`).join('');
    const dv = lists.map(([ref, opts]) => `<dataValidation type="list" allowBlank="1" sqref="${ref}"><formula1>"${esc(opts)}"</formula1></dataValidation>`).join('');
    return zip([
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook xmlns:r="r"><sheets><sheet name="Pet Bowls" sheetId="1" r:id="rId1"/></sheets></workbook>') },
      { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from('<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>') },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(`<worksheet><sheetData>${sheetRows}</sheetData><dataValidations count="${lists.length}">${dv}</dataValidations></worksheet>`) },
    ], { paths: true });
  };
  const ATT = 'Yes / No. Attach the actual file(s) to the email or task you send us — Excel cannot hold files.';
  const rows1 = [
    ['FACTORY INFORMATION'], ['FACTORY INFORMATION', 'Factory Name', '', '', '', 'Factory_Name', 'Required', 'Text'],
    ['PRODUCT ASSETS REQUIRED', 'Product images (front / back / side / top) provided?', '', '', '', 'Product_Images', 'Required', ATT],
    ['MATERIAL & SAFETY', 'BPA-Free', '', '', '', 'BPA_Free', 'Required', 'Yes / No / Unknown / Other - specify in Details'],
    ['MATERIAL & SAFETY', 'Certifications Available', '', '', '', 'Certifications_Available', 'Required', 'FDA / LFGB / CPSIA / None available / Other - specify in Details'],
    ['PRODUCT SIZE, WEIGHT & CAPACITY', 'Capacity', '', '', '', 'Capacity', 'Required if applicable', 'Use ml / oz / liters as applicable'],
    ['PRICING, MOQ & LEAD TIME', 'MOQ', '', '', '', 'MOQ', 'Required', 'Minimum Order Quantity'],
    ['CATEGORY MODULE - PET BOWLS', 'Non-slip base?', '', '', '', 'Non_Slip', 'Preferred', 'Yes / No / Other - specify in Details'],
  ];
  const lists = [['C7', 'Yes,No,Unknown,Other - specify in Details'], ['C5', 'Size,sides']];
  const x1 = mkXlsx('Factory Checklist - Pet Bowls', rows1, lists);
  const parsed = CK.parseFactoryChecklist(x1, 'Factory Checklist - Pet Bowls.xlsx');
  assert.equal(parsed.category, 'Pet Bowls'); assert.equal(parsed.items.length, 6); assert.deepEqual(parsed.skipped, ['MOQ']);
  const by = Object.fromEntries(parsed.items.map((x) => [x.key, x]));
  assert.equal(by.Product_Images.type, 'file'); assert.equal(by.Product_Images.name, 'Product images (front / back / side / top)');
  assert.equal(by.BPA_Free.type, 'choice'); assert.deepEqual(by.BPA_Free.options, ['Yes', 'No', 'Unknown', 'Other - specify in Details']);
  assert.equal(by.Certifications_Available.type, 'multi'); assert.equal(by.Capacity.req, 'cond'); assert.equal(by.Capacity.req_label, 'If applicable');
  assert.equal(by.Factory_Name.type, 'text'); assert.equal(by.Non_Slip.section, 'Pet Bowls questions');

  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const admin = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const imp = new FormData(); imp.append('files', new Blob([x1]), 'Factory Checklist - Pet Bowls.xlsx');
  assert.equal((await fetch(`${base}/admin/categories/import`, { method: 'POST', headers: { cookie: admin }, body: imp, redirect: 'manual' })).status, 303);
  const cat = db.tables.categories.find((c) => c.name === 'Pet Bowls'); assert.ok(cat); assert.equal(cat.checklist_version, 1); assert.ok(cat.checklist_file.path);
  assert.match((await req(base, 'GET', '/admin/categories', { cookie: admin })).text, /Excel · v1/);
  assert.equal((await req(base, 'GET', `/admin/categories/${cat.id}/checklist-file`, { cookie: admin })).status, 200);
  // the same file again → unchanged
  const imp1b = new FormData(); imp1b.append('file', new Blob([x1]), 'Factory Checklist - Pet Bowls.xlsx');
  await fetch(`${base}/admin/categories/${cat.id}/checklist`, { method: 'POST', headers: { cookie: admin }, body: imp1b, redirect: 'manual' }); assert.equal(cat.checklist_version, 1);
  { const np = await req(base, 'GET', '/admin/projects/new', { cookie: admin }); assert.equal(np.status, 200); assert.match(np.text, /Product name/); assert.match(np.text, /data-filebox/); assert.doesNotMatch(np.text, /dp-table|Write with AI/); }
  { // New project with reference files and notes; AI describe (mocked)
    const fd = new FormData(); fd.append('name', 'Ref bowl'); fd.append('category_id', cat.id); fd.append('summary', 'A bowl'); fd.append('notes', 'target $1.80');
    fd.append('files', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])]), 'ref.png');
    assert.equal((await fetch(`${base}/admin/projects`, { method: 'POST', headers: { cookie: admin }, body: fd, redirect: 'manual' })).status, 303);
    const rp = db.tables.dev_projects.find((x) => x.name === 'Ref bowl'); assert.equal(db.tables.dev_notes.find((n) => n.project_id === rp.id).body, 'target $1.80');
    const rf = db.tables.dev_files.filter((x) => x.project_id === rp.id); assert.equal(rf.length, 1); assert.equal(rf[0].internal, false);
    db.tables.dev_projects.splice(db.tables.dev_projects.indexOf(rp), 1); db.tables.dev_spec_versions.length = 0;
    const AI = require('../src/ai'); const old = { call: AI.callTool, key: process.env.ANTHROPIC_API_KEY }; let sent;
    assert.equal((await fetch(`${base}/admin/projects/describe`, { method: 'POST', headers: { cookie: admin }, body: new FormData() })).status, 400);
    process.env.ANTHROPIC_API_KEY = 'k'; AI.callTool = async (o) => { sent = o; return { result: { description: 'Ceramic pet bowl, 15 cm, at $1.80 target.', name: 'Ceramic bowl', category: 'pet bowls', missing: ['Size'] } }; };
    try {
      assert.match((await req(base, 'GET', '/admin/projects/new', { cookie: admin })).text, /Write with AI/);
      const d = new FormData(); d.append('notes', 'ceramic 15cm'); d.append('files', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'a.png'); d.append('files', new Blob(['hello brief']), 'brief.txt'); d.append('files', new Blob(['x']), 'model.stp');
      const j = await (await fetch(`${base}/admin/projects/describe`, { method: 'POST', headers: { cookie: admin }, body: d })).json();
      assert.equal(j.ok, true); assert.doesNotMatch(j.description, /\$/); assert.equal(j.name, 'Ceramic bowl'); assert.equal(j.category_id, cat.id);
      assert.deepEqual(j.read, ['a.png', 'brief.txt']); assert.deepEqual(j.skipped, ['model.stp']);
      assert.ok(sent.content.some((b) => b.type === 'image')); assert.ok(sent.content.some((b) => b.type === 'text' && /hello brief/.test(b.text)));
      AI.callTool = async () => ({ result: { enough: false, description: 'The buyer notes are placeholder text.', missing: ['What the product is'] } });
      const d2 = new FormData(); d2.append('name', 'Test toy'); const r2 = await fetch(`${base}/admin/projects/describe`, { method: 'POST', headers: { cookie: admin }, body: d2 });
      assert.equal(r2.status, 422); const j2 = await r2.json(); assert.equal(j2.ok, false); assert.match(j2.error, /Not enough/); assert.doesNotMatch(j2.error, /placeholder/);
    } finally { AI.callTool = old.call; if (old.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = old.key; }
    const DS = require('../src/dev-describe'); const { zip: z2 } = require('../src/lib/zip');
    const docx = z2([{ name: 'word/document.xml', data: Buffer.from('<w:document><w:body><w:p><w:r><w:t>Teether &amp; ring</w:t></w:r></w:p></w:body></w:document>') }], { paths: true });
    assert.equal(DS.textOf({ name: 'brief.docx', buffer: docx }), 'Teether & ring');
  }
  // category is required; the Excel is attached to the project
  await req(base, 'POST', '/admin/projects', { cookie: admin, form: { name: 'No category' } }); assert.equal((db.tables.dev_projects || []).length, 0);
  await req(base, 'POST', '/admin/projects', { cookie: admin, form: { name: 'Cat bowl', category_id: cat.id, summary: 'Ceramic bowl' } });
  const p = db.tables.dev_projects[0];
  await req(base, 'POST', `/admin/projects/${p.id}`, { cookie: admin, form: { name: 'Cat bowl', category_id: cat.id, summary: 'Ceramic bowl', requirements: 'Wall 1.5 mm' } }); assert.equal(p.category, 'Pet Bowls'); assert.equal(p.checklist_file.path, cat.checklist_file.path);
  const spec = (await req(base, 'GET', `/admin/projects/${p.id}`, { cookie: admin })).text;
  assert.match(spec, /Factory Checklist - Pet Bowls\.xlsx/); assert.doesNotMatch(spec, /ck_on|Non-slip base/);
  // supplier: downloads the Excel, uploads it filled; quoting is never blocked
  const s = await db.insert('suppliers', { name: 'Kiln Co', email: 'k@k.com', active: true });
  await db.insert('supplier_users', { supplier_id: s.id, email: 'k@k.com', name: 'K', status: 'active', password_hash: await hashPassword('correct horse battery') });
  const sc = (await req(base, 'POST', '/login', { form: { email: 'k@k.com', password: 'correct horse battery' } })).cookies.filter((x) => x.startsWith('lb_sup=')).map((x) => x.split(';')[0]).join('; ');
  await req(base, 'POST', `/admin/projects/${p.id}/invite`, { cookie: admin, form: { supplier_ids: s.id } });
  const inv = db.tables.dev_invitations[0];
  let view = (await req(base, 'GET', `/portal/projects/${inv.id}`, { cookie: sc })).text;
  assert.match(view, /Factory checklist/); assert.match(view, /checklist-file/); assert.doesNotMatch(view, /Non-slip base/);
  assert.equal((await req(base, 'GET', `/portal/projects/${inv.id}/checklist-file`, { cookie: sc })).status, 200);
  const quote = { currency: 'USD', qty0: '1000', price0: '2.1' };
  await req(base, 'POST', `/portal/projects/${inv.id}/quote`, { cookie: sc, form: quote }); assert.equal(db.tables.dev_quotes.length, 1, 'no gate');
  const fd = new FormData(); fd.append('filled', new Blob([x1]), 'Kiln Co checklist.xlsx');
  assert.equal((await fetch(`${base}/portal/projects/${inv.id}/docs`, { method: 'POST', headers: { cookie: sc }, body: fd, redirect: 'manual' })).status, 303);
  assert.equal(db.tables.dev_invitations[0].doc_answers.filled.files.length, 1);
  assert.equal((await req(base, 'GET', `/portal/projects/${inv.id}/docs/filled/0`, { cookie: sc })).status, 200);
  const thread = (await req(base, 'GET', `/admin/projects/${p.id}/suppliers/${inv.id}`, { cookie: admin })).text; assert.match(thread, /Kiln Co checklist\.xlsx/);
  assert.equal((await req(base, 'GET', `/admin/projects/${p.id}/suppliers/${inv.id}/docs/filled/0`, { cookie: admin })).status, 200);
  assert.match((await req(base, 'GET', `/admin/projects/${p.id}?tab=suppliers`, { cookie: admin })).text, /Filled/);
  // after inviting, edits are a draft: the supplier still sees v1
  await req(base, 'POST', `/admin/projects/${p.id}`, { cookie: admin, form: { name: 'Cat bowl', category_id: cat.id, summary: 'Ceramic bowl', requirements: 'Wall 2.0 mm' } });
  const page1 = (await req(base, 'GET', `/admin/projects/${p.id}`, { cookie: admin })).text;
  assert.match(page1, /Draft v2/); assert.match(page1, /Requirements: Wall 2\.0 mm \(was 1\.5\)/);
  assert.match((await req(base, 'GET', `/portal/projects/${inv.id}`, { cookie: sc })).text, /Wall 1\.5 mm/);
  await req(base, 'POST', `/admin/projects/${p.id}/discard`, { cookie: admin, form: {} }); assert.equal(p.requirements, 'Wall 1.5 mm');
  await req(base, 'POST', `/admin/projects/${p.id}`, { cookie: admin, form: { name: 'Cat bowl', category_id: cat.id, summary: 'Ceramic bowl', requirements: 'Wall 2.0 mm' } });
  await req(base, 'POST', `/admin/projects/${p.id}/publish`, { cookie: admin, form: { change_note: 'Wall 2.0 mm' } });
  view = (await req(base, 'GET', `/portal/projects/${inv.id}`, { cookie: sc })).text; assert.match(view, /Wall 2\.0 mm/); assert.match(view, /updated to v2/);
  assert.equal((await req(base, 'GET', `/admin/projects/${p.id}/versions?cmp=2`, { cookie: admin })).status, 200);
  assert.match((await req(base, 'GET', `/admin/projects/${p.id}/preview`, { cookie: admin })).text, /Factory Checklist - Pet Bowls\.xlsx/);
  // internal notes: team chat with files, old Notes field becomes the first note, admin-only delete; never on the portal
  await db.update('dev_projects', { id: p.id }, { internal_notes: 'Old note text' });
  let nt = (await req(base, 'GET', `/admin/projects/${p.id}?tab=notes`, { cookie: admin })).text; assert.match(nt, /Old note text/); assert.match(nt, /Earlier notes/); assert.equal(p.internal_notes, null);
  const nf = new FormData(); nf.append('body', 'Pazit wants smaller cutlery'); nf.append('files', new Blob([Buffer.from('%PDF-1.4')]), 'color-spec.pdf');
  assert.equal((await fetch(`${base}/admin/projects/${p.id}/notes`, { method: 'POST', headers: { cookie: admin }, body: nf, redirect: 'manual' })).status, 303);
  const note = db.tables.dev_notes.find((n) => n.body === 'Pazit wants smaller cutlery'); assert.equal(note.attachments.length, 1);
  assert.equal((await req(base, 'GET', `/admin/projects/${p.id}/notes/${note.id}/0`, { cookie: admin })).status, 200);
  assert.match((await req(base, 'GET', `/admin/projects/${p.id}`, { cookie: admin })).text, /Pazit wants smaller cutlery/, 'last note on the Spec side panel');
  assert.doesNotMatch((await req(base, 'GET', `/portal/projects/${inv.id}`, { cookie: sc })).text, /Pazit|Old note text/);
  await req(base, 'POST', `/admin/projects/${p.id}/notes`, { cookie: admin, form: { body: '' } }); assert.equal(db.tables.dev_notes.filter((n) => n.project_id === p.id).length, 2);
  await req(base, 'POST', `/admin/projects/${p.id}/notes/${note.id}/pin`, { cookie: admin, form: {} }); assert.equal(note.pinned, true);
  await req(base, 'POST', `/admin/projects/${p.id}/notes/${note.id}/decision`, { cookie: admin, form: {} }); assert.equal(note.decision, true);
  await req(base, 'POST', `/admin/projects/${p.id}/notes/${note.id}/edit`, { cookie: admin, form: { body: 'Pazit wants 10% smaller cutlery' } }); assert.equal(note.body, 'Pazit wants 10% smaller cutlery'); assert.ok(note.edited_at);
  nt = (await req(base, 'GET', `/admin/projects/${p.id}?tab=notes`, { cookie: admin })).text; assert.match(nt, /nc-pin/); assert.match(nt, /Decisions · 1/); assert.match(nt, /Files in notes · 1/);
  await req(base, 'POST', `/admin/projects/${p.id}/notes`, { cookie: admin, form: { body: 'Go with blister', decision: '1' } }); assert.equal(db.tables.dev_notes.find((n) => n.body === 'Go with blister').decision, true);
  const old = db.tables.dev_notes.find((n) => n.body === 'Go with blister'); old.created_at = new Date(Date.now() - 20 * 60e3).toISOString();
  await req(base, 'POST', `/admin/projects/${p.id}/notes/${old.id}/edit`, { cookie: admin, form: { body: 'changed' } }); assert.equal(old.body, 'Go with blister', 'edit window is 15 minutes');
  await req(base, 'POST', `/admin/projects/${p.id}/notes/${note.id}/delete`, { cookie: admin, form: {} }); assert.ok(!db.tables.dev_notes.some((n) => n.id === note.id));
  // a new Excel for the category → Update banner → the project gets the new file
  const x2 = mkXlsx('Factory Checklist - Pet Bowls', [...rows1, ['MATERIAL & SAFETY', 'Lead-Free', '', '', '', 'Lead_Free', 'Required', 'Yes / No']], lists);
  const imp2 = new FormData(); imp2.append('file', new Blob([x2]), 'Factory Checklist - Pet Bowls v2.xlsx');
  await fetch(`${base}/admin/categories/${cat.id}/checklist`, { method: 'POST', headers: { cookie: admin }, body: imp2, redirect: 'manual' });
  assert.equal(cat.checklist_version, 2);
  assert.match((await req(base, 'GET', `/admin/projects/${p.id}`, { cookie: admin })).text, /checklist v2 is available/);
  await req(base, 'POST', `/admin/projects/${p.id}/checklist/refresh`, { cookie: admin, form: {} });
  assert.equal(p.checklist_version, 2); assert.equal(p.checklist_file.name, 'Factory Checklist - Pet Bowls v2.xlsx');
  assert.match((await req(base, 'GET', `/admin/projects/${p.id}`, { cookie: admin })).text, /Draft v3/);
  const d = CK.diffStates({ requirements: 'Wall thickness 1.5 mm' }, { requirements: 'Wall thickness 2.0 mm' }); assert.equal(d[0].items[0].old, '1.5'); assert.equal(d[0].items[0].new, '2.0');
});

test('Forwarder statement: AI reads invoices → matched to shipments (B/L, booking, POs) → saved once; next statement updates paid; forwarder aging + shipment card', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db);
  const old = { call: AI.callTool, key: process.env.ANTHROPIC_API_KEY };
  t.after(() => { AI.callTool = old.call; if (old.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = old.key; server.close(); });
  const admin = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const FS = require('../src/fwd-statements');
  assert.deepEqual(FS.posFrom('PO#313, PO#314'), ['313', '314']); assert.deepEqual(FS.posFrom('6144 + 6149'), ['6144', '6149']);
  const fwd = await db.insert('forwarders', { company: 'Affinity Shipping (USA) Inc.', email: 'op@lax.aftyusa.com', active: true });
  const c1 = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', fwd: { mbl_no: 'MEDUAFQ39156', booking_no: 'XX1', carrier: 'MSC' } });
  const c2 = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', fwd: { booking_no: 'SNAF2609389A' } });
  const c3 = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', fwd: {} });
  await db.insert('plan_orders', { supplier_id: 's1', po: '600009', sku: 'A', qty: 1, container_id: c3.id });
  const inv = (no, mbl, bk, refs, amount, paid, extra = {}) => ({ invoice_no: no, invoice_date: '2026-10-05', due_date: '2026-11-04', file_no: 'OI-1', mbl_no: mbl, booking_no: bk, refs, amount, paid, balance: Math.round((amount - paid) * 100) / 100, ...extra });
  let paidNow = 0;
  process.env.ANTHROPIC_API_KEY = 'k';
  AI.callTool = async () => ({ result: { forwarder: 'Affinity Shipping (USA) Inc.', statement_date: '2026-11-24', currency: 'USD', total_records: 4, total_amount: 32165.04, total_paid: 8036.26 + paidNow, total_balance: Math.round((24128.78 - paidNow) * 100) / 100,
    invoices: [inv('IN-26820', 'MEDUAFQ39156', 'SNAF2609409A', 'PO#314', 8091.26, 8036.26, { payments: [{ date: '2026-11-13', ref: 'CHK#3404', amount: 8036.26 }] }), inv('IN-26945', 'YMJAW226858861', 'SNAF2609389A', 'PO#313, PO#314', 8146.26, paidNow),
      inv('IN-27104', 'ONEYNB6BEDM60700', 'NBAF2609392A', 'PO#600009, 600011', 8236.26, 0), inv('IN-27109', 'MEDUAEH11073', 'NBAF269197A', '6144 + 6149', 7691.26, 0)] } });
  const up = async (extra = []) => { const fd = new FormData(); fd.append('file', new Blob([Buffer.from('%PDF statement')], { type: 'application/pdf' }), 'ACCOUNTING STATEMENT - LULYBOO LLC.pdf'); for (const [a, b] of extra) fd.append(a, b); return fetch(`${base}/admin/logistics/fwd-statements`, { method: 'POST', body: fd, headers: { cookie: admin }, redirect: 'manual' }); };
  // upload from Shipments (forwarder read from the PDF)
  const r1 = await up([['back', '/admin/orders/shipments']]); assert.equal(r1.status, 303);
  const st = db.tables.fwd_statements[0]; assert.equal(st.forwarder_id, fwd.id); assert.equal(st.status, 'review'); assert.ok(st.parsed.checks.amount && st.parsed.checks.balance && st.parsed.checks.records);
  const rv = (await req(base, 'GET', r1.headers.get('location'), { cookie: admin })).text;
  assert.match(rv, /matched 3 to your shipments/); assert.match(rv, /matched by master B\/L MEDUAFQ39156/); assert.match(rv, /matched by booking no\. SNAF2609389A/); assert.match(rv, /matched by PO 600009, 600011 — check/); assert.match(rv, /No shipment with B\/L MEDUAEH11073/);
  assert.match(rv, /✓ adds up/); assert.match(rv, /CHK#3404/);
  // save with the matches (last one left unassigned)
  const form = { back: '/admin/orders/shipments', inv_0: 'IN-26820', c_0: c1.id, inv_1: 'IN-26945', c_1: c2.id, inv_2: 'IN-27104', c_2: c3.id, inv_3: 'IN-27109', c_3: '' };
  const sv = await req(base, 'POST', `/admin/logistics/fwd-statements/${st.id}/save`, { cookie: admin, form }); assert.equal(sv.location, `/admin/logistics/forwarders/${fwd.id}`);
  assert.equal(db.tables.freight_actuals.length, 4); const a1 = db.tables.freight_actuals.find((a) => a.invoice_no === 'IN-26820');
  assert.equal(a1.container_id, c1.id); assert.equal(a1.balance, 55); assert.equal(a1.forwarder_id, fwd.id); assert.equal(a1.payments[0].ref, 'CHK#3404'); assert.equal(st.status, 'saved');
  // forwarder page: open balance by age, invoices; list shows the balance
  const fp = (await req(base, 'GET', `/admin/logistics/forwarders/${fwd.id}`, { cookie: admin })).text;
  assert.match(fp, /\$24,128\.78/); assert.match(fp, /IN-27109/); assert.match(fp, /part paid/); assert.match(fp, /ACCOUNTING STATEMENT/);
  assert.match((await req(base, 'GET', '/admin/logistics/forwarders', { cookie: admin })).text, /\$24,128\.78/);
  // shipment card
  const sp = (await req(base, 'GET', `/admin/orders/shipments/${c1.id}`, { cookie: admin })).text; assert.match(sp, /Freight invoices/); assert.match(sp, /IN-26820/); assert.match(sp, /\$55\.00 open/);
  // next statement: IN-26945 paid → updated, no duplicates, change shown in review
  paidNow = 8146.26;
  const r2 = await up([['forwarder_id', fwd.id]]); const st2 = db.tables.fwd_statements[1];
  const rv2 = (await req(base, 'GET', r2.headers.get('location'), { cookie: admin })).text; assert.match(rv2, /paid \$8,146\.26 \(was \$0\.00\)/); assert.match(rv2, /saved before/);
  await req(base, 'POST', `/admin/logistics/fwd-statements/${st2.id}/save`, { cookie: admin, form: { ...form, c_3: c3.id } });
  assert.equal(db.tables.freight_actuals.length, 4, 'no duplicates'); assert.equal(db.tables.freight_actuals.find((a) => a.invoice_no === 'IN-26945').balance, 0);
  assert.equal(db.tables.freight_actuals.find((a) => a.invoice_no === 'IN-27109').container_id, c3.id);
  // discard a statement under review
  const r3 = await up([['forwarder_id', fwd.id]]); const st3 = db.tables.fwd_statements[2];
  await req(base, 'POST', `/admin/logistics/fwd-statements/${st3.id}/discard`, { cookie: admin, form: {} }); assert.ok(!db.tables.fwd_statements.some((s) => s.id === st3.id)); assert.ok(r3);
  // entry points
  assert.match((await req(base, 'GET', '/admin/orders/shipments', { cookie: admin })).text, /data-open-dialog="fs-up"/);
  assert.match((await req(base, 'GET', '/admin/orders/shipping', { cookie: admin })).text, /data-open-dialog="fs-up"/);
});

test('Suppliers list: grouped by what is ongoing (POs, development, prospects), the next thing to do, attention tiles and views', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const admin = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const PL = require('../src/planning'); const D = (n) => PL.addDays(PL.today(), n);
  const a = await db.insert('suppliers', { name: 'Xing Fuming', contact_name: 'Julian', email: 'j@x.com', crm_status: 'Active', categories_supplied: 'Silicone' });
  const b = await db.insert('suppliers', { name: 'Lier Baby', crm_status: 'Active' });
  const c = await db.insert('suppliers', { name: 'ChillTitan', crm_status: 'Contacted', needs_review: true, next_follow_up: D(-3) });
  const d = await db.insert('suppliers', { name: 'Quiet Prospect', crm_status: 'Contacted' });
  await db.insert('plan_orders', { supplier_id: a.id, po: '600041', sku: 'A', qty: 1, ready_date: D(10) });
  await db.insert('plan_orders', { supplier_id: a.id, po: '600038', sku: 'B', qty: 1, ready_date: D(40), pending_from_us: 'artwork approval' });
  await db.insert('plan_orders', { supplier_id: a.id, po: '500001', sku: 'C', qty: 1, shipped: true });
  const pj = await db.insert('dev_projects', { ref: 'DP-1', name: 'Training seat', status: 'Sourcing' });
  const inv = await db.insert('dev_invitations', { project_id: pj.id, supplier_id: b.id, status: 'Questions', created_at: new Date().toISOString() });
  await db.insert('dev_messages', { invitation_id: inv.id, direction: 'supplier', body: 'Which color?', created_at: new Date().toISOString() });
  const html = (await req(base, 'GET', '/admin/suppliers', { cookie: admin })).text;
  const grp = (g) => html.indexOf(g);
  assert.ok(grp('Orders in production') < html.indexOf('Xing Fuming') && html.indexOf('Xing Fuming') < grp('Development &amp; samples'));
  assert.ok(grp('Development &amp; samples') < html.indexOf('Lier Baby'));
  assert.match(html, /2 POs<\/b> · 600041, 600038/); assert.doesNotMatch(html, /500001/, 'shipped POs are not ongoing');
  assert.match(html, /Reply to supplier/); assert.match(html, /waiting for: artwork approval/);
  assert.match(html, /Dev · Training seat · question/); assert.match(html, /Reply to question/);
  assert.match(html, /Prospects · follow-ups due · 1 of 2/); assert.match(html, /ChillTitan/); assert.doesNotMatch(html, /Quiet Prospect/); assert.match(html, /1 more prospect without anything due/);
  assert.match(html, /<b>1<\/b><span>follow-ups overdue/); assert.match(html, /<b>1<\/b><span>POs ready in the next 14 days/); assert.match(html, /<b>2<\/b><span>suppliers waiting for your reply/);
  assert.doesNotMatch(html, />Rating</); assert.doesNotMatch(html, /Shortlisted\+/);
  assert.match((await req(base, 'GET', '/admin/suppliers?view=prospects', { cookie: admin })).text, /Quiet Prospect/);
  const w = (await req(base, 'GET', '/admin/suppliers?f=waiting&view=all', { cookie: admin })).text; assert.match(w, /Xing Fuming/); assert.match(w, /Lier Baby/); assert.doesNotMatch(w, /ChillTitan<\/a>/);
  const s = (await req(base, 'GET', '/admin/suppliers?q=600038', { cookie: admin })).text; assert.match(s, /Xing Fuming/); assert.doesNotMatch(s, /Lier Baby<\/a>/);
  assert.ok(d);
});

test('Requests list: grouped by request — one card per RFQ with every supplier, compare replies, remind, send to more', async (t) => {
  const RG = require('../src/req-groups');
  assert.ok(RG.jaccard(RG.words('Padded potty training seat with handles, splash guard'), RG.words('Padded potty training seat with handles and splash guard')) >= 0.75);
  process.env.EMAIL_DEV_LOG = 'true';
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const admin = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test', next: '/admin' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const ago = (n) => new Date(Date.now() - n * 864e5).toISOString();
  const s1 = await db.insert('suppliers', { name: 'Alpha Baby', email: 'a@alpha.example' });
  const s2 = await db.insert('suppliers', { name: 'Beta Plastics', email: 'b@beta.example' });
  const s3 = await db.insert('suppliers', { name: 'Gamma Toys', email: 'g@gamma.example' });
  const s4 = await db.insert('suppliers', { name: 'Delta Home', email: 'd@delta.example' });
  const r1 = await db.insert('info_requests', { ref: 'LB-2001', supplier_id: s1.id, kind: 'rfq', channel: 'Email', subject: '[LB-2001] RFQ: Padded potty training seat with handles, splash guard', status: 'Replied', to_emails: ['a@alpha.example'], created_at: ago(16) });
  const r2 = await db.insert('info_requests', { ref: 'LB-2002', supplier_id: s2.id, kind: 'rfq', channel: 'Email', subject: '[LB-2002] RFQ: Padded potty training seat with handles and splash guard', status: 'Sent', to_emails: ['b@beta.example'], created_at: ago(15) });
  await db.insert('info_requests', { ref: 'LB-2003', supplier_id: s3.id, kind: 'rfq', channel: 'Email', subject: '[LB-2003] RFQ: Padded potty training seat with handles, splash guard', status: 'Sent', to_emails: ['g@gamma.example'], created_at: ago(3) });
  await db.insert('info_requests', { ref: 'LB-2004', supplier_id: s4.id, kind: 'rfq', channel: 'Email', subject: '[LB-2004] RFQ: Silicone bib set', status: 'Closed', created_at: ago(40) });
  const om1 = await db.insert('info_request_messages', { request_id: r1.id, direction: 'out', subject: r1.subject, body: 'Hello, please quote LB-2001 for the padded seat.', attachments: [{ filename: 'seat.jpg', content_type: 'image/jpeg', path: 'requests/LB-2001/seat.jpg', bucket: 'docs' }, { filename: 'spec.pdf', content_type: 'application/pdf', path: 'requests/LB-2001/spec.pdf', bucket: 'docs' }], created_at: ago(16) });
  await db.insert('info_request_messages', { request_id: r1.id, direction: 'in', body: 'Price 3.20', ai: { headline: '$3.20 FOB · MOQ 1000', facts: [{ label: 'Price', value: '$3.20' }, { label: 'MOQ', value: '1000' }] }, created_at: ago(12) });
  const html = (await req(base, 'GET', '/admin/requests', { cookie: admin })).text;
  assert.equal((html.match(/<h3>Padded potty training seat/g) || []).length, 1, 'request title shown once');
  assert.match(html, new RegExp(`class="rq-thumb" href="/admin/request-files/${om1.id}/0\\?inline=1"`), 'photo of the original request in the header');
  assert.match(html, /class="rq-pop"[\s\S]*Email as sent · LB-2001[\s\S]*please quote LB-2001 for the padded seat[\s\S]*spec\.pdf/);
  assert.match(html, /1 of 3 replied/); assert.match(html, /\$3\.20 FOB · MOQ 1000/);
  assert.match(html, /No reply · 15d/); assert.match(html, /Sent · 3d/); assert.match(html, /Remind 2/);
  assert.doesNotMatch(html, /Silicone bib set/, 'closed requests are not in Open');
  assert.match((await req(base, 'GET', '/admin/requests?view=closed', { cookie: admin })).text, /Silicone bib set/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/requests?q=gamma&view=all', { cookie: admin })).text, /Silicone bib set/);
  const cmp = (await req(base, 'GET', `/admin/requests/g/${r1.id}/compare`, { cookie: admin })).text;
  assert.match(cmp, /Alpha Baby/); assert.match(cmp, /<th>MOQ<\/th><td>1000<\/td>/);
  const rm = await req(base, 'POST', `/admin/requests/g/${r2.id}/remind`, { cookie: admin, form: {} }); assert.equal(rm.status, 303);
  const outs = db.tables.info_request_messages.filter((m) => m.direction === 'out' && /Reminder/.test(m.subject || ''));
  assert.equal(outs.length, 2); assert.ok(outs.every((m) => /^\[LB-\d+\] Reminder: Padded potty/.test(m.subject)));
  await req(base, 'POST', `/admin/requests/g/${r1.id}/send-more`, { cookie: admin, form: { supplier_ids: s4.id } });
  const nr = db.tables.info_requests.find((r) => r.supplier_id === s4.id && r.kind === 'rfq' && r.status === 'Sent');
  assert.ok(nr); assert.match(nr.subject, /^\[LB-\d+\] RFQ: Padded potty/);
  const om = db.tables.info_request_messages.find((m) => m.request_id === nr.id);
  assert.match(om.body, new RegExp(`quote ${nr.ref} for`)); assert.doesNotMatch(om.body, /LB-2001/);
  assert.match((await req(base, 'GET', '/admin/requests', { cookie: admin })).text, /1 of 4 replied/);
});

test('Payments: search by supplier / PO and the By order view (one line per PO, installments side by side)', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const PL = require('../src/planning'); const PM = require('../src/payments'); const today = PL.today();
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const a = await db.insert('suppliers', { name: 'Huanger' }); const b = await db.insert('suppliers', { name: 'Xing Fuming' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'shipped', fwd: { atd: PL.addDays(today, -60), ata: PL.addDays(today, -47), eta: PL.addDays(today, -47), hbl_no: 'HKAL1' } });
  const terms = 'Payment: 20% against BOL + 80% 50 days after arrival.';
  await db.insert('plan_orders', { supplier_id: a.id, po: '800018', product: 'Teether', qty: 8000, unit_price: 0.5, container_id: c.id, po_terms: terms, created_at: PL.addDays(today, -90) + 'T00:00:00Z' });
  await db.insert('plan_orders', { supplier_id: b.id, po: '600041', product: 'Bib', qty: 1000, unit_price: 2, container_id: c.id, po_terms: terms, created_at: PL.addDays(today, -90) + 'T00:00:00Z' });
  await req(base, 'GET', '/admin/finance', { cookie });
  const { rows } = await PM.list(db); const bl = rows.find((r) => r.po === '800018' && r.trigger === 'bl');
  await req(base, 'POST', `/admin/finance/${bl.id}/paid`, { cookie, form: { date: today, amount: '800' } });
  // By date + search
  let pg = (await req(base, 'GET', '/admin/finance?q=huang', { cookie })).text;
  assert.match(pg, /By order/); assert.match(pg, /search “huang”/); assert.doesNotMatch(pg, /Xing Fuming<\/b>/);
  // By order: one line per PO, both installments, paid one marked
  pg = (await req(base, 'GET', '/admin/finance?view=po', { cookie })).text;
  assert.equal((pg.match(/class="po-row/g) || []).length, 2);
  const hu = pg.slice(pg.indexOf('>Huanger</b>'), pg.indexOf('>Huanger</b>') + 3000);
  assert.match(hu, /class="ip paid[^"]*"[\s\S]*\$800[\s\S]*✓ paid/); assert.match(hu, /<b>\$3,200<\/b> left of \$4,000/); assert.match(hu, /class="po-no"[^>]*>PO 800018</);
  assert.match(pg, /fn-panel/, 'By order opens the next payment, same two-column layout as By date'); assert.doesNotMatch(pg, /Left to pay<\/span>/);
  assert.match(pg, /Payment 1<\/span><span>Payment 2<\/span><span>Payment 3/);
  assert.match(pg, /2 orders · 3 payments open/);
  // search by PO number in By order
  pg = (await req(base, 'GET', '/admin/finance?view=po&q=600041', { cookie })).text;
  assert.equal((pg.match(/class="po-row/g) || []).length, 1); assert.match(pg, /Xing Fuming/);
  // clicking an installment opens the panel for it
  pg = (await req(base, 'GET', `/admin/finance?view=po&id=${bl.id}`, { cookie })).text;
  assert.match(pg, /fn-panel/); assert.match(pg, /class="ip paid on"/);
});

test('PO page Inspection tile: aims from the booked container loading date; scheduled shows the date', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const PL = require('../src/planning'); const D = (n) => PL.addDays(PL.today(), n);
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Huanger' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: '40HQ', status: 'booked', loading_date: D(20) });
  await db.insert('plan_orders', { supplier_id: s.id, po: '800029', product: 'Bib', qty: 100, ready_date: D(60), container_id: c.id });
  let pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=800029`, { cookie })).text;
  assert.match(pg, /it-tag bk">Container booked/); assert.match(pg, new RegExp(`loads ${PL.short(D(20))} · inspect ~${PL.short(D(17))} \\(PSI\\) or loading check`));
  assert.match(pg, new RegExp(`date=${D(17)}`));
  await db.insert('inspections', { supplier_id: s.id, pos: ['800029'], status: 'confirmed', type: 'psi', inspection_date: D(17), ref: 'LBI-AB12', created_at: new Date().toISOString() });
  pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=800029`, { cookie })).text;
  assert.match(pg, /it-tag ok">Confirmed/); assert.match(pg, new RegExp(`<b class="">${PL.short(D(17))}</b><small>PSI · in 17 days`)); assert.doesNotMatch(pg, /Not scheduled/);
});

test('Product development costs: add (with file), spread over a planned quantity, absorbed by POs, gross price, milestones', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Huanger' });
  const p = await db.insert('products', { supplier_id: s.id, product_name: 'Teether Ball Toy', supplier_sku: 'TBT 001', unit_price: 4.1, currency: 'USD', status: 'Selected' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '800018', product: 'Teether Ball Toy', sku: 'TBT 001', qty: 3000, created_at: '2026-05-02T00:00:00Z' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '800024', product: 'Teether Ball Toy', sku: 'TBT001', qty: 3000, created_at: '2026-09-12T00:00:00Z' });
  // empty state: the tab is there
  let pg = (await req(base, 'GET', `/admin/products/${p.id}`, { cookie })).text;
  assert.match(pg, /data-tab="development"/); assert.match(pg, /No development costs yet/);
  // add a paid mould with a slip, a lab test, and a quoted change
  const fd = new FormData();
  Object.entries({ title: 'Silicone mould, 2 cavities', kind: 'mould', amount: '2,500', cost_date: '2026-03-03', status: 'paid', pay_ref: 'TT 0303', mould_owner: 'Lulyboo', refund_after: '100000' }).forEach(([k, v]) => fd.append(k, v));
  fd.append('files', new Blob([Buffer.from('%PDF-1.4 slip')], { type: 'application/pdf' }), 'slip.pdf');
  const r1 = await fetch(`${base}/admin/products/${p.id}/dev/costs`, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie } });
  assert.equal(r1.status, 303);
  const c1 = db.tables.product_dev_costs[0]; assert.equal(c1.amount, 2500); assert.equal(c1.paid_at, '2026-03-03'); assert.equal(c1.files.length, 1); assert.equal(c1.refund_after, 100000);
  await req(base, 'POST', `/admin/products/${p.id}/dev/costs`, { cookie, form: { title: 'CPSIA testing', kind: 'testing', amount: '650', cost_date: '2026-04-09', status: 'paid' } });
  await req(base, 'POST', `/admin/products/${p.id}/dev/costs`, { cookie, form: { title: 'Mould change T3', kind: 'mould', amount: '300', cost_date: '2026-11-20', status: 'quoted' } });
  await req(base, 'POST', `/admin/products/${p.id}/dev/milestones`, { cookie, form: { ms_date: '2026-03-28', title: 'T1 samples received', note: 'handle too hard' } });
  // no plan yet: nothing spread
  pg = (await req(base, 'GET', `/admin/products/${p.id}`, { cookie })).text;
  assert.match(pg, /Development<span class="tab-badge ">\$3,450/); assert.match(pg, /set the planned quantity/); assert.doesNotMatch(pg, /class="fp-gross"/);
  // spread over 20,000 pcs
  await req(base, 'POST', `/admin/products/${p.id}/dev/settings`, { cookie, form: { dev_plan_units: '20,000', dev_count: 'placed', dev_include_quoted: 'yes' } });
  const DC = require('../src/devcost');
  let d = await DC.load(db, db.tables.products[0]);
  assert.equal(d.s.total, 3450); assert.equal(d.s.units, 6000); assert.equal(d.s.absorbed, 1035); assert.equal(d.s.remaining, 2415);
  assert.equal(d.s.gross.toFixed(4), (4.1 + 3450 / 20000).toFixed(4)); assert.deepEqual(d.s.pos.map((x) => x.absorbed), [517.5, 517.5]);
  pg = (await req(base, 'GET', `/admin/products/${p.id}`, { cookie })).text;
  assert.match(pg, /class="fp-gross"[^>]*>gross <span class="g">\$4\.27<\/span> · incl\. \$0\.17 development/);
  assert.match(pg, /T1 samples received/); assert.match(pg, /PO 800018 · 3,000 pcs<small>absorbed \$517\.50/); assert.match(pg, /6,000 of 20,000 pcs · 30% · \$2,415 to go/);
  // quoted costs off → 3,150 counted
  await req(base, 'POST', `/admin/products/${p.id}/dev/settings`, { cookie, form: { dev_plan_units: '20000', dev_count: 'placed', dev_include_quoted: 'no' } });
  d = await DC.load(db, db.tables.products[0]); assert.equal(d.s.total, 3150);
  // fully absorbed after the planned quantity
  await req(base, 'POST', `/admin/products/${p.id}/dev/settings`, { cookie, form: { dev_plan_units: '5000', dev_count: 'placed', dev_include_quoted: 'no' } });
  d = await DC.load(db, db.tables.products[0]); assert.ok(d.s.done); assert.equal(d.s.absorbed, 3150); assert.equal(d.s.gross, 4.1); assert.deepEqual(d.s.pos.map((x) => x.units), [3000, 2000]);
  // file download + admin delete
  const f = await fetch(`${base}/admin/products/${p.id}/dev/costs/${c1.id}/file/0`, { headers: { cookie } });
  assert.equal(f.status, 200); assert.match(await f.text(), /slip/);
  await req(base, 'POST', `/admin/products/${p.id}/dev/costs/${c1.id}/delete`, { cookie, form: {} });
  assert.equal(db.tables.product_dev_costs.length, 2);
  // a cost needs a title and an amount
  assert.equal((await req(base, 'POST', `/admin/products/${p.id}/dev/costs`, { cookie, form: { title: '', amount: '5' } })).status, 400);
});

test('Shipments + Add file → Bill of lading: AI reads it as a forwarder update to accept into the tiles (once per file)', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const realFetch = global.fetch; let calls = 0;
  global.fetch = async (url, opts) => {
    if (String(url).includes('api.anthropic.com')) {
      calls++; const sent = JSON.parse(opts.body);
      return new Response(JSON.stringify({ model: 'claude-test', usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: 'tool_use', name: sent.tool_choice.name, input: { doc_type: 'bill_of_lading', summary: 'House B/L, telex release', hbl_no: 'NBAF2610333A', mbl_no: 'EGLV143661924442', container_no: 'EGHU3571618', seal_no: 'EMCGAF3685', vessel: 'EVER FRANK', voyage: '1245E', etd: '2026-11-12', eta: '2026-11-27', pos: ['600018'] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; }); process.env.ANTHROPIC_API_KEY = 'test';
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '20GP', status: 'shipped', fwd: { forwarder: 'Panda Logistics' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600018', product: 'Water teether', qty: 3540, cbm: 2.65, container_id: c.id, shipped: true });
  const bl = () => { const x = new FormData(); x.append('pos', `${s.id}|600018`); x.append('kind', 'Bill of lading'); x.append('file', new Blob([Buffer.from('%PDF RS logistics BL')], { type: 'application/pdf' }), 'BL NBAF2610333A.pdf'); return x; };
  const up = await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', headers: { cookie }, body: bl(), redirect: 'manual' });
  assert.equal(up.status, 303); assert.match(up.headers.get('location'), /#fwd-/);
  assert.equal(db.tables.fwd_updates.length, 1); const u = db.tables.fwd_updates[0];
  assert.equal(u.container_id, c.id); assert.equal(u.status, 'pending'); assert.equal(u.facts.hbl_no, 'NBAF2610333A');
  // the same B/L again: no second read
  await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', headers: { cookie }, body: bl(), redirect: 'manual' });
  assert.equal(db.tables.fwd_updates.length, 1); assert.equal(calls, 1);
  // accept → the tiles have the B/L numbers and the container
  await req(base, 'POST', `/admin/orders/shipping/fwd/${u.id}/accept`, { cookie, form: { v_hbl_no: 'NBAF2610333A', v_mbl_no: 'EGLV143661924442', v_container_no: 'EGHU3571618', v_eta: '2026-11-27', back: `/admin/orders/shipments/${c.id}` } });
  const pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(pg, /NBAF2610333A/); assert.match(pg, /EGLV143661924442/); assert.match(pg, /EGHU3571618/);
});

test('Customs draft (own 7501): classify the shipment products, 7501 lines with duty + 301 + China extra, defensible lower codes, info re-run, broker compare + keep', async (t) => {
  const realFetch = global.fetch; const calls = [];
  const ROWS = {
    '3924.10': [{ htsno: '3924.10.40.00', description: 'Tableware and kitchenware', general: '3.4%', footnotes: [{ value: 'See 9903.88.03.' }] }],
    '9503.00': [{ htsno: '9503.00.00.73', description: 'Toys for children under 3', general: 'Free', footnotes: [] }],
    '7009.10': [{ htsno: '7009.10.00.00', description: 'Rear-view mirrors for vehicles', general: '3.9%', footnotes: [{ value: 'See 9903.88.03.' }] }],
    '8516.79': [{ htsno: '8516.79.00.00', description: 'Other electrothermic appliances', general: '2.7%', footnotes: [] }],
    '9903.88.03': [{ htsno: '9903.88.03', description: 'Section 301', general: 'The duty provided in the applicable subheading + 25%' }],
  };
  const answers = {
    feeder: [{ hts: '3924.10.4000', title: 'Tableware of plastics', fit: 'strong', why: 'The feeder gives the set its essential character (GRI 3(b)).' }, { hts: '9503.00.0073', title: 'Toys under 3', fit: 'possible', why: 'If the rattle is the main item.' }, { hts: '8516.79.0000', title: 'Electrothermic', fit: 'weak', why: 'Not electric.' }],
    mirror: [{ hts: '7009.10.0000', title: 'Rear-view mirrors', fit: 'possible', why: 'Glass mirror for a vehicle.' }],
  };
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://hts.usitc.gov')) { const k = decodeURIComponent(u.split('keyword=')[1]); const hit = Object.keys(ROWS).find((x) => k.startsWith(x)); return new Response(JSON.stringify(hit ? ROWS[hit] : []), { status: 200 }); }
    if (u.startsWith('https://api.anthropic.com')) {
      const sent = JSON.parse(opts.body); calls.push(sent); const name = sent.tool_choice.name; const txt = JSON.stringify(sent.messages);
      const which = /mirror/i.test(txt) ? 'mirror' : 'feeder';
      const input = name === 'classify_product' ? { customs_description: which === 'mirror' ? 'Baby back-seat car mirror.' : 'Mesh feeder and rattle set for babies.', summary: which, candidates: answers[which], missing_facts: which === 'mirror' ? ['Mirror material: glass or acrylic'] : [] }
        : { codes: answers[which].map((c) => ({ hts: c.hts, matches: c.fit !== 'weak', fit: c.fit, why: c.why })) };
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name, input }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  process.env.ANTHROPIC_API_KEY = 'sk-test'; process.env.EMAIL_DEV_LOG = 'true'; Duty._cache.clear();
  const db = seedDb(); const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; Duty._cache.clear(); server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko' });
  const pf = await db.insert('products', { supplier_id: s.id, product_name: 'Self feeder and rattle set', supplier_sku: 'SFRS 001', unit_price: 0.68, currency: 'USD', status: 'Selected' });
  const pm = await db.insert('products', { supplier_id: s.id, product_name: 'Baby car mirror', supplier_sku: 'CMR 001', unit_price: 1.35, currency: 'USD', status: 'Selected' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '20GP', status: 'shipped', fwd: { hbl_no: 'NBAF2610333A', mbl_no: 'EGLV143661924442', vessel: 'EVER FRANK', voyage: '1245E', etd: '2026-11-12', eta: '2026-11-27', pod: 'Los Angeles' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600020', product: 'Self feeder and rattle set', sku: 'SFRS 001', qty: 5000, unit_price: 0.68, cartons: 167, gross_kg: 400, container_id: c.id, shipped: true });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600020', product: 'Baby car mirror', sku: 'CMR 001', qty: 500, unit_price: 1.35, cartons: 25, gross_kg: 58, container_id: c.id, shipped: true });
  // an earlier 7501 of another product carries the China-wide extra
  await db.insert('customs_entries', { entry_no: 'E-0', entry_date: '2026-10-01', status: 'saved', lines: [{ hts: '9503.00.0073', rate: 0, extras: [{ code: '9903.01.24', rate: 20, label: 'IEEPA' }], products: [] }], facts: {} });
  // start screen, then build
  let pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}/customs-draft`, { cookie })).text;
  assert.match(pg, /Prepare the draft/);
  assert.match((await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text, /customs-draft"[^>]*>Customs draft</);
  assert.equal((await req(base, 'POST', `/admin/orders/shipments/${c.id}/customs-draft/build`, { cookie, form: {} })).status, 303);
  const d = db.tables.customs_drafts[0]; assert.ok(d);
  const T = d.data.totals;
  assert.equal(T.value, 4075); // 5000 × 0.68 + 500 × 1.35
  // feeder: 3.4 + 25 (301) + 20 (China extra) on 3,400 · mirror 3.9 + 25 + 20 on 675
  assert.equal(T.duty, 141.93); assert.equal(T.s301, 1018.75); assert.equal(T.other, 815);
  assert.equal(T.mpf, 33.58); assert.equal(T.hmf, 5.09);
  const feeder = d.data.items.find((x) => x.sku === 'SFRS 001');
  assert.equal(feeder.code.hts, '3924.10.4000');
  const toy = feeder.alts.find((x) => x.hts === '9503.00.0073'); assert.equal(toy.total, 20); assert.equal(toy.save, 965.6); assert.ok(toy.ok);
  assert.ok(!feeder.alts.find((x) => x.hts === '8516.79.0000').ok, 'a weak code is never offered as a saving');
  assert.equal(T.save, 965.6);
  pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}/customs-draft`, { cookie })).text;
  assert.match(pg, /3924\.10\.4000/); assert.match(pg, /9903\.88\.03/); assert.match(pg, /9903\.01\.24/); assert.match(pg, /−\$965\.60/); assert.match(pg, /Mirror material: glass or acrylic/);
  assert.match(pg, /RSLC|EGLV143661924442/); assert.match(pg, /11\/27\/2026/);
  // info for the mirror: a file + note → re-classified with photos/docs and the note
  calls.length = 0;
  const fd = new FormData(); fd.append('product_id', pm.id); fd.append('note', 'Mirror is acrylic, shatter-proof.');
  fd.append('files', new Blob([Buffer.from('%PDF spec')], { type: 'application/pdf' }), 'CMR spec.pdf');
  assert.equal((await fetch(`${base}/admin/orders/shipments/${c.id}/customs-draft/info`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' })).status, 303);
  assert.ok(db.tables.supplier_documents.some((x) => x.product_id === pm.id && x.kind === 'customs' && x.name === 'CMR spec.pdf'));
  assert.equal(calls[0].tool_choice.name, 'classify_product'); assert.match(JSON.stringify(calls[0].messages), /Mirror is acrylic/); assert.match(JSON.stringify(calls[0].messages), /"type":"document"/);
  assert.equal(db.tables.customs_drafts[0].notes[pm.id], 'Mirror is acrylic, shatter-proof.');
  // the broker's 7501 comes in: feeder filed under 9503 (cheaper), mirror the same as ours
  await db.insert('customs_entries', { entry_no: '9T2-1', entry_date: '2026-11-28', status: 'saved', container_id: c.id, total: 2500, lines: [
    { hts: '9503.00.0073', rate: 0, extras: [{ code: '9903.01.24', rate: 20 }], products: [{ product_id: pf.id, duty: 680 }] },
    { hts: '7009.10.0000', rate: 3.9, extras: [{ code: '9903.88.03', rate: 25 }, { code: '9903.01.24', rate: 20 }], products: [{ product_id: pm.id, duty: 330.08 }] }], facts: {} });
  await req(base, 'POST', `/admin/orders/shipments/${c.id}/customs-draft/build`, { cookie, form: {} });
  const cmp = db.tables.customs_drafts[0].compare; assert.ok(cmp);
  const rf = cmp.rows.find((x) => x.product_id === pf.id); assert.equal(rf.broker.hts, '9503.00.0073'); assert.equal(rf.same, false); assert.ok(rf.diff < 0);
  assert.equal(cmp.rows.find((x) => x.product_id === pm.id).same, true);
  pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}/customs-draft`, { cookie })).text;
  assert.match(pg, /broker −\$/); assert.doesNotMatch(pg, /Draft the email/, 'no correction email when the broker filed lower');
  // keep the broker's code for the feeder → saved on the product
  await req(base, 'POST', `/admin/orders/shipments/${c.id}/customs-draft/keep`, { cookie, form: { product_id: pf.id, which: 'broker' } });
  const pr = await db.get('products', pf.id); assert.equal(pr.hts_verified_code, '9503000073'); assert.equal(pr.hts_declare_code, null);
  // a broker line filed higher than ours → correction email offered and sent
  const CD = require('../src/customs-draft');
  const mail = CD.correctionEmail(db.tables.customs_drafts[0].data, { rows: [{ ...rf, broker: { hts: '7009.10.0000', rate: 48.9, duty: 3000, entry: '9T2-1' }, diff: 1354.4, same: false }] }, { shipment: 'NB0027' });
  assert.match(mail.body, /filed 7009\.10\.0000 \(48\.9%\), we propose 3924\.10\.4000/); assert.match(mail.body, /post-summary correction/);
  assert.equal((await req(base, 'POST', `/admin/orders/shipments/${c.id}/customs-draft/email`, { cookie, form: { to: 'chb@broker.test', subject: mail.subject, body: mail.body } })).status, 303);
  assert.ok(db.tables.customs_drafts[0].correction_sent_at);
});

test('shipment "What\'s in it": SKU hover shows HTS history, warns when this 7501 changes the code, falls back to last used', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Coooko' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', fwd: {} });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600015', sku: 'IBSSP 001', product: 'Baby Bath Support - Pink', qty: 2002, container_id: c.id, shipped: true });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600015', sku: 'GK 001', product: 'Grooming Kit', qty: 4020, container_id: c.id, shipped: true });
  const bath = await db.insert('products', { supplier_id: s.id, product_name: 'Baby Bath Support - Pink', supplier_sku: 'IBSSP 001', hts_verified_code: '3924905650' });
  const gk = await db.insert('products', { supplier_id: s.id, product_name: 'Grooming Kit', supplier_sku: 'GK 001' });
  const ln = (hts, rate, pid, code, per_pc) => ({ hts, rate, extras: [{ rate: 25, label: 'Section 301' }], products: [{ product_id: pid, code, per_pc, po: '500011' }] });
  await db.insert('customs_entries', { entry_no: '9T2-1', entry_date: '2026-09-12', status: 'saved', facts: {}, lines: [ln('3924.90.5650', 3.4, bath.id, 'IBSSP 001', 0.412), ln('9603.29.0000', 0, gk.id, 'GK 001', 0.318)] });
  await db.insert('customs_entries', { entry_no: '9T2-2', entry_date: '2026-11-26', status: 'pending', container_id: c.id, facts: {}, lines: [{ hts: '3922.10.0000', rate: 3.4, extras: [{ rate: 25 }], products: [{ product_id: bath.id, code: 'IBSSP 001', po: '600015' }] }] });
  const pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(pg, /HTS history · IBSSP 001/); assert.match(pg, /This 7501 uses 3922\.10\.0000 — last import used 3924\.90\.5650/);
  assert.match(pg, /⚠ changed/); assert.match(pg, /28\.4% total/); assert.match(pg, /\$0\.412/);
  assert.match(pg, /9603\.29\.0000<\/span><div class="sub">last used Sep 12/);
  assert.equal((pg.match(/⚠ changed/g) || []).length, 1);
  assert.match(pg, /HTS code changed/); assert.match(pg, /Last import<\/span><b class="cu-mono">3924\.90\.5650<\/b><span class="hc-r">28\.4% total/); assert.match(pg, /Same total duty rate/);
});

test('7501 line without item codes: add products by hand (split by PO value, pieces from the PO when the 7501 is in kg), remove again', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Coooko' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', fwd: {} });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600015', sku: 'GK 001', product: 'Grooming Kit 14pc', qty: 4020, unit_price: 1, container_id: c.id });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600015', sku: 'GKP 001', product: 'Grooming kit 14 piece set - pink', qty: 6000, unit_price: 1, container_id: c.id });
  const gk = await db.insert('products', { supplier_id: s.id, product_name: 'Grooming Kit 14pc', supplier_sku: 'GK 001' });
  const gkp = await db.insert('products', { supplier_id: s.id, product_name: 'Grooming kit 14 piece set - pink', supplier_sku: 'GKP 001' });
  const e = await db.insert('customs_entries', { entry_no: '9T2-9', status: 'pending', container_id: c.id, facts: {}, lines: [{ no: '001', description: 'NAILFILES', hts: '8214.20.3000', rate: 4, extras: [{ rate: 20 }], qty: 2666, unit: 'KG', value: 10420, duty: 2500.8, mpf: 0, hmf: 0, pos: [], products: [] }] });
  const post = async (form) => JSON.parse((await req(base, "POST", `/admin/logistics/customs/${e.id}/link`, { cookie, form })).text);
  let j = await post({ line: '001', i: '0', product: gk.id });
  assert.equal(j.ok, true, j.error);
  j = await post({ line: '001', i: '1', product: gkp.id });
  const ps = db.tables.customs_entries.find((x) => x.id === e.id).lines[0].products;
  assert.deepEqual(ps.map((p) => p.code), ['GK 001', 'GKP 001']);
  assert.deepEqual(ps.map((p) => p.qty), [4020, 6000]);   // pieces from the PO, not kg
  assert.equal(Math.round(ps[0].duty + ps[1].duty), 2501); assert.equal(ps[0].per_pc, 0.25);
  assert.equal((await post({ line: '001', i: '1', product: gkp.id })).ok, true);   // index 1 exists → a change, not a duplicate add
  j = await post({ line: '001', i: '0', remove: '1' });
  assert.deepEqual(db.tables.customs_entries.find((x) => x.id === e.id).lines[0].products.map((p) => p.code), ['GKP 001']);
});

test('7501: a colour variant in the container is suggested on the line with its sibling; removed stays removed', async (t) => {
  const db = seedDb();
  const s = await db.insert('suppliers', { name: 'Coooko' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', fwd: {} });
  const o1 = await db.insert('plan_orders', { supplier_id: s.id, po: '600015', sku: 'GK 001', product: 'Lulyboo Baby Health and Grooming Kit 14pc Set', qty: 4020, unit_price: 1, container_id: c.id });
  const o2 = await db.insert('plan_orders', { supplier_id: s.id, po: '600015', sku: 'GKP 001', product: 'Grooming kit 14 piece set - pink', qty: 6000, unit_price: 1, container_id: c.id });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600015', sku: 'IBSSP 001', product: 'Baby Bath Support - Pink', qty: 2002, container_id: c.id });
  const gk = await db.insert('products', { supplier_id: s.id, product_name: 'Lulyboo Baby Health and Grooming Kit 14pc Set', supplier_sku: 'GK 001' });
  await db.insert('products', { supplier_id: s.id, product_name: 'Grooming kit 14 piece set - pink', supplier_sku: 'GKP 001' });
  const CU = require('../src/customs');
  const lines = [{ no: '001', hts: '8214.20.3000', qty: 2666, unit: 'KG', duty: 1000, value: 10000, products: [{ code: 'GK 001', how: 'sku', product_id: gk.id, name: gk.product_name, supplier_id: s.id, line_id: o1.id, qty: 4020, unit_price: 1 }] }];
  await CU.variants(db, lines, c.id);
  assert.deepEqual(lines[0].products.map((p) => [p.code, p.how, !!p.variant]), [['GK 001', 'sku', false], ['GKP 001', 'name', true]]);
  assert.equal(lines[0].products[1].line_id, o2.id); assert.equal(Math.round(lines[0].products[1].duty), 599);
  // the bath support is a different item: not suggested
  assert.equal(lines[0].products.length, 2);
  lines[0].products.pop(); lines[0].skip = [o2.id];
  await CU.variants(db, lines, c.id);
  assert.equal(lines[0].products.length, 1);
});

test('a line in a container that has not sailed is never "shipped": supplier docs, receipts and moves keep it on Load containers', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const SD = require('../src/shipdocs');
  const s = await db.insert('suppliers', { name: 'Hooks Co' });
  const old = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'planned' });
  const mk = (sku, extra = {}) => db.insert('plan_orders', { supplier_id: s.id, po: '600030', sku, product: `Heart Hook ${sku}`, qty: 5000, cbm: 3.5, port: 'CNNGB', ready_date: '2026-11-23', container_id: c.id, ...extra });
  const a = await mk('HHHP 001'); const b = await mk('HHHC 001'); const x = await mk('HHH 001', { shipped: true });   // already wrongly shipped
  // 1) the supplier sends CI & PL before loading: the lines stay open
  const sc = await db.insert('ship_confirmations', { supplier_id: s.id, container_id: c.id, pos: ['600030'], order_ids: [a.id, b.id], status: 'requested', planned: [] });
  await SD.receive(db, {}, sc, { by: 'test', quiet: true, files: [{ name: 'CI PL 600030.xlsx', type: 'application/vnd.ms-excel', buffer: Buffer.from('x'), kind: 'Packing list' }] });
  assert.ok(!(await db.get('plan_orders', a.id)).shipped, 'packing list before loading does not ship the line');
  // 2) the load page shows all three, and heals the wrongly shipped one
  const pg = (await req(base, 'GET', '/admin/logistics/planning/load?port=CNNGB', { cookie })).text;
  assert.match(pg, /HHH 001|Heart Hook HHH 001/); assert.equal((await db.get('plan_orders', x.id)).shipped, false);
  // 3) moving a line out of a shipped container into a planned one re-opens it
  const y = await db.insert('plan_orders', { supplier_id: s.id, po: '600031', product: 'Hook', qty: 10, cbm: 1, port: 'CNNGB', container_id: old.id, shipped: true });
  await req(base, 'POST', `/admin/logistics/planning/line/${y.id}/move`, { cookie, form: { container_id: c.id } });
  assert.equal((await db.get('plan_orders', y.id)).container_id, c.id); assert.equal((await db.get('plan_orders', y.id)).shipped, false);
});

test('ready-to-ship check: one email per supplier 5 days before shipping, reminder, AI-read reply, apply new date, PO chip + dashboard', async (t) => {
  const db = seedDb();
  const { server, base, config } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const RC = require('../src/readycheck'); const PL = require('../src/planning');
  process.env.RESEND_API_KEY = 're_test';
  const realFetch = global.fetch; const sent = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/emails')) { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'em' }), { status: 200 }); }
    if (String(url).startsWith('https://api.anthropic.com')) { const b = JSON.parse(opts.body); return new Response(JSON.stringify({ model: 'x', usage: {}, content: [{ type: 'tool_use', name: b.tool_choice.name, input: { ready_ok: false, new_date: PL.addDays(PL.today(), 9), inspection_date: PL.addDays(PL.today(), 6), summary: 'Packaging late; ready later.' } }] }), { status: 200 }); }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; delete process.env.ANTHROPIC_API_KEY; });
  const T = PL.today(); const D = (n) => PL.addDays(T, n);
  const s = await db.insert('suppliers', { name: 'Coooko', email: 'lin@coooko.cn' });
  const s2 = await db.insert('suppliers', { name: 'Benno', email: 'sales@benno.cn' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'booked', loading_date: D(4) });
  const a = await db.insert('plan_orders', { supplier_id: s.id, po: '600030', product: 'Heart Hook - Pink', qty: 8040, cbm: 5, ready_date: D(-3), container_id: c.id });   // ships on the CY date
  const b = await db.insert('plan_orders', { supplier_id: s.id, po: '600031', product: 'Heart Hook - Cream', qty: 5040, cbm: 3, ready_date: D(5) });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600040', product: 'Later', qty: 1, ready_date: D(12) });   // too far
  await db.insert('plan_orders', { supplier_id: s2.id, po: '200013', product: 'Sun Shade', qty: 5016, cbm: 12, ready_date: D(2) });
  await db.insert('plan_orders', { supplier_id: s2.id, po: '200001', product: 'Old', qty: 1, ready_date: D(-30) });   // long overdue: not on the dashboard
  await db.insert('inspections', { ref: 'LBI-T1', supplier_id: s.id, pos: ['600031'], status: 'scheduled', inspection_date: D(3) });
  const nine = new Date(`${T}T02:00:00Z`);   // 10:00 China
  let r = await RC.runReadyChecks({ db, config, at: nine });
  assert.equal(r.sent, 2); assert.equal(sent.length, 2);
  const m = sent.find((x) => /600030/.test(x.subject));
  assert.match(m.subject, /Ready-to-ship confirmation — PO 600030, 600031 \(.+\) \[LBR-[A-Z0-9]{5}\]/); assert.ok(m.cc.includes('marsel@lulyboo.com'));
  assert.match(m.text, /Inspection for PO 600030/); assert.doesNotMatch(m.text, /Inspection for PO 600030, 600031/); assert.match(m.text, /PO 600031: inspection booked for/);
  assert.doesNotMatch(m.text, /600040/);
  r = await RC.runReadyChecks({ db, config, at: nine }); assert.equal(r.sent, 0, 'not twice');
  // no reply 2 days later → one reminder
  const k = db.tables.ready_checks.find((x) => x.supplier_id === s.id);
  k.sent_at = new Date(Date.now() - 2.5 * 864e5).toISOString();
  r = await RC.runReadyChecks({ db, config, at: nine }); assert.equal(r.reminded, 1); assert.match(sent.at(-1).subject, /^Reminder: ready-to-ship/);
  r = await RC.runReadyChecks({ db, config, at: nine }); assert.equal(r.reminded, 0);
  // the reply comes back: new date + inspection date
  process.env.ANTHROPIC_API_KEY = 'test';
  const out = await RC.handleEmail({ db, config, from: 'lin@coooko.cn', subject: `RE: ${k.subject}`, text: 'Sorry, packaging is late.' });
  assert.equal(out.status, 'changed');
  const po = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=600031`, { cookie })).text;
  assert.match(po, /rc-chip bad[^>]*>✉ New date/); assert.match(po, /Apply /);
  const dash = (await req(base, 'GET', '/admin', { cookie })).text;
  assert.match(dash, /Shipping in the next 7 days/); assert.match(dash, /Booked · CY/); assert.match(dash, /No container/); assert.doesNotMatch(dash, /600040/); assert.doesNotMatch(dash, /200001/);
  assert.match(dash, /Ready-to-ship: no reply or a new date/);
  // switch: hide booked POs (remembered in a cookie)
  const sw = await req(base, 'GET', '/admin/orders/ready/booked?hide=1', { cookie });
  assert.equal(sw.status, 303); assert.match(sw.cookies.join(';'), /ss_hide_booked=1/);
  const hid = (await req(base, 'GET', '/admin', { cookie: `${cookie}; ss_hide_booked=1` })).text;
  assert.match(hid, /ss-sw on/); assert.doesNotMatch(hid, /Booked · CY/); assert.match(hid, /No container/);
  assert.equal((await req(base, 'POST', `/admin/orders/ready/${k.id}/apply`, { cookie, form: { back: '/admin' } })).status, 303);
  assert.equal((await db.get('plan_orders', b.id)).ready_date, D(9)); assert.equal((await db.get('ready_checks', k.id)).status, 'applied');
  // quick follow-up by hand
  assert.equal((await req(base, 'POST', '/admin/orders/ready/send', { cookie, form: { supplier: s2.id, po: '200013', kind: 'followup', back: '/admin' } })).status, 303);
  assert.match(sent.at(-1).subject, /^Status update — PO 200013 \[LBR-/);
  // follow-up from the popup: edited text and subject (code kept), shown under the button with its status
  const dash2 = (await req(base, 'GET', '/admin', { cookie })).text;
  assert.match(dash2, /data-open-dialog="fu-/); assert.match(dash2, /<textarea name="body" rows="14">Dear Benno,/); assert.match(dash2, /fu-meta [a-z]*" tabindex="0" data-popcard>[A-Z][a-z]{2} \d+ · sent/);
  assert.equal((await req(base, 'POST', '/admin/orders/ready/send', { cookie, form: { supplier: s2.id, po: '200013', kind: 'followup', to: 'sales@benno.cn', cc: 'marsel@lulyboo.com', subject: 'Quick check on PO 200013', body: 'Hi, any news on the sun shades?', code: 'LBR-ABCDE', back: '/admin' } })).status, 303);
  assert.equal(sent.at(-1).subject, 'Quick check on PO 200013 [LBR-ABCDE]'); assert.equal(sent.at(-1).text, 'Hi, any news on the sun shades?');
  assert.ok(db.tables.ready_checks.some((x) => x.code === 'LBR-ABCDE' && x.kind === 'followup'));
  void a;
});

test('inspection messages: a booking proposal added by hand is read, waits for an answer; Approve sends the email and sets date, fee and their ID', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  process.env.RESEND_API_KEY = 're_test'; process.env.ANTHROPIC_API_KEY = 'test';
  const realFetch = global.fetch; const sent = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/emails')) { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'em' }), { status: 200 }); }
    if (String(url).startsWith('https://api.anthropic.com')) { const b = JSON.parse(opts.body); return new Response(JSON.stringify({ model: 'x', usage: {}, content: [{ type: 'tool_use', name: b.tool_choice.name, input: { sender_role: 'inspection_company', message_type: 'quote', needs_reply: true, proposed_date: '2026-12-01', fee_amount: 187.13, fee_currency: 'USD', fee_breakdown: 'USD150 × 1 man-day + travel USD26.54 + 6% VAT', their_ref: '1994558', sample_size: 125, asks: ['Approve Dec 1', 'Product specification file', 'Accept Intertek T&C'], pos: ['700017'], summary: 'Intertek can inspect on Dec 1 for USD 187.13.' } }] }), { status: 200 }); }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; delete process.env.ANTHROPIC_API_KEY; });
  const s = await db.insert('suppliers', { name: 'Dongguan Xing Fuming', email: 'sales@xfm.cn' });
  const co = await db.insert('inspection_companies', { name: 'Intertek', email: 'nikki.huang@intertek.com' });
  const spec = await db.insert('plan_files', { supplier_id: s.id, name: 'SSBSP 001 spec sheet.pdf', path: 'p/spec.pdf', kind: 'Product spec', pos: ['700017'], content_type: 'application/pdf' });
  await db.docs.upload('p/spec.pdf', Buffer.from('%PDF spec'), 'application/pdf');
  const i = await db.insert('inspections', { ref: 'LBI-7Q2K', supplier_id: s.id, company_id: co.id, pos: ['700017'], type: 'psi', status: 'requested', inspection_date: '2026-11-19', confirm_days: 7, log: [], created_at: new Date().toISOString() });
  const url = `/admin/orders/inspections/${i.id}`;
  // added by hand: pasted email text
  assert.equal((await req(base, 'POST', `${url}/ingest`, { cookie, form: { text: 'From: Nikki Huang <nikki.huang@intertek.com>\nSubject: Inspection for lulyboo- PO700017- ID 1994558 12/01\n\nWe plan to arrange on Dec-01st, is it ok? Cost USD187.13', back: url } })).status, 303);
  let x = await db.get('inspections', i.id);
  assert.equal(x.inspection_date, '2026-11-19', 'a proposal is not applied by itself');
  const m = x.messages[0]; assert.equal(m.status, 'open'); assert.equal(m.role, 'inspector'); assert.equal(m.ai.fee, 187.13); assert.equal(m.ai.their_ref, '1994558');
  const pg = (await req(base, 'GET', url, { cookie })).text;
  assert.match(pg, /1 to answer/); assert.match(pg, /Answer…/); assert.match(pg, /Dec 1 <i>\(we asked Nov 19\)<\/i>/);
  assert.match(pg, /Dear Nikki,/); assert.match(pg, /We confirm the pre-shipment inspection \(PSI\) for PO 700017 on Tuesday, December 1, 2026, and the quotation of USD 187\.13/);
  assert.match(pg, new RegExp(`name="attach" value="${spec.id}" checked`));
  // Approve & send
  const d = await (async () => { const IN = require('../src/inspections'); return IN.replyDraft(db, x, m, 'approve'); })();
  assert.equal((await req(base, 'POST', `${url}/reply`, { cookie, form: { msg: m.id, action: 'approve', date: '2026-12-01', fee: '187.13', to: d.to.join(', '), cc: d.cc.join(', '), subject: d.subject, body: d.body, attach: spec.id, back: url } })).status, 303);
  const e = sent.at(-1); assert.deepEqual(e.to, ['nikki.huang@intertek.com']); assert.ok(e.cc.includes('marsel@lulyboo.com')); assert.match(e.subject, /^Re: Inspection for lulyboo- PO700017- ID 1994558 12\/01 \[LBI-7Q2K\]$/);
  assert.equal(e.attachments.length, 1);
  x = await db.get('inspections', i.id);
  assert.equal(x.inspection_date, '2026-12-01'); assert.equal(x.fee_quoted, 187.13); assert.equal(x.their_ref, '1994558'); assert.equal(x.status, 'scheduled');
  assert.equal(x.messages[0].status, 'approved'); assert.equal(x.messages[1].dir, 'out');
  assert.doesNotMatch((await req(base, 'GET', url, { cookie })).text, /to answer/);
});

test('warehouse: delivery email matched by container no., plan to confirm, unmatched → To assign, confirm reply, documents asked after delivery', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  process.env.RESEND_API_KEY = 're_test'; process.env.ANTHROPIC_API_KEY = 'test';
  const WH = require('../src/warehouse'); const PL = require('../src/planning');
  const today = WH.laNow().day; const D = (n) => PL.addDays(today, n);
  let ai = {}; const realFetch = global.fetch; const sent = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/emails')) { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'em' }), { status: 200 }); }
    if (String(url).startsWith('https://api.anthropic.com')) { const b = JSON.parse(opts.body); return new Response(JSON.stringify({ model: 'x', usage: {}, content: [{ type: 'tool_use', name: b.tool_choice.name, input: ai }] }), { status: 200 }); }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; delete process.env.ANTHROPIC_API_KEY; });
  const s = await db.insert('suppliers', { name: 'Coooko' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'TCLU9707538', fwd: { mbl_no: 'ONEYNB6BEHN79800', eta: D(-3), ata: D(-3), arrived: true } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600015', product: 'Kit', qty: 100, cartons: 50, cbm: 5, container_id: c.id, shipped: true });
  // 1) CC'd to warehouse@: matched by the container number in the subject
  ai = { mbl_no: 'ONEYNB6BEHN79800', lfd: D(4), port_appt: D(3), delivery_date: D(4), delivery_time: '8:30am', trucker: 'AFTY LAX', needs_confirmation: true, is_delivery: true, summary: 'Port appt, deliver 8:30am — please confirm' };
  let out = await WH.handleEmail({ db, config: { publicUrl: 'http://x' }, from: 'AFTY LAX – ANNIE YANG <annie.yang@lax.aftyusa.com>', subject: 'RE: DUTY CONFIRMATION [Container#TCLU9707538] NB0025', text: 'Please find the deliver plan… LFD 12/01' });
  assert.equal(out.matched, true);
  let x = await db.get('plan_containers', c.id);
  assert.equal(x.delivery.date, D(4)); assert.equal(x.delivery.time, '8:30am'); assert.equal(x.delivery.lfd, D(4)); assert.equal(x.delivery.status, 'to_confirm'); assert.equal(x.delivery.contact, 'annie.yang@lax.aftyusa.com');
  // 2) a later email from the same trucker with no numbers → the only container they're delivering
  ai = { delivery_time: '10:00am', is_delivery: true, summary: 'Moved to 10am' };
  out = await WH.handleEmail({ db, config: {}, from: 'Mandy <mandy.yu@lax.aftyusa.com>', subject: 'delivery time', text: 'we can do 10am instead' });
  assert.equal(out.matched, true); assert.equal((await db.get('plan_containers', c.id)).delivery.time, '10:00am');
  // 3) unknown → To assign, then assigned by hand
  ai = { container_no: 'ZZZU0000001', is_delivery: true, summary: 'Deliver Friday' };
  out = await WH.handleEmail({ db, config: {}, from: 'ops@other-trucker.com', subject: 'Delivery Friday', text: 'container ZZZU0000001' });
  assert.equal(out.matched, false);
  const st = db.tables.settings[0]; assert.equal(st.warehouse_inbox.length, 1);
  let pg = (await req(base, 'GET', '/admin/warehouse', { cookie })).text;
  assert.match(pg, /To assign/); assert.match(pg, /Confirm…/); assert.match(pg, /10:00am/); assert.match(pg, /warehouse@in\.lulyboo\.space/);
  ai = { delivery_date: D(5), summary: 'Deliver Friday' };
  assert.equal((await req(base, 'POST', `/admin/warehouse/inbox/${st.warehouse_inbox[0].id}/assign`, { cookie, form: { container: c.id } })).status, 303);
  assert.equal(db.tables.settings[0].warehouse_inbox.length, 0); assert.equal((await db.get('plan_containers', c.id)).delivery.date, D(5));
  // 4) confirm the plan: reply goes to the trucker, replies come back to warehouse@
  assert.equal((await req(base, 'POST', `/admin/warehouse/${c.id}/confirm`, { cookie, form: { to: 'annie.yang@lax.aftyusa.com', cc: 'marsel@lulyboo.com', subject: 'RE: DUTY CONFIRMATION', body: 'Hi Annie,\n\nConfirmed.' } })).status, 303);
  assert.deepEqual(sent.at(-1).to, ['annie.yang@lax.aftyusa.com']); assert.ok([].concat(sent.at(-1).reply_to).includes('warehouse@in.lulyboo.space'));
  assert.equal((await db.get('plan_containers', c.id)).delivery.status, 'confirmed');
  // 5) delivered yesterday, POD + receipt missing → the person receiving it is asked at 10:00 LA, once
  await req(base, 'POST', `/admin/warehouse/${c.id}/plan`, { cookie, form: { resp_name: 'Jess', resp_email: 'jess@lulyboo.com' } });
  await db.update('plan_containers', { id: c.id }, { delivered_at: `${D(-1)}T12:00:00Z` });
  const ten = new Date(`${today}T18:30:00Z`);   // 10:30 in Los Angeles
  const r1 = await WH.runWarehouse({ db, config: { publicUrl: 'http://x' }, at: ten }); assert.equal(r1.docs, 1);
  assert.deepEqual(sent.at(-1).to, ['jess@lulyboo.com']); assert.match(sent.at(-1).subject, /Please upload Proof of delivery \+ Warehouse receipt/);
  assert.equal((await WH.runWarehouse({ db, config: {}, at: ten })).docs, 0, 'not again the same day');
  pg = (await req(base, 'GET', '/admin/warehouse', { cookie })).text;
  assert.match(pg, /Documents to collect/); assert.match(pg, /Proof of delivery missing/);
});

test('PO placement: PO sent from po@ waits; supplier proposes changes (highlighted); accept + send updated PO; confirm with signed PO + PI; approve → Purchase orders; bell count', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  process.env.RESEND_API_KEY = 're_test'; process.env.ANTHROPIC_API_KEY = 'test';
  const PC = require('../src/placement');
  let ai = {}; const realFetch = global.fetch; const sent = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/emails')) { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'em' }), { status: 200 }); }
    if (String(url).startsWith('https://api.anthropic.com')) { const b = JSON.parse(opts.body); return new Response(JSON.stringify({ model: 'x', usage: {}, content: [{ type: 'tool_use', name: b.tool_choice.name, input: ai }] }), { status: 200 }); }
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; delete process.env.ANTHROPIC_API_KEY; });
  const s = await db.insert('suppliers', { name: 'Ningbo Kean', email: 'sales@nbkean.com' });
  const file = (name) => ({ name, type: 'text/csv', buffer: Buffer.from('PO,SKU,Qty,Price\n900031,LB-101,1000,2.10\n900031,LB-102,500,3.40\n') });
  // 1) our PO goes out from po@ (orders@ in Bcc)
  ai = { supplier_name: 'Ningbo Kean', orders: [
    { po: '900031', sku: 'LB-101', product: 'Baby bib', qty: 1000, unit_price: 2.1, currency: 'USD', ready_date: '2027-01-20' },
    { po: '900031', sku: 'LB-102', product: 'Burp cloth', qty: 500, unit_price: 3.4, currency: 'USD', ready_date: '2027-01-20' }] };
  let out = await PC.handleEmail({ db, config: {}, from: 'Lulyboo PO <po@lulyboo.com>', to: 'Amy <sales@nbkean.com>', subject: 'PO 900031', text: 'Please confirm.', files: [file('PO 900031.csv')] });
  assert.equal(out.handled, true);
  let p = db.tables.po_placements[0];
  assert.equal(p.status, 'awaiting'); assert.equal(p.supplier_id, s.id); assert.equal(p.lines.length, 2); assert.equal(db.tables.plan_orders?.length || 0, 0, 'nothing in Purchase orders yet');
  // our forward to orders@ only stays the Import orders path
  assert.equal((await PC.handleEmail({ db, config: {}, from: 'marsel@lulyboo.com', to: 'orders@in.lulyboo.space', subject: 'Fwd: PO 900099', text: '', files: [file('PO 900099.csv')] })).handled, false);
  // 2) the supplier proposes changes: price on LB-101, a new ready date for all
  ai = { agrees: false, changes: [{ line: 'LB-101', field: 'unit_price', to: '2.25' }], general_ready_date: '2027-02-05', questions: ['Can we ship LB-102 in 2 cartons sizes?'], summary: 'Price up on LB-101, ready Feb 5' };
  out = await PC.handleEmail({ db, config: {}, from: 'Amy <amy@nbkean.com>', subject: 'RE: PO 900031', text: 'New price 2.25 and ready Feb 5', files: [] });
  p = db.tables.po_placements[0];
  assert.equal(out.status, 'changes'); assert.equal(p.proposed[0].changes.length, 2); assert.equal(p.proposed[1].changes.length, 1);
  let cnt = JSON.parse((await req(base, 'GET', '/admin/notifications/count.json', { cookie })).text);
  assert.equal(cnt.unread, 1, "the changes note (PO-sent note cleared by the reply)");
  let pg = (await req(base, 'GET', `/admin/orders/placement/${p.id}`, { cookie })).text;
  assert.match(pg, /pl-ch/); assert.match(pg, /2\.25/); assert.match(pg, /pl-hist/);
  assert.match((await req(base, 'GET', '/admin/orders/placement', { cookie })).text, /Needs your decision/);
  assert.match((await req(base, 'GET', '/admin/orders', { cookie })).text, /nt-bell/);
  // approve is blocked while changes are open
  await req(base, 'POST', `/admin/orders/placement/${p.id}/approve`, { cookie, form: {} });
  assert.equal(db.tables.po_placements[0].status, 'changes');
  // 3) accept the price, keep our own date on LB-101 (untick 0:1) → version 2, then send it back with the PDF
  assert.equal((await req(base, 'POST', `/admin/orders/placement/${p.id}/accept`, { cookie, form: new URLSearchParams([['pick', '0:0'], ['pick', '1:0']]) })).status, 303);
  p = db.tables.po_placements[0];
  assert.equal(p.version, 2); assert.equal(p.lines[0].unit_price, 2.25); assert.equal(p.lines[0].ready_date, '2027-01-20'); assert.equal(p.lines[1].ready_date, '2027-02-05');
  await req(base, 'POST', `/admin/orders/placement/${p.id}/send`, { cookie, form: { to: 'amy@nbkean.com', cc: 'marsel@lulyboo.com', subject: 'RE: PO 900031 — updated PO', body: 'Hi Amy,\n\nUpdated PO attached.', attach_pdf: '1', status: 'awaiting' } });
  assert.deepEqual(sent.at(-1).to, ['amy@nbkean.com']); assert.ok(sent.at(-1).attachments?.length, 'PO PDF attached'); assert.ok([].concat(sent.at(-1).reply_to).includes('po@lulyboo.com'));
  assert.equal(db.tables.po_placements[0].status, 'awaiting');
  // 4) they confirm with signed PO + PI
  ai = { agrees: true, changes: [], docs: [{ file_name: 'PO900031 signed.pdf', type: 'signed_po' }, { file_name: 'PI-2231.pdf', type: 'pi' }], summary: 'Confirmed, signed PO and PI attached' };
  const pdf = (name) => ({ name, type: 'application/pdf', buffer: Buffer.from('%PDF-1.4 test') });
  out = await PC.handleEmail({ db, config: {}, from: 'amy@nbkean.com', subject: 'RE: PO 900031', text: 'Confirmed', files: [pdf('PO900031 signed.pdf'), pdf('PI-2231.pdf')] });
  p = db.tables.po_placements[0];
  assert.equal(out.status, 'confirmed'); assert.ok(p.docs.signed_po); assert.ok(p.docs.pi);
  // 5) approve → Purchase orders
  assert.equal((await req(base, 'POST', `/admin/orders/placement/${p.id}/approve`, { cookie, form: {} })).status, 303);
  assert.equal(db.tables.po_placements[0].status, 'approved');
  const pos = db.tables.plan_orders.filter((o) => o.po === '900031');
  assert.equal(pos.length, 2); assert.equal(pos.find((o) => o.sku === 'LB-101').unit_price, 2.25);
  // the bell's "Needs your action" is empty for this PO now
  assert.ok(db.tables.notifications.filter((n) => n.ref === p.id).every((n) => n.done_at));
  pg = (await req(base, 'GET', '/admin/notifications', { cookie })).text;
  assert.match(pg, /Nothing waiting for you/);
});

test('ask the forwarder for a status update: draft to the forwarder + CC, sent with reply-to shipments@, date kept on the container', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  process.env.RESEND_API_KEY = 're_test';
  const realFetch = global.fetch; const sent = [];
  global.fetch = async (url, opts) => { if (String(url).startsWith('https://api.resend.com/emails')) { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'em' }), { status: 200 }); } return realFetch(url, opts); };
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; });
  const fw = await db.insert('forwarders', { company: 'Panda', contact_name: 'Cindy Liu', email: 'cindy@pandalogistics.cn', cc: 'ops@pandalogistics.cn', active: true });
  const s = await db.insert('suppliers', { name: 'Kean' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: 'LCL', status: 'booked', fwd: { forwarder: 'Panda', forwarder_id: fw.id, booking: 'YN0014', etd: '2026-12-02', pol: 'Yantian' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '800019', product: 'Bib', qty: 10, container_id: c.id });
  const j = JSON.parse((await req(base, 'GET', `/admin/logistics/planning/containers/${c.id}/ask-update`, { cookie })).text);
  assert.equal(j.ok, true); assert.equal(j.draft.to, 'cindy@pandalogistics.cn'); assert.equal(j.draft.cc, 'ops@pandalogistics.cn, marsel@lulyboo.com');
  assert.match(j.draft.subject, /Booking YN0014 · PO 800019/); assert.match(j.draft.body, /^Dear Cindy Liu,/); assert.match(j.draft.body, /received at the CFS/);
  const r = JSON.parse((await req(base, 'POST', `/admin/logistics/planning/containers/${c.id}/ask-update`, { cookie, form: { to: 'cindy@pandalogistics.cn, ops2@pandalogistics.cn', cc: j.draft.cc, subject: j.draft.subject, body: j.draft.body } })).text);
  assert.equal(r.ok, true);
  assert.deepEqual(sent.at(-1).to, ['cindy@pandalogistics.cn', 'ops2@pandalogistics.cn']); assert.ok([].concat(sent.at(-1).reply_to).some((x) => /^shipments@/.test(x)));
  assert.equal((await db.get('plan_containers', c.id)).fwd.asked.length, 1);
  assert.equal(JSON.parse((await req(base, 'GET', `/admin/logistics/planning/containers/${c.id}/ask-update`, { cookie })).text).draft.asked.to, 'cindy@pandalogistics.cn, ops2@pandalogistics.cn');
});

test('forwarders: several contacts with title and role; Main → email, Copy → cc; old quick add still works; edit popup', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const form = new URLSearchParams([['company', 'Affinity Shipping'], ['notes', ''], ['active', '1'],
    ['c_name', 'Oscar Tsai'], ['c_title', 'Sales manager'], ['c_email', 'Oscar.Tsai@lax.aftyusa.com'], ['c_phone', '909-378-2888'], ['c_role', 'main'],
    ['c_name', 'Annie Yang'], ['c_title', 'Import ops'], ['c_email', 'annie.yang@lax.aftyusa.com'], ['c_phone', ''], ['c_role', 'cc'],
    ['c_name', 'Ops desk'], ['c_title', 'Trucking'], ['c_email', 'op@lax.aftyusa.com'], ['c_phone', ''], ['c_role', 'other'],
    ['c_name', ''], ['c_title', ''], ['c_email', ''], ['c_phone', ''], ['c_role', 'other']]);
  assert.equal((await req(base, 'POST', '/admin/logistics/forwarders', { cookie, form })).status, 303);
  const f = db.tables.forwarders[0];
  assert.equal(f.contacts.length, 3); assert.equal(f.email, 'oscar.tsai@lax.aftyusa.com'); assert.equal(f.cc, 'annie.yang@lax.aftyusa.com'); assert.equal(f.contact_name, 'Oscar Tsai'); assert.equal(f.phone, '909-378-2888');
  const pg = (await req(base, 'GET', '/admin/logistics/forwarders', { cookie })).text;
  assert.match(pg, new RegExp(`id="fw-ed-${f.id}"`)); assert.match(pg, /\+2 more/); assert.match(pg, /Import ops/); assert.match(pg, /data-open-dialog="fw-new"/);
  // no Main picked → the first contact with an email becomes Main
  const f2 = new URLSearchParams([['company', 'Affinity Shipping'], ['active', '1'], ['c_name', 'Annie'], ['c_title', ''], ['c_email', 'annie.yang@lax.aftyusa.com'], ['c_phone', ''], ['c_role', 'cc']]);
  await req(base, 'POST', `/admin/logistics/forwarders/${f.id}`, { cookie, form: f2 });
  assert.equal(db.tables.forwarders[0].email, 'annie.yang@lax.aftyusa.com'); assert.equal(db.tables.forwarders[0].contacts[0].role, 'main');
  // bad email → not saved
  const f3 = new URLSearchParams([['company', 'X'], ['c_name', 'A'], ['c_title', ''], ['c_email', 'nope@'], ['c_phone', ''], ['c_role', 'main']]);
  await req(base, 'POST', `/admin/logistics/forwarders/${f.id}`, { cookie, form: f3 });
  assert.equal(db.tables.forwarders[0].company, 'Affinity Shipping');
  // quick add from the load plan (old single fields, JSON)
  const r = await req(base, 'POST', '/admin/logistics/forwarders', { cookie, form: { company: 'Panda', contact_name: 'Cindy', email: 'cindy@panda.cn' }, headers: { accept: 'application/json' } });
  const p = db.tables.forwarders.find((x) => x.company === 'Panda'); assert.ok(p, r.text); assert.equal(p.contacts[0].name, 'Cindy'); assert.equal(p.email, 'cindy@panda.cn');
});

test('document types: commercial / proforma invoice, sorted list in the portal dropdown, labels', async (t) => {
  const PL = require('../src/planning');
  assert.equal(PL.guessKind('PI-200014.pdf'), 'Proforma invoice'); assert.equal(PL.guessKind('Proforma 200014.pdf'), 'Proforma invoice');
  assert.equal(PL.guessKind('CI-200014.pdf'), 'Invoice'); assert.equal(PL.guessKind('Commercial invoice 200014.pdf'), 'Invoice');
  assert.deepEqual(PL.kindOptions().slice(0, 5).map((x) => x[1]), ['Detect from the file name', 'Commercial invoice', 'Proforma invoice', 'Packing list', 'Purchase order']);
  assert.equal(require('../src/podocs').classify({ kind: 'Proforma invoice', name: 'x.pdf' }), 'PI');
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Benno' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '200014', product: 'Bottle', qty: 10 });
  await db.insert('plan_files', { supplier_id: s.id, name: 'CI-200014.pdf', kind: 'Invoice', path: 'c', pos: ['200014'], content_type: 'application/pdf' });
  const pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=200014`, { cookie })).text;
  assert.match(pg, /dc-ksel/); assert.match(pg, /<input type="hidden" name="kind" value="PO">/); assert.match(pg, /dc-tg">Commercial invoice</); assert.doesNotMatch(pg, /<select name="kind">/);
});

test('warehouse receiving: warehouse role only sees Receiving; arrival photos → pallets → submit with differences → admin marks delivered', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Jess Ruiz', username: 'jess', email: 'jess@lulyboo.com', role: 'warehouse', password: 'temp-pass-1234' } });
  assert.equal(db.tables.staff_users.find((u) => u.username === 'jess').role, 'warehouse');
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'jess', password: 'temp-pass-1234' } }));
  const jess = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'jess-pass-5678', confirm: 'jess-pass-5678' } }));
  assert.equal((await req(base, 'GET', '/admin', { cookie: jess })).location, '/admin/wh');
  for (const p of ['/admin/orders', '/admin/warehouse', '/admin/suppliers', '/admin/logistics/planning', '/admin/notifications']) assert.equal((await req(base, 'GET', p, { cookie: jess })).status, 403, p);

  const WH = require('../src/warehouse'); const PL = require('../src/planning'); const T = WH.laNow().day;
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko' });
  const c = await db.insert('plan_containers', { name: 'NB0025', port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'TCLU9707538', fwd: { forwarder: 'AFTY', eta: PL.addDays(T, -5), ata: PL.addDays(T, -5), arrived: true }, delivery: { date: T, time: '8:30am', status: 'confirmed' } });
  const a = await db.insert('plan_orders', { supplier_id: s.id, po: '600014', sku: 'LB-SB-01', product: 'Silicone bib', qty: 4800, cartons: 240, cbm: 20, container_id: c.id, shipped: true });
  const b = await db.insert('plan_orders', { supplier_id: s.id, po: '600014', sku: 'LB-SB-02', product: 'Silicone bib blush', qty: 4400, cartons: 220, cbm: 18, container_id: c.id, shipped: true });
  let pg = (await req(base, 'GET', '/admin/wh', { cookie: jess })).text;
  assert.match(pg, /TCLU9707538/); assert.match(pg, /Receive</); assert.doesNotMatch(pg, /qk-btn/); assert.doesNotMatch(pg, /Ningbo Coooko/, 'no supplier names for the warehouse');
  // what's inside — read-only, nothing starts; containers on the way without a delivery day are listed too
  { assert.match(pg, new RegExp(`/admin/wh/${c.id}/inside`)); assert.match(pg, /What&#39;s inside|What's inside/);
    const c2 = await db.insert('plan_containers', { name: 'NB0026', port: 'CNNGB', box: '20GP', status: 'shipped', container_no: 'MSKU1234565', fwd: { atd: PL.addDays(T, -10), eta: PL.addDays(T, 6) } });
    await db.insert('plan_orders', { supplier_id: s.id, po: '600015', sku: 'LB-SB-01', product: 'Silicone bib', qty: 960, cartons: 48, cbm: 4, unit_price: 1.87, container_id: c2.id, shipped: true });
    await db.insert('plan_orders', { supplier_id: s.id, po: '600016', sku: 'LB-SB-01', product: 'Silicone bib', qty: 480, cartons: 24, cbm: 2, container_id: c2.id, shipped: true });
    const home = (await req(base, 'GET', '/admin/wh', { cookie: jess })).text;
    assert.match(home, /Coming — delivery not booked yet/); assert.match(home, /MSKU1234565/);
    const ins = await req(base, 'GET', `/admin/wh/${c2.id}/inside`, { cookie: jess });
    assert.equal(ins.status, 200); assert.match(ins.text, /LB-SB-01/); assert.match(ins.text, /<b>72<\/b>/, 'same SKU on two POs → one row'); assert.match(ins.text, /PO 600015 · 600016/); assert.match(ins.text, /20 pcs\/ctn/);
    assert.match(ins.text, /Delivery not booked yet/); assert.doesNotMatch(ins.text, /Ningbo Coooko|1\.87/, 'no supplier or price');
    const ins1 = (await req(base, 'GET', `/admin/wh/${c.id}/inside`, { cookie: jess })).text; assert.match(ins1, /Start receiving/); assert.match(ins1, /Silicone bib blush/);
    assert.equal((db.tables.wh_receipts || []).length, 0, 'looking starts nothing');
    await db.remove('plan_orders', { container_id: c2.id }).catch(() => null); for (const o of db.tables.plan_orders.filter((y) => y.container_id === c2.id)) await db.remove('plan_orders', { id: o.id }); await db.remove('plan_containers', { id: c2.id }); }
  // 1) arrival: both photo sets are required
  const send = async (path, parts) => { const fd = new FormData(); for (const [k, v, n] of parts) { if (n) fd.append(k, new Blob([v], { type: 'image/jpeg' }), n); else fd.append(k, v); } const r = await fetch(base + path, { method: 'POST', headers: { cookie: jess }, body: fd, redirect: 'manual' }); return r.status; };
  assert.equal(await send(`/admin/wh/${c.id}/start`, [['container', 'img', 'door.jpg'], ['seal', 'YM1']]), 303);
  assert.equal((db.tables.wh_receipts || []).length, 0, 'papers photo missing → not started');
  assert.equal(await send(`/admin/wh/${c.id}/start`, [['container', 'img', 'door.jpg'], ['papers', 'img', 'pod.jpg'], ['seal', 'YM1']]), 303);
  let rc = db.tables.wh_receipts[0]; assert.equal(rc.status, 'unloading'); assert.equal(rc.lines.length, 2); assert.equal(rc.seal_no, 'YM1');
  assert.equal(rc.seal_off, false);
  pg = (await req(base, 'GET', `/admin/wh/${c.id}`, { cookie: jess })).text;
  assert.match(pg, /wb-add/); assert.doesNotMatch(pg, /Ningbo Coooko/); assert.match(pg, /class="wr  wr-wh"|class="wr wr-wide wr-wh"|wr-wh/); assert.match(pg, /class="sub po-m">PO 600014/, 'PO hidden on phones for warehouse staff');
  assert.ok((await db.get('plan_containers', c.id)).delivery_files.some((f) => f.kind === 'Proof of delivery'));
  // 2) pallets
  for (const q of [120, 120]) assert.equal(await send(`/admin/wh/${c.id}/item/${a.id}/pallet${q === 120 ? '?back=board' : ''}`, [['ctns', String(q)]]), 303);
  for (const q of [100, 100, 99]) await send(`/admin/wh/${c.id}/item/${b.id}/pallet`, [['ctns', String(q)], ['photo', 'img', 'pal.jpg']]);
  await send(`/admin/wh/${c.id}/item/${b.id}/pallet/2/remove`, []);   // wrong entry
  await send(`/admin/wh/${c.id}/item/${b.id}/pallet`, [['ctns', '16'], ['loose', '1']]);
  rc = db.tables.wh_receipts[0];
  const RV = require('../src/receiving'); const sm = RV.summary(rc);
  assert.equal(sm.got, 456); assert.equal(sm.pallets, 4); assert.equal(sm.diffs.length, 1); assert.equal(sm.diffs[0].diff, -4);
  assert.match((await req(base, 'GET', `/admin/wh/${c.id}/item/${b.id}`, { cookie: jess })).text, /\+ Pallet #3/);
  assert.match((await req(base, 'GET', `/admin/wh/${c.id}/check`, { cookie: jess })).text, /1 item different/);
  // 3) submit: a note is required on the line that's different
  await send(`/admin/wh/${c.id}/submit`, [['note', '']]);
  assert.equal(db.tables.wh_receipts[0].status, 'unloading');
  await send(`/admin/wh/${c.id}/submit`, [[`note_${b.id}`, '4 cartons missing'], [`photo_${b.id}`, 'img', 'gap.jpg']]);
  rc = db.tables.wh_receipts[0]; assert.equal(rc.status, 'submitted'); assert.equal(rc.report.diffs[0].note, '4 cartons missing'); assert.equal(rc.report.diffs[0].photos.length, 1);
  assert.ok((await db.get('plan_containers', c.id)).delivery_files.some((f) => f.kind === 'Warehouse receipt'), 'receiving report filed');
  assert.ok(db.tables.notifications.some((n) => n.kind === 'receiving' && /1 item different/.test(n.title)));
  assert.equal(await send(`/admin/wh/${c.id}/item/${a.id}/pallet`, [['ctns', '5']]), 303);
  assert.equal(RV.summary(db.tables.wh_receipts[0]).got, 456, 'no changes after submit');
  // warehouse can't review / mark delivered
  assert.equal((await req(base, 'POST', `/admin/warehouse/receipts/${rc.id}/delivered`, { cookie: jess, form: {} })).status, 403);
  assert.equal((await req(base, 'GET', `/admin/wh/photo/${rc.id}?path=${encodeURIComponent(rc.arrival.container[0].path)}`, { cookie: jess })).status, 200);
  // 4) admin
  assert.match((await req(base, 'GET', '/admin/warehouse', { cookie: owner })).text, /Review count/);
  const rv = (await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}`, { cookie: owner })).text;
  assert.match(rv, /4 cartons missing/); assert.match(rv, /unloaded .* – .* · by Jess Ruiz/); assert.match(rv, /1 item different from the packing list/); assert.match(rv, /4 to go|−4|-4/); assert.match(rv, /5 pallet records/); assert.match(rv, /Removed pallet 3 \(99 ctns\)/);
  assert.ok(rv.indexOf('Submitted —') < rv.indexOf('pallet records') && rv.indexOf('pallet records') < rv.indexOf('Arrived'), 'pallet block between Submitted and Arrived');
  assert.equal((await req(base, 'POST', `/admin/warehouse/receipts/${rc.id}/delivered`, { cookie: owner, form: {} })).status, 303);
  assert.equal(db.tables.wh_receipts[0].status, 'reviewed');
  assert.equal((await db.get('plan_orders', b.id)).received_qty, 216); assert.equal((await db.get('plan_orders', a.id)).received_qty, 240);
  assert.ok((await db.get('plan_containers', c.id)).delivered_at);
  assert.ok(db.tables.supplier_activities.some((x) => /Shortage/.test(x.summary)));
  // 5) History: the warehouse finds it again — by container, by SKU (with that item's count), filters; read-only detail
  { const h = (await req(base, 'GET', '/admin/wh/history', { cookie: jess })).text;
    assert.match(h, /TCLU9707538/); assert.match(h, /1 different/); assert.match(h, /456 \/ 460/); assert.doesNotMatch(h, /Ningbo Coooko/);
    const hs = (await req(base, 'GET', '/admin/wh/history?q=lb-sb-02', { cookie: jess })).text; assert.match(hs, /wr-hit">LB-SB-02 · 216/);
    assert.doesNotMatch((await req(base, 'GET', '/admin/wh/history?q=ZZZZ', { cookie: jess })).text, /TCLU9707538/);
    assert.match((await req(base, 'GET', '/admin/wh/history?f=diff', { cookie: jess })).text, /TCLU9707538/);
    assert.doesNotMatch((await req(base, 'GET', '/admin/wh/history?f=wait', { cookie: jess })).text, /TCLU9707538/);
    const d = await req(base, 'GET', `/admin/wh/history/${rc.id}`, { cookie: jess });
    assert.equal(d.status, 200); assert.match(d.text, /4 cartons missing/); assert.match(d.text, /Receiving report/); assert.doesNotMatch(d.text, /ap-add|ap-x|Ningbo Coooko/, 'read-only, no supplier');
    const i = (await db.get('plan_containers', c.id)).delivery_files.findIndex((f) => f.kind === 'Warehouse receipt');
    assert.equal((await req(base, 'GET', `/admin/wh/history/${rc.id}/doc/${i}`, { cookie: jess })).status, 200);
    assert.match((await req(base, 'GET', '/admin/wh', { cookie: jess })).text, /href="\/admin\/wh\/history"/); }
});

test('receiving: 🔍 Investigate missing cartons — email the supplier (packing list) or the warehouse manager + lead (item photo), or ask the warehouse team (Found them / Not found)', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db);
  const sent = []; const realFetch = global.fetch; process.env.RESEND_API_KEY = 'rk';
  global.fetch = async (url, opts = {}) => { if (String(url).includes('api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response('{"id":"x"}', { status: 200 }); } return realFetch(url, opts); };
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.RESEND_API_KEY; });
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const user = async (u, role, email) => { await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: u, username: u, email, role, password: 'temp-pass-1234' } });
    const l = ck(await req(base, 'POST', '/admin/login', { form: { username: u, password: 'temp-pass-1234' } })); return ck(await req(base, 'POST', '/admin/profile/password', { cookie: l, form: { password: `${u}-pass-56789`, confirm: `${u}-pass-56789` } })); };
  const wk = await user('carlos', 'warehouse', 'c@x.com'); const mg = await user('diego', 'whmanager', 'diego@lulyboo.com'); await user('ana', 'whlead', 'ana@lulyboo.com');
  const WH = require('../src/warehouse'); const PL = require('../src/planning'); const T = WH.laNow().day;
  const s = await db.insert('suppliers', { name: 'Ningbo Babycare', email: 'sales@nb-baby.com' });
  const c = await db.insert('plan_containers', { name: 'NB0031', port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'MSCU7734120', fwd: { eta: PL.addDays(T, -5), ata: PL.addDays(T, -5), arrived: true }, delivery: { date: PL.addDays(T, -1), status: 'confirmed' } });
  const a = await db.insert('plan_orders', { supplier_id: s.id, po: '600023', sku: 'WTA 001', product: 'Water Teether-Animals', qty: 11700, cartons: 117, container_id: c.id, shipped: true });
  await db.docs.upload('plan/pl-600023.pdf', Buffer.from('%PDF pl'));
  await db.insert('plan_files', { supplier_id: s.id, name: 'PL-600023.pdf', path: 'plan/pl-600023.pdf', kind: 'Packing list', pos: ['600023'], containers: [c.id], created_at: new Date().toISOString() });
  const pr = await db.insert('products', { name: 'Water Teether', supplier_sku: 'WTA-001', supplier_id: s.id });
  await db.storage.upload('img/wta.jpg', Buffer.from('jpg')); await db.insert('product_images', { product_id: pr.id, path: 'img/wta.jpg', thumb_path: 'img/wta.jpg', sort: 0 });
  const rc = await db.insert('wh_receipts', { container_id: c.id, title: 'NB0031', status: 'submitted', started_at: new Date().toISOString(), submitted_at: new Date().toISOString(), started_by: 'carlos', arrival: { container: [], papers: [] },
    lines: [{ id: a.id, po: '600023', sku: 'WTA 001', name: 'Water Teether-Animals', expected: 117, pallets: [{ n: 1, ctns: 40 }, { n: 2, ctns: 40 }, { n: 3, ctns: 33 }], note: '4 cartons missing', photos: [] }], log: [] });
  // the review page: button + three drafts
  let pg = (await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}`, { cookie: owner })).text;
  assert.match(pg, /data-open-dialog="iv-[^"]+">🔍 Investigate/); assert.match(pg, /Investigate · WTA 001 · 4 cartons missing/);
  assert.match(pg, /name="mail_to" value="sales@nb-baby\.com"/); assert.match(pg, /value="PO 600023 — 4 cartons of WTA 001 missing"/); assert.match(pg, /📎 Packing list · PL-600023\.pdf/);
  assert.match(pg, /name="mail_to" value="diego@lulyboo\.com, ana@lulyboo\.com"/); assert.match(pg, /value="jess@lulyboo\.com"/); assert.match(pg, /MSCU7734120 — 4 cartons of WTA 001 missing, please check/); assert.match(pg, /Item photo · WTA 001/);
  assert.match(pg, /Warehouse team — carlos/);
  { // Warehouse page: submitted count → its own group, Delivered · to review, what's missing, Investigate straight to the popup
    const wh = (await req(base, 'GET', '/admin/warehouse', { cookie: owner })).text;
    assert.match(wh, /Unloaded — count to review/); assert.match(wh, /Delivered · to review/); assert.match(wh, /⚠ 4 cartons missing · WTA 001/);
    assert.match(wh, new RegExp(`href="/admin/warehouse/receipts/${rc.id}\\?iv=${a.id}">🔍 Investigate`)); assert.ok(wh.indexOf('Unloaded — count to review') < wh.indexOf('MSCU'), 'listed there');
    assert.doesNotMatch(wh.slice(wh.indexOf('Past due')), /MSCU7734120/, 'not under Past due');
    const rv = (await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}?iv=${a.id}`, { cookie: owner })).text;
    assert.match(rv, /<b>4 cartons missing<\/b>/); assert.match(rv, /1 item different from the packing list/); assert.match(rv, /class="rv-wl"/); assert.match(rv, /class="rv-wm">−4/); assert.match(rv, /class="rp-modal iv-dlg" data-autoopen/); }
  const act = `/admin/warehouse/receipts/${rc.id}/inv/${a.id}`;
  // supplier: email with the packing list, cc marsel@
  assert.equal((await req(base, 'POST', act, { cookie: owner, form: { to: 'sup', mail_to: 'sales@nb-baby.com', cc: 'marsel@lulyboo.com', subject: 'PO 600023 — 4 cartons of WTA 001 missing', body: 'Hello, PO 600023 — 4 cartons missing.' } })).status, 303);
  let m = sent.pop(); assert.deepEqual(m.to, ['sales@nb-baby.com']); assert.deepEqual(m.cc, ['marsel@lulyboo.com']); assert.equal(m.attachments[0].filename, 'PL-600023.pdf');
  // manager + lead: email with the item photo, cc jess@
  await req(base, 'POST', act, { cookie: owner, form: { to: 'mgr', mail_to: 'diego@lulyboo.com, ana@lulyboo.com', cc: 'jess@lulyboo.com', subject: 'x', body: 'Container MSCU7734120 — PO 600023, 4 missing' } });
  m = sent.pop(); assert.deepEqual(m.to, ['diego@lulyboo.com', 'ana@lulyboo.com']); assert.deepEqual(m.cc, ['jess@lulyboo.com']); assert.match(m.attachments[0].filename, /WTA_001\.jpg/);
  // the warehouse manager can't email the supplier, and doesn't get that option
  assert.equal((await req(base, 'POST', act, { cookie: mg, form: { to: 'sup', mail_to: 'a@b.com', subject: 'x', body: 'x' } })).status, 403);
  pg = (await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}`, { cookie: mg })).text; assert.doesNotMatch(pg, /iv-sup|sales@nb-baby/);
  // the warehouse team: a card in their Receiving app, no PO / supplier
  await req(base, 'POST', act, { cookie: owner, form: { to: 'team', body: 'Container MSCU7734120: 4 cartons of WTA 001 are missing — counted 113 of 117.' } });
  let home = (await req(base, 'GET', '/admin/wh', { cookie: wk })).text;
  assert.match(home, /class="wr-misslbl">⚠ 4 cartons missing · 1 item/, 'warning label on the submitted card');
  assert.match(home, /<b>WTA 001<\/b><span class="iv-miss">4 cartons missing/); assert.match(home, /Container<\/span><b>MSCU7734120/); assert.match(home, /Counted<\/span><b>113 of 117/); assert.match(home, /Note from the office/, 'own words → a note'); assert.match(home, /product-images\/img\/wta\.jpg/); assert.doesNotMatch(home, /600023|Ningbo Babycare/);
  const inv = (await db.get('wh_receipts', rc.id)).lines[0].inv; assert.equal(inv.length, 3); assert.deepEqual(inv.map((x) => x.to), ['sup', 'mgr', 'team']);
  assert.equal((await req(base, 'POST', `/admin/wh/inv/${rc.id}/${a.id}/2`, { cookie: wk, form: { ans: 'found', note: 'on pallet #4 of LB-SB-01' } })).status, 303);
  const r = (await db.get('wh_receipts', rc.id)).lines[0].inv[2]; assert.equal(r.status, 'found'); assert.equal(r.answer_by, 'carlos');
  assert.doesNotMatch((await req(base, 'GET', '/admin/wh', { cookie: wk })).text, /class="iv-look"/, 'the first answer closes it');
  { // the default text isn't repeated on the card
    const IV = require('../src/investigate'); const k = await IV.context(db, await db.get('wh_receipts', rc.id), null, a.id);
    await IV.send(db, null, await db.get('wh_receipts', rc.id), k, { to: 'team', body: IV.drafts(k).team.body, by: 'Owner' });
    const h2 = (await req(base, 'GET', '/admin/wh', { cookie: wk })).text; assert.match(h2, /class="iv-look"/); assert.doesNotMatch(h2, /Note from the office/); }
  assert.ok(db.tables.notifications.some((n) => /missing cartons found/.test(n.title)));
  pg = (await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}`, { cookie: owner })).text;
  assert.match(pg, /✉ Supplier asked/); assert.match(pg, /🔍 Warehouse team looking/, 'the latest per who');
  // the warehouse role can't send
  assert.equal((await req(base, 'POST', act, { cookie: wk, form: { to: 'team', body: 'x' } })).status, 403);
});

test('warehouse receiving: seal number different from the shipping documents → flagged + notified; report PDF', async () => {
  const db = seedDb(); const RV = require('../src/receiving');
  const c = await db.insert('plan_containers', { name: 'NB0030', box: '40HQ', container_no: 'TIIU8761720', fwd: { seal_no: 'HLK5526695' } });
  const l = await db.insert('plan_orders', { po: '600020', sku: 'IBSS', product: 'Bib', cartons: 28, qty: 280, container_id: c.id });
  const img = { name: 'a.jpg', type: 'image/jpeg', buffer: Buffer.from('x') };
  let rc = await RV.start(db, { r: { c, title: 'NB0030', lines: [l] }, container: [img], papers: [img], seal: 'hlk-552 6695', arrived: '9:10', expectedSeal: 'HLK5526695', by: 'Jess' });
  assert.equal(rc.seal_off, false, 'same number, other spacing'); assert.equal(rc.arrival.time, '9:10');
  await db.update('wh_receipts', { id: rc.id }, { status: 'x' });
  const c2 = await db.insert('plan_containers', { name: 'NB0031', box: '40HQ', container_no: 'TIIU0000001' });
  rc = await RV.start(db, { r: { c: c2, title: 'NB0031', lines: [l] }, container: [img], papers: [img], seal: 'HLK5526696', expectedSeal: 'HLK5526695', by: 'Jess' });
  assert.equal(rc.seal_off, true); assert.ok(db.tables.notifications.some((n) => /seal number doesn't match/.test(n.title)));
  rc = await RV.addPallet(db, rc, l.id, { ctns: 24 }); rc = await RV.addPallet(db, rc, l.id, { ctns: 4 });
  const pdf = await RV.reportPdf(db, rc); assert.equal(pdf.slice(0, 4).toString(), '%PDF');
});

test('warehouse lead: like the warehouse manager, but no supplier names and no supplier documents', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Chase', username: 'chase', email: 'chase@lulyboo.com', role: 'whlead', password: 'temp-pass-1234' } });
  assert.equal(db.tables.staff_users.find((u) => u.username === 'chase').role, 'whlead');
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'chase', password: 'temp-pass-1234' } }));
  const ch = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'chase-pass-5678', confirm: 'chase-pass-5678' } }));
  assert.equal((await req(base, 'GET', '/admin', { cookie: ch })).location, '/admin/warehouse');
  const PL = require('../src/planning'); const T = PL.today();
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko' });
  const c = await db.insert('plan_containers', { name: 'YN0010', port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'MSKU7730012', fwd: { forwarder: 'AFTY', eta: PL.addDays(T, -2), ata: PL.addDays(T, -2), arrived: true }, delivery_files: [{ name: 'DO.pdf', path: 'do', type: 'application/pdf', kind: 'Delivery order' }] });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600030', sku: 'IBSS', product: 'Bath support', qty: 1000, cartons: 100, cbm: 8, unit_price: 3.25, container_id: c.id, shipped: true });
  const pl = await db.insert('plan_files', { supplier_id: s.id, name: 'PL-600030.pdf', kind: 'Packing list', path: 'pl', pos: ['600030'], content_type: 'application/pdf' });
  const an = await db.insert('plan_files', { supplier_id: s.id, name: 'ARRIVAL NOTICE.pdf', kind: 'Arrival notice', path: 'an', pos: ['600030'], content_type: 'application/pdf' });
  const bl = await db.insert('plan_files', { supplier_id: s.id, name: 'HBL.pdf', kind: 'Bill of lading', path: 'bl', pos: ['600030'], content_type: 'application/pdf' });
  for (const p of ['do', 'pl', 'an', 'bl']) await db.docs.upload(p, Buffer.from('%PDF'), 'application/pdf');
  // same pages as the warehouse manager
  for (const p of ['/admin/warehouse', '/admin/warehouse/pallets', '/admin/wh', '/admin/whs', '/admin/outbound', `/admin/whm/${c.id}`]) assert.equal((await req(base, 'GET', p, { cookie: ch })).status, 200, p);
  for (const p of ['/admin/orders', '/admin/suppliers', '/admin/finance', `/admin/orders/shipments/${c.id}`]) assert.equal((await req(base, 'GET', p, { cookie: ch })).status, 403, p);
  for (const p of ['/admin/warehouse', '/admin/warehouse/pallets', '/admin/wh']) assert.doesNotMatch((await req(base, 'GET', p, { cookie: ch })).text, /Ningbo Coooko/, p);
  const pg = (await req(base, 'GET', `/admin/whm/${c.id}`, { cookie: ch })).text;
  assert.doesNotMatch(pg, /Ningbo Coooko/); assert.doesNotMatch(pg, /<th>Supplier<\/th>/); assert.doesNotMatch(pg, /PL-600030|HBL\.pdf/); assert.match(pg, /ARRIVAL NOTICE\.pdf/); assert.match(pg, /DO\.pdf/);
  assert.match(pg, /2 supplier documents are not shown for the Warehouse lead/); assert.doesNotMatch(pg, /Packing list for PO/);
  assert.equal((await req(base, 'GET', `/admin/whm/${c.id}/f/plan/${pl.id}`, { cookie: ch })).status, 404, 'packing list closed');
  assert.equal((await req(base, 'GET', `/admin/whm/${c.id}/f/plan/${bl.id}`, { cookie: ch })).status, 404, 'B/L closed');
  assert.equal((await req(base, 'GET', `/admin/whm/${c.id}/f/plan/${an.id}`, { cookie: ch })).status, 200, 'arrival notice open');
  assert.equal((await req(base, 'GET', `/admin/whm/${c.id}/f/del/x/0`, { cookie: ch })).status, 200, 'delivery order open');
  // adds delivery documents, not supplier documents
  const up = async (name, kind) => { const fd = new FormData(); fd.append('kind', kind); fd.append('file', new Blob(['%PDF'], { type: 'application/pdf' }), name); return (await fetch(`${base}/admin/whm/${c.id}/files`, { method: 'POST', headers: { cookie: ch }, body: fd, redirect: 'manual' })).status; };
  assert.equal(await up('POD.pdf', 'Proof of delivery'), 303); assert.notEqual(await up('PL2.pdf', 'Packing list'), 303);
  assert.ok((await db.get('plan_containers', c.id)).delivery_files.some((f) => f.name === 'POD.pdf')); assert.ok(!db.tables.plan_files.some((f) => f.name === 'PL2.pdf'));
  // the manager still sees them all
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Sam', username: 'samx', email: 'samx@lulyboo.com', role: 'whmanager', password: 'temp-pass-1234' } });
  const m1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'samx', password: 'temp-pass-1234' } }));
  const sam = ck(await req(base, 'POST', '/admin/profile/password', { cookie: m1, form: { password: 'sam-pass-56789', confirm: 'sam-pass-56789' } }));
  const pm = (await req(base, 'GET', `/admin/whm/${c.id}`, { cookie: sam })).text; assert.match(pm, /PL-600030/); assert.match(pm, /Ningbo Coooko/);
  assert.match((await req(base, 'GET', '/admin/users', { cookie: owner })).text, /Warehouse lead/);
});

test('warehouse manager: Warehouse + Receiving + price-free shipment view; adds documents, no deleting, no marking delivered', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Sam Lee', username: 'sam', email: 'sam@lulyboo.com', role: 'whmanager', password: 'temp-pass-1234' } });
  assert.equal(db.tables.staff_users.find((u) => u.username === 'sam').role, 'whmanager');
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'sam', password: 'temp-pass-1234' } }));
  const sam = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'sam-pass-5678', confirm: 'sam-pass-5678' } }));
  assert.equal((await req(base, 'GET', '/admin', { cookie: sam })).location, '/admin/warehouse');
  const PL = require('../src/planning'); const T = PL.today();
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko' });
  const c = await db.insert('plan_containers', { name: 'YN0010', port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'MSKU7730012', fwd: { forwarder: 'AFTY', carrier: 'ONE', eta: PL.addDays(T, -2), ata: PL.addDays(T, -2), arrived: true, mbl_no: 'ONEY123' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600030', sku: 'IBSS', product: 'Bath support', qty: 1000, cartons: 100, cbm: 8, unit_price: 3.25, container_id: c.id, shipped: true });
  await db.insert('plan_files', { supplier_id: s.id, name: 'CI-600030.pdf', kind: 'Invoice', path: 'ci', pos: ['600030'], content_type: 'application/pdf' });
  await db.insert('plan_files', { supplier_id: s.id, name: 'PL-600030.pdf', kind: 'Packing list', path: 'pl', pos: ['600030'], content_type: 'application/pdf' });
  // the whole Warehouse page, incl. not booked yet; links go to the price-free view
  const wp = (await req(base, 'GET', '/admin/warehouse', { cookie: sam })).text;
  assert.match(wp, /MSKU7730012|YN0010/); assert.match(wp, new RegExp(`/admin/whm/${c.id}`)); assert.doesNotMatch(wp, /\/admin\/orders\/shipments\//); assert.doesNotMatch(wp, /qk-btn/);
  for (const p of ['/admin/orders', `/admin/orders/shipments/${c.id}`, '/admin/suppliers', '/admin/logistics/planning', '/admin/finance', '/admin/pricing', '/admin/notifications']) assert.equal((await req(base, 'GET', p, { cookie: sam })).status, 403, p);
  const pg = (await req(base, 'GET', `/admin/whm/${c.id}`, { cookie: sam })).text;
  assert.match(pg, /PL-600030\.pdf/); assert.doesNotMatch(pg, /CI-600030/, 'no invoice'); assert.doesNotMatch(pg, /3\.25|\$/, 'no prices'); assert.match(pg, /ONEY123/); assert.match(pg, /Bath support/);
  const plId = db.tables.plan_files.find((f) => f.name === 'PL-600030.pdf').id; const ciId = db.tables.plan_files.find((f) => f.name === 'CI-600030.pdf').id;
  assert.equal((await req(base, 'GET', `/admin/whm/${c.id}/f/plan/${ciId}`, { cookie: sam })).status, 404, 'invoice not served');
  // every document listed on the page opens for the warehouse manager
  db.docs.files = db.docs.files || {}; await db.docs.upload('pl', Buffer.from('%PDF pl'), 'application/pdf');
  for (const m of pg.matchAll(/class="dc-n" href="([^"]+)"/g)) assert.equal((await req(base, 'GET', m[1].replace(/&amp;/g, '&'), { cookie: sam })).status, 200, m[1]);
  assert.equal((await req(base, 'GET', `/admin/whm/${c.id}/f/plan/${plId}`, { cookie: sam })).status, 200, 'packing list served');
  // add documents: a POD to the delivery, a B/L to the POs
  const fd = new FormData(); fd.append('kind', ''); fd.append('file', new Blob(['%PDF pod'], { type: 'application/pdf' }), 'POD signed.pdf'); fd.append('file', new Blob(['%PDF bl'], { type: 'application/pdf' }), 'HBL ONEY123.pdf');
  assert.equal((await fetch(`${base}/admin/whm/${c.id}/files`, { method: 'POST', headers: { cookie: sam }, body: fd, redirect: 'manual' })).status, 303);
  assert.ok((await db.get('plan_containers', c.id)).delivery_files.some((f) => f.name === 'POD signed.pdf'));
  assert.ok(db.tables.plan_files.some((f) => f.name === 'HBL ONEY123.pdf' && f.kind === 'Bill of lading'));
  assert.equal((await req(base, 'GET', `/admin/whm/${c.id}/f/del/x/0`, { cookie: sam })).status, 200);
  // no deleting, no invoices, no marking delivered
  assert.equal((await req(base, 'POST', `/admin/orders/shipments/${c.id}/doc/remove`, { cookie: sam, form: { src: 'delivery', i: '0' } })).status, 403);
  assert.equal((await db.get('plan_containers', c.id)).delivery_files.length, 1);
  const rc = await db.insert('wh_receipts', { container_id: c.id, status: 'submitted', lines: [], arrival: {}, log: [] });
  assert.doesNotMatch((await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}`, { cookie: sam })).text, /Mark delivered/);
  assert.equal((await req(base, 'POST', `/admin/warehouse/receipts/${rc.id}/delivered`, { cookie: sam, form: {} })).status, 403);
  assert.equal((await req(base, 'GET', '/admin/wh', { cookie: sam })).status, 200);
});

test('development projects list: a picture per project (photo first) with a bigger preview on hover', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const a = await db.insert('dev_projects', { ref: 'DP-2001', name: 'Sponge bather', status: 'Draft', current_version: 1 });
  await db.insert('dev_projects', { ref: 'DP-2002', name: 'Cat headphone', status: 'Draft', current_version: 1 });
  await db.insert('dev_files', { project_id: a.id, name: 'drawing.pdf', kind: 'drawing', path: 'x', version: 1 });
  const f = await db.insert('dev_files', { project_id: a.id, name: 'ref.jpg', kind: 'image', path: 'y', version: 1 });
  const pg = (await req(base, 'GET', '/admin/projects', { cookie })).text;
  assert.match(pg, new RegExp(`dp-pic" tabindex="0" data-popcard data-wide[^>]*><img src="/admin/dev-files/${f.id}\\?inline=1"`));
  assert.match(pg, /dp-pic none/, 'placeholder when there is no picture');
});

test('delivery plan popup: a dropped forwarder update is read (no save), then Save plan files it and keeps the plan', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  process.env.ANTHROPIC_API_KEY = 'test'; let calls = 0;
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { if (String(url).startsWith('https://api.anthropic.com')) { calls++; const b = JSON.parse(opts.body); return new Response(JSON.stringify({ model: 'x', usage: {}, content: [{ type: 'tool_use', name: b.tool_choice.name, input: { is_delivery: true, container_no: 'MSKU7730012', lfd: '2026-12-04', delivery_date: '2026-12-03', delivery_time: '9:00am', trucker: 'Armlogi Trucking', documents: [{ file_name: 'DO 90513.pdf', type: 'delivery_order' }], summary: 'Deliver Dec 3 9:00am' } }] }), { status: 200 }); } return realFetch(url, opts); };
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  const c = await db.insert('plan_containers', { name: 'YN0010', box: '40HQ', status: 'shipped', container_no: 'MSKU7730012', delivery: { lfd: '2026-12-01' } });
  const pdf = () => new Blob(['%PDF do'], { type: 'application/pdf' });
  let fd = new FormData(); fd.append('file', pdf(), 'DO 90513.pdf');
  const j = await (await fetch(`${base}/admin/warehouse/${c.id}/read`, { method: 'POST', headers: { cookie }, body: fd })).json();
  assert.equal(j.ok, true); assert.equal(j.r.lfd, '2026-12-04'); assert.equal(j.other, null);
  assert.equal(((await db.get('plan_containers', c.id)).delivery_files || []).length, 0, 'reading saves nothing');
  // save: the popup's fields (as the AI filled them, the time changed by hand) + the file + what was read
  fd = new FormData(); for (const [k, v] of Object.entries({ lfd: '2026-12-04', port_appt: '', empty_return: '', date: '2026-12-03', time: '9:30am', trucker: 'Armlogi Trucking', warehouse: 'Bake Warehouse', resp_name: '', resp_email: '', up_text: '', read: JSON.stringify(j.r) })) fd.append(k, v);
  fd.append('file', pdf(), 'DO 90513.pdf');
  assert.equal((await fetch(`${base}/admin/warehouse/${c.id}/plan`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' })).status, 303);
  const after = await db.get('plan_containers', c.id);
  assert.equal(after.delivery.lfd, '2026-12-04'); assert.equal(after.delivery.date, '2026-12-03'); assert.equal(after.delivery.time, '9:30am', 'your edit wins');
  assert.equal(after.delivery_files.length, 1); assert.equal(after.delivery_files[0].kind, 'Delivery order');
  assert.equal(after.delivery.updates.length, 1); assert.equal(calls, 1, 'read once, not again on save');
  // a plain plan save (no update) still works
  assert.equal((await req(base, 'POST', `/admin/warehouse/${c.id}/plan`, { cookie, form: { date: '2026-12-05', time: '8:00am' } })).status, 303);
  assert.equal((await db.get('plan_containers', c.id)).delivery.date, '2026-12-05');
});

test('warehouse receiving: admin can reset unloading (counts, photos, report removed); others cannot', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const RV = require('../src/receiving');
  const PL = require('../src/planning'); const T = PL.today();
  const c = await db.insert('plan_containers', { name: 'NB0025', port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'TCLU9707538', fwd: { eta: PL.addDays(T, -3), ata: PL.addDays(T, -3), arrived: true }, delivery: { date: T }, delivery_files: [{ name: 'BL.pdf', path: 'delivery/x/bl.pdf', kind: 'Bill of lading' }] });
  const l = await db.insert('plan_orders', { po: '600014', sku: 'A', product: 'Bib', cartons: 10, qty: 100, container_id: c.id });
  const img = { name: 'a.jpg', type: 'image/jpeg', buffer: Buffer.from('x') };
  let rc = await RV.start(db, { r: { c, title: 'NB0025', lines: [l] }, container: [img], papers: [img], by: 'Jess' });
  rc = await RV.addPallet(db, rc, l.id, { ctns: 6, photo: [img] });
  assert.equal((await db.get('plan_containers', c.id)).delivery_files.length, 2, 'POD photo filed');
  // a manager can't
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Mia', username: 'mia', email: 'mia@lulyboo.com', role: 'manager', password: 'temp-pass-1234' } });
  const mia = ck(await req(base, 'POST', '/admin/profile/password', { cookie: ck(await req(base, 'POST', '/admin/login', { form: { username: 'mia', password: 'temp-pass-1234' } })), form: { password: 'mia-pass-5678', confirm: 'mia-pass-5678' } }));
  assert.doesNotMatch((await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}`, { cookie: mia })).text, /Reset unloading/);
  assert.equal((await req(base, 'POST', `/admin/warehouse/receipts/${rc.id}/reset`, { cookie: mia, form: {} })).status, 403);
  // the admin can
  assert.match((await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}`, { cookie: owner })).text, /Reset unloading/);
  assert.equal((await req(base, 'POST', `/admin/warehouse/receipts/${rc.id}/reset`, { cookie: owner, form: {} })).status, 303);
  assert.equal(await RV.forContainer(db, c.id), null);
  const fs2 = (await db.get('plan_containers', c.id)).delivery_files; assert.equal(fs2.length, 1); assert.equal(fs2[0].name, 'BL.pdf', 'other documents stay');
});

test('development: quotes in supplier replies — read with the email, second check, scan older replies, mark / not a quote, save', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  process.env.ANTHROPIC_API_KEY = 'test'; const seen = [];
  const Q = { currency: 'USD', tiers: [{ qty: 5000, price: 1.55 }], incoterm: 'FOB', moq: 5000, tooling_cost: 8900, notes: 'molds 4000 + 3700 + 3D 1200' };
  let summary = { summary: 'Trunk in 3D', has_quote: false };
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { if (String(url).startsWith('https://api.anthropic.com')) { const b = JSON.parse(opts.body); seen.push(b.tool_choice.name); return new Response(JSON.stringify({ model: 'x', usage: {}, content: [{ type: 'tool_use', name: b.tool_choice.name, input: b.tool_choice.name === 'record_quote' ? Q : summary }] }), { status: 200 }); } return realFetch(url, opts); };
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  const DE = require('../src/dev-email');
  // 1) the email call itself finds it: one AI call
  summary = { summary: 'Trunk in 3D', has_quote: true, quote: Q };
  let q = await DE.findQuote({ ai: await DE.summarize({ text: 'Main body mold: $4,000 ... FOB $1.55/pc', subject: 's', project: 'p', writer: 'w' }), text: 'FOB $1.55/pc', project: 'p' });
  assert.equal(q.found_by, 'email'); assert.equal(q.tiers[0].price, 1.55); assert.deepEqual(seen, ['record_email_summary']);
  assert.equal(DE.quoteLine(q), '$1.55 / pc at 5,000+ FOB · tooling $8,900');
  // 2) missed by the summary, the price words trigger the second check
  summary = { summary: 'Trunk in 3D', has_quote: false }; seen.length = 0;
  q = await DE.findQuote({ ai: summary, text: 'Total: $8,900\nMOQ: 5,000 pcs\nFOB Shenzhen Price: $1.55/pc', project: 'p' });
  assert.equal(q.found_by, 'second check'); assert.deepEqual(seen, ['record_quote']);
  // no prices → no second call
  seen.length = 0; assert.equal(await DE.findQuote({ ai: summary, text: 'We will send the 3D drawing tomorrow.', project: 'p' }), null); assert.equal(seen.length, 0);
  // 3) older replies: scan, highlight, review & save
  const s = await db.insert('suppliers', { name: 'Huanger Toys' });
  const p = await db.insert('dev_projects', { ref: 'DP-1003', name: 'Elephant', status: 'Sourcing', current_version: 1 });
  const inv = await db.insert('dev_invitations', { project_id: p.id, supplier_id: s.id, status: 'Questions', ack_version: 1 });
  const m1 = await db.insert('dev_messages', { invitation_id: inv.id, direction: 'supplier', author: 'Yiyi', source: 'email', body: 'Two molds needed', email: { text: 'Main body mold: $4,000\nFOB Shenzhen Price: $1.55/pc', questions: [], commitments: [] } });
  const m2 = await db.insert('dev_messages', { invitation_id: inv.id, direction: 'supplier', author: 'Yiyi', source: 'email', body: 'Drawing tomorrow', email: { text: 'We will send the drawing tomorrow.' } });
  assert.equal((await req(base, 'POST', `/admin/projects/${p.id}/quotes/scan`, { cookie, form: {} })).status, 303);
  assert.equal((await db.get('dev_messages', m1.id)).email.quote_draft.found_by, 'second check'); assert.ok(!(await db.get('dev_messages', m2.id)).email.quote_draft);
  let pg = (await req(base, 'GET', `/admin/projects/${p.id}?tab=quotes`, { cookie })).text;
  assert.match(pg, /Quotes found in replies/); assert.match(pg, /\$1\.55 \/ pc at 5,000\+ FOB/);
  pg = (await req(base, 'GET', `/admin/projects/${p.id}/suppliers/${inv.id}`, { cookie })).text;
  assert.match(pg, /has-quote/); assert.match(pg, /Review &amp; save as quote/); assert.match(pg, /Mark as quote/);
  // 4) "Not a quote" and "Mark as quote"
  await req(base, 'POST', `/admin/projects/${p.id}/suppliers/${inv.id}/msgs/${m1.id}/notquote`, { cookie, form: {} });
  assert.equal((await db.get('dev_messages', m1.id)).email.quote_draft, null);
  assert.equal((await req(base, 'POST', `/admin/projects/${p.id}/suppliers/${inv.id}/msgs/${m1.id}/quote`, { cookie, form: {} })).status, 303);
  assert.equal((await db.get('dev_messages', m1.id)).email.quote_draft.tiers[0].price, 1.55);
  // 5) save → quote rev 1, in the comparison
  assert.equal((await req(base, 'POST', `/admin/projects/${p.id}/suppliers/${inv.id}/quote`, { cookie, form: { msg: m1.id, qty0: '5000', price0: '1.55', currency: 'USD', incoterm: 'FOB', tooling_cost: '8900', moq: '5000' } })).status, 303);
  assert.equal(db.tables.dev_quotes.length, 1); assert.equal((await db.get('dev_messages', m1.id)).email.quote_id, db.tables.dev_quotes[0].id);
  assert.doesNotMatch((await req(base, 'GET', `/admin/projects/${p.id}?tab=quotes`, { cookie })).text, /Quotes found in replies/);
});

test('customs: a 7501 finds its shipment (SCAC-prefixed B/L, most POs, item codes), orphans re-match, link / unlink by hand, add a 7501 on the shipment', async (t) => {
  const CU = require('../src/customs');
  // matching rules, no database
  const cs = [{ id: 'A', fwd: { hbl_no: 'NBAF2610333A' } }, { id: 'B', fwd: { mbl_no: 'ONEYNGBG01234500' } }, { id: 'C', fwd: {} }];
  const ls = [{ container_id: 'A', po: '600018', sku: 'BB 01' }, { container_id: 'A', po: '600020', sku: 'BB 02' }, { container_id: 'C', po: '600020', sku: 'CC 09' }, { container_id: 'C', po: '700001', sku: 'CC 10' }];
  assert.equal(CU.matchContainer({ hbls: ['ANBF NBAF2610333A'] }, { containers: cs, lines: ls }).container.id, 'A');   // SCAC prefix
  assert.equal(CU.matchContainer({ hbls: [], mbl: 'ONEY NGBG01234500' }, { containers: cs, lines: ls }).container.id, 'B');
  assert.equal(CU.matchContainer({ pos: ['PO#600018', '600020'] }, { containers: cs, lines: ls }).container.id, 'A');   // 600020 split over A and C: A has more
  assert.equal(CU.matchContainer({ pos: ['600020'] }, { containers: cs, lines: ls }).container, null);                // a tie stays open
  cs[2].fwd = { atd: '2026-10-01', eta: '2026-11-01' };
  const byCode = { entry_date: '2026-11-03', lines: [{ codes: ['CC 09'] }, { codes: ['CC 10'] }] };
  assert.equal(CU.matchContainer(byCode, { containers: cs, lines: ls }).container.id, 'C');
  assert.equal(CU.matchContainer({ ...byCode, entry_date: '2026-08-01' }, { containers: cs, lines: ls }).container, null);   // a reorder's older 7501
  assert.equal(CU.matchContainer(byCode, { containers: cs, lines: ls, taken: new Set(['C']) }).container, null);         // C has its 7501
  assert.equal(CU.matchContainer({ entry_date: '2026-08-01', pos: ['700001'] }, { containers: cs, lines: ls }).container, null);
  assert.equal(CU.blSame('NBAF26', 'XNBAF26'), false);   // too short to match on the tail

  process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('api.anthropic.com')) {
      const b = JSON.parse(opts.body); const name = b.tool_choice?.name || b.tools?.[0]?.name;
      const input = name === 'review_hts' ? { lines: [] } : { is_entry_summary: true, entry_no: '9T2-0091204-1', entry_date: '2026-11-28', hbls: [], entered_value: 20000, duty: 2500, mpf: 70, hmf: 25, total: 2595, lines: [{ line_no: '001', description: 'Toys', hts: '9503.00.0073', rate: 'FREE', duty: 2500, value: 20000, qty: 100, qty_unit: 'NO' }] };
      return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name, input }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const PL = require('../src/planning'); const d = (n) => PL.addDays(PL.today(), n);
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko Import&Export' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', created_at: '2026-01-01T00:00:00Z', fwd: { hbl_no: 'NBAF2610333A', atd: d(-30), eta: d(-3), ata: d(-3) } });
  for (const po of ['600018', '600020', '6101']) await db.insert('plan_orders', { supplier_id: s.id, po, sku: `SK ${po}`, product: `Item ${po}`, qty: 100, unit_price: 2, container_id: c.id, shipped: true });
  const c2 = await db.insert('plan_containers', { port: 'CNYTN', box: '20GP', status: 'shipped', created_at: '2026-01-02T00:00:00Z', fwd: { hbl_no: 'SZXA0000111', atd: d(-20), eta: d(5) } });

  // a 7501 read in Customs before the B/L was on the shipment (no container) — B/L printed with the forwarder's SCAC
  const orphan = await db.insert('customs_entries', { entry_no: '9T2-0091204-1', entry_date: d(-1), status: 'pending', container_id: null, hbls: ['ANBFNBAF2610333A'], pos: [], duty: 2500, fees: 95, facts: {}, lines: [], files: [] });
  let det = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.equal((await db.get('customs_entries', orphan.id)).container_id, c.id);
  assert.match((await db.get('customs_entries', orphan.id)).match_reason, /house B\/L/);
  assert.deepEqual((await db.get('customs_entries', orphan.id)).pos.sort(), ['600018', '600020', '6101']);
  assert.match(det, /Record →/);

  // unlink by hand (Customs review) → stays unlinked; the shipment offers it to link back
  let v = JSON.parse((await req(base, 'GET', `/admin/logistics/customs/${orphan.id}/view`, { cookie })).text).view;
  assert.ok(v.ships.some((x) => x.id === c.id && x.on)); assert.ok(v.ships.some((x) => x.id === c2.id));
  v = JSON.parse((await req(base, 'POST', `/admin/logistics/customs/${orphan.id}/container`, { cookie, form: { container: '' } })).text).view;
  assert.equal(v.container, null);
  det = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.equal((await db.get('customs_entries', orphan.id)).container_id, null);
  assert.match(det, /Link a 7501 ▾/); assert.match(det, /9T2-0091204-1/); assert.match(det, /\+ Add 7501/);
  let r = await req(base, 'POST', `/admin/orders/shipments/${c.id}/customs-link`, { cookie, form: { entry: orphan.id } });
  assert.equal(r.status, 303);
  assert.equal((await db.get('customs_entries', orphan.id)).container_id, c.id);
  assert.equal((await db.get('customs_entries', orphan.id)).match_reason, 'linked by hand');
  // change to another shipment from the review
  v = JSON.parse((await req(base, 'POST', `/admin/logistics/customs/${orphan.id}/container`, { cookie, form: { container: c2.id } })).text).view;
  assert.equal(v.container.id, c2.id);
  await db.update('customs_entries', { id: orphan.id }, { status: 'discarded' });

  // add the 7501 from the shipment: the file name says 7501 → type set; no PO needed; read into Customs, linked here
  det = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(det, /value="Customs entry"/);
  const fd0 = new FormData(); fd0.append('file', new Blob([Buffer.from('%PDF-1.4 7501')], { type: 'application/pdf' }), '9T2-0091204-1-7501 (002) (3).pdf');
  const sc = await (await fetch(`${base}/admin/orders/shipments/${c.id}/upload/scan`, { method: 'POST', body: fd0, headers: { cookie } })).json();
  assert.equal(sc.kind, 'Customs entry');
  const fd = new FormData(); fd.append('kind', 'Customs entry'); fd.append('file', new Blob([Buffer.from('%PDF-1.4 7501')], { type: 'application/pdf' }), '9T2-0091204-1-7501.pdf');
  const up = await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  assert.equal(up.status, 303); assert.match(up.headers.get('location'), /\/admin\/logistics\/customs\?review=/);
  const made = (await db.list('customs_entries')).find((e) => e.status === 'pending' && e.id !== orphan.id);
  assert.equal(made.container_id, c.id); assert.equal(made.match_reason, 'added on this shipment');
  det = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(det, /Record →/); assert.match(det, /9T2-0091204-1-7501\.pdf/);
});

test('warehouse: container number found wherever it was recorded (forwarder facts, supplier shipping confirmation) — list, receiving, seal check', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const WH = require('../src/warehouse'); const T = WH.laNow().day; const PL = require('../src/planning');
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko Import&Export' });
  // NB0027: number and seal only in the forwarder's facts (as on the shipment page)
  const a = await db.insert('plan_containers', { name: 'NB0027', port: 'CNNGB', box: '20GP', status: 'shipped', fwd: { hbl_no: 'NBAF2610333A', container_no: 'EGHU 3571618', seal_no: 'EMCSL1234', eta: PL.addDays(T, -3), ata: PL.addDays(T, -3) }, delivery: { date: T, status: 'confirmed' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600018', sku: 'A1', product: 'Bath seat', cartons: 501, qty: 2000, container_id: a.id, shipped: true });
  // YN0010: number only on the supplier's shipping confirmation
  const b = await db.insert('plan_containers', { name: 'YN0010', port: 'CNYTN', box: '40HQ', status: 'shipped', fwd: { eta: PL.addDays(T, -1), ata: PL.addDays(T, -1) }, delivery: { date: PL.addDays(T, 1), status: 'confirmed' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '900020', sku: 'B1', product: 'Cup', cartons: 995, qty: 5000, container_id: b.id, shipped: true });
  await db.insert('ship_confirmations', { supplier_id: s.id, pos: ['900020'], container_id: b.id, mode: 'FCL', status: 'received', facts: { container_no: 'TGHU 8812345', seal_no: 'YM771' }, missing: [], log: [] });

  const rows = await WH.board(db, T);
  assert.equal(rows.find((x) => x.r.c.id === a.id).r.c.container_no, 'EGHU3571618');
  assert.equal(rows.find((x) => x.r.c.id === b.id).r.c.container_no, 'TGHU8812345');
  assert.equal(rows.find((x) => x.r.c.id === b.id).r.c.seal_no, 'YM771');
  assert.equal((await db.get('plan_containers', b.id)).container_no, undefined);   // not written back

  const pg = (await req(base, 'GET', '/admin/warehouse', { cookie })).text;
  assert.match(pg, /EGHU 3571618/); assert.match(pg, /TGHU 8812345/);   // the title, or the line under it when the title is the booking no.
  assert.doesNotMatch(pg, /no container no\. yet/);
  const wl = (await req(base, 'GET', '/admin/wh', { cookie })).text;
  assert.match(wl, /EGHU3571618/); assert.match(wl, /TGHU8812345/);
  const wc = (await req(base, 'GET', `/admin/wh/${b.id}`, { cookie })).text;
  assert.match(wc, /<h1>TGHU8812345<\/h1>/); assert.match(wc, /Container number is <b>TGHU8812345<\/b>/);
});

test('warehouse bell: arrived containers only — ask the forwarder for customs / LFD / delivery; cc Marsel + Jess; logged', async (t) => {
  const realFetch = global.fetch; const sent = []; process.env.RESEND_API_KEY = 're_test';
  global.fetch = async (url, opts) => { if (String(url).includes('api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'em_1' }), { status: 200 }); } return realFetch(url, opts); };
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; server.close(); });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const WH = require('../src/warehouse'); const PL = require('../src/planning'); const T = WH.laNow().day;
  const fw = await db.insert('forwarders', { company: 'Affinity Shipping (USA), Inc', email: 'jenny@affinity.test', contacts: [{ name: 'Jenny Wu', email: 'jenny@affinity.test', role: 'main' }, { name: '', email: 'ops@affinity.test', role: 'cc' }] });
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko' });
  const a = await db.insert('plan_containers', { name: 'YN0013', port: 'CNYTN', box: 'LCL', status: 'shipped', fwd: { forwarder: 'Affinity Shipping (USA), Inc', forwarder_id: fw.id, container_no: 'ZCSU7687624', hbl_no: 'SZXA2611203', eta: PL.addDays(T, -1), ata: PL.addDays(T, -1) } });
  const b = await db.insert('plan_containers', { name: 'YN0011', port: 'CNNGB', box: '40HQ', status: 'shipped', fwd: { forwarder: 'Affinity Shipping (USA), Inc', forwarder_id: fw.id, container_no: 'CAJU7332872', atd: PL.addDays(T, -25), eta: PL.addDays(T, 3) } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600031', sku: 'A', product: 'A', cartons: 223, qty: 1000, container_id: a.id, shipped: true });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600025', sku: 'B', product: 'B', cartons: 587, qty: 1000, container_id: b.id, shipped: true });

  const pg = (await req(base, 'GET', '/admin/warehouse', { cookie })).text;
  assert.match(pg, new RegExp(`data-open-dialog="wh-ask-${a.id}"`)); assert.doesNotMatch(pg, new RegExp(`wh-ask-${b.id}`));   // on the water: no bell
  assert.match(pg, /Status, customs &amp; delivery · PO 600031 · Container ZCSU 7687624/);
  assert.match(pg, /value="jenny@affinity\.test"/); assert.match(pg, /ops@affinity\.test, marsel@lulyboo\.com, jess@lulyboo\.com/);
  assert.match(pg, /Dear Jenny,/); assert.match(pg, /Customs clearance — released\?/); assert.match(pg, /Last free day/);

  // not arrived → refused
  await req(base, 'POST', `/admin/warehouse/${b.id}/ask-status`, { cookie, form: { to: 'jenny@affinity.test', subject: 'x', body: 'y' } });
  assert.equal(sent.length, 0);
  const r = await req(base, 'POST', `/admin/warehouse/${a.id}/ask-status`, { cookie, form: { to: 'jenny@affinity.test', cc: 'marsel@lulyboo.com, jess@lulyboo.com', subject: 'Status, customs & delivery · PO 600031 · Container ZCSU 7687624 (edited)', body: 'Dear Jenny,\n\nUpdate please.' } });
  assert.equal(r.status, 303);
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].to, ['jenny@affinity.test']); assert.deepEqual(sent[0].cc, ['marsel@lulyboo.com', 'jess@lulyboo.com']);
  assert.match(sent[0].subject, /\(edited\)$/); assert.match(JSON.stringify(sent[0].reply_to), /shipments@/);
  assert.equal((await db.get('plan_containers', a.id)).fwd.asked.at(-1).what, 'status');
  assert.match((await req(base, 'GET', '/admin/warehouse', { cookie })).text, /class="wh-bell asked"/);
});

test('PO lines: SKU first (from the line, else the product list), product name under it; no SKU says so', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Ningbo Benno Childcare' });
  await db.insert('products', { supplier_id: s.id, product_name: 'Basic Baby Car Mirror', supplier_sku: 'BCM 001' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '200016', product: 'Basic Baby Car Mirror', qty: 6504, port: 'CNNGB', status: 'production' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '200016', sku: 'ACM B', product: 'Animal Car Mirror – Bear', qty: 3000, port: 'CNNGB', status: 'production' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '200016', product: 'Head support pillow', qty: 20, port: 'CNNGB', status: 'production' });
  const pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=200016`, { cookie })).text;
  assert.match(pg, /<th>SKU · Product<\/th>/);
  assert.match(pg, /class="or-pc or-sku" tabindex="0" data-popcard>BCM 001/); assert.match(pg, /<div class="or-pname">Basic Baby Car Mirror<\/div>/); assert.match(pg, /from the product list/);
  assert.match(pg, /data-popcard>ACM B/); assert.match(pg, /<div class="or-pname">Animal Car Mirror – Bear<\/div>/);
  assert.match(pg, /data-popcard>Head support pillow/); assert.match(pg, /<div class="or-pname">no SKU<\/div>/);
});

test('shipping documents: empty document boxes are upload targets (kind set), the photos box takes several photos, filled boxes are not', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const PL = require('../src/planning');
  const s = await db.insert('suppliers', { name: 'Ningbo Benno Childcare' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'planned' });
  const l = await db.insert('plan_orders', { supplier_id: s.id, po: '200016', sku: 'BCM 001', product: 'Mirror', qty: 6504, port: 'CNNGB', status: 'production', ready_date: PL.addDays(PL.today(), 9), container_id: c.id });
  const sc = await db.insert('ship_confirmations', { supplier_id: s.id, pos: ['200016'], order_ids: [l.id], container_id: c.id, mode: 'FCL', status: 'sent', sent_at: new Date().toISOString(), code: 'LBS-T1', log: [] });
  const url = `/admin/orders/view?supplier=${s.id}&po=200016`;
  let pg = (await req(base, 'GET', url, { cookie })).text;
  assert.match(pg, /data-sd-drop="\/admin\/orders\/shipping\/[^"]+\/upload" data-kind="Invoice"/);
  assert.match(pg, /data-kind="Packing list"/); assert.match(pg, /data-kind="Loading photos"[^>]*data-sd-photos/); assert.match(pg, /accept="image\/\*,\.heic" multiple hidden aria-label="Add loading photos"/);
  // what the box posts: one file + its kind
  const fd = new FormData(); fd.append('file', new Blob([Buffer.from('%PDF-1.4')], { type: 'application/pdf' }), 'CI-200016.pdf'); fd.append('kind', 'Invoice'); fd.append('back', url);
  const r = await fetch(`${base}/admin/orders/shipping/${sc.id}/upload`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  assert.equal(r.status, 303);
  assert.equal((await db.list('plan_files')).find((f) => f.name === 'CI-200016.pdf').kind, 'Invoice');
  pg = (await req(base, 'GET', url, { cookie })).text;
  assert.doesNotMatch(pg, /data-sd-drop[^>]+data-kind="Invoice"/); assert.match(pg, /data-kind="Packing list"/);
  // loading photos: several at once
  const fp = new FormData(); for (const n of ['load-1.jpg', 'load-2.jpg']) fp.append('file', new Blob([Buffer.from('jpg')], { type: 'image/jpeg' }), n); fp.append('kind', 'Loading photos'); fp.append('back', url);
  assert.equal((await fetch(`${base}/admin/orders/shipping/${sc.id}/upload`, { method: 'POST', body: fp, headers: { cookie }, redirect: 'manual' })).status, 303);
  assert.deepEqual((await db.list('plan_files')).filter((f) => f.kind === 'Loading photos').map((f) => f.name).sort(), ['load-1.jpg', 'load-2.jpg']);
  pg = (await req(base, 'GET', url, { cookie })).text; assert.match(pg, /data-kind="Loading photos"[^>]*data-sd-photos[^>]*title="[^"]*2 so far/, 'more photos can be added'); assert.match(pg, /load-1\.jpg/);
});

test('shipping documents: one file for CI + PL — detected by name, linked by hand, unlinked without deleting; other pairs via `also`', async (t) => {
  const SD = require('../src/shipdocs');
  assert.equal(SD.kindOf('PO 100011 LULYBOO CI&PL 11272026.pdf'), 'Invoice & packing list');
  assert.equal(SD.kindOf('CI_PL 200016.xlsx'), 'Invoice & packing list');
  assert.equal(SD.kindOf('PI PL 200016.pdf'), 'Packing list');
  assert.equal(SD.kindOf('Commercial Invoice.pdf'), 'Invoice');
  assert.deepEqual(SD.kindsFor(['Packing list', 'Invoice'], 'Packing list'), { kind: 'Invoice & packing list', also: [] });
  assert.deepEqual(SD.kindsFor(['Bill of lading', 'Warehouse receipt'], 'Bill of lading'), { kind: 'Bill of lading', also: ['Warehouse receipt'] });
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const PL = require('../src/planning');
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'planned' });
  const l = await db.insert('plan_orders', { supplier_id: s.id, po: '100011', sku: 'BT', product: 'Bath toys', qty: 6000, port: 'CNNGB', status: 'production', ready_date: PL.addDays(PL.today(), 5), container_id: c.id });
  const sc = await db.insert('ship_confirmations', { supplier_id: s.id, pos: ['100011'], order_ids: [l.id], container_id: c.id, mode: 'FCL', status: 'received', received_at: new Date().toISOString(), code: 'LBS-AB12', log: [], created_at: '2026-11-20T00:00:00Z' });
  const f = await db.insert('plan_files', { supplier_id: s.id, shipment_id: sc.id, name: 'PO 100011 CI&PL.pdf', path: 'x/a.pdf', content_type: 'application/pdf', kind: 'Packing list', pos: ['100011'], created_at: '2026-11-27T05:00:00Z' });
  const url = `/admin/orders/view?supplier=${s.id}&po=100011`;
  let pg = (await req(base, 'GET', url, { cookie })).text;
  assert.match(pg, /In a file already here\?/); assert.match(pg, /Use this file as the commercial invoice too/);
  await req(base, 'POST', `/admin/orders/shipping/${sc.id}/files/${f.id}/link`, { cookie, form: { key: 'Invoice', on: '1', back: url } });
  assert.equal((await db.get('plan_files', f.id)).kind, 'Invoice & packing list');
  assert.ok(!(await db.get('ship_confirmations', sc.id)).missing.includes('Invoice'));
  pg = (await req(base, 'GET', url, { cookie })).text;
  assert.equal((pg.match(/class="sd-also"[^>]*>CI \+ PL</g) || []).length, 2);
  // unlink from the invoice row: the file stays, as the packing list
  await req(base, 'POST', `/admin/orders/shipping/${sc.id}/files/${f.id}/link`, { cookie, form: { key: 'Invoice', on: '0', back: url } });
  assert.equal((await db.get('plan_files', f.id)).kind, 'Packing list');
  assert.ok((await db.get('ship_confirmations', sc.id)).missing.includes('Invoice'));
  // another pair: B/L that is also the warehouse receipt → `also`
  const b = await db.insert('plan_files', { supplier_id: s.id, shipment_id: sc.id, name: 'HBL.pdf', path: 'x/b.pdf', content_type: 'application/pdf', kind: 'Bill of lading', pos: ['100011'] });
  await req(base, 'POST', `/admin/orders/shipping/${sc.id}/files/${b.id}/link`, { cookie, form: { key: 'Warehouse receipt', on: '1', back: url } });
  assert.deepEqual((await db.get('plan_files', b.id)).also, ['Warehouse receipt']);
  assert.ok(!(await db.get('ship_confirmations', sc.id)).missing.includes('Warehouse receipt'));
});

test('follow-ups list: tiles filter by view, type chips, search, move all overdue to today, new-follow-up popup', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const C = require('../src/crm'); const T = C.localNow().date;
  const s = await db.insert('suppliers', { name: 'Shenzhen Kean' });
  const a = await db.insert('crm_tasks', { done: false, title: 'Ask for CPC certificate', type: 'Email', supplier_id: s.id, due_date: C.addDays(T, -10), notes: 'Need the 2026 version' });
  await db.insert('crm_tasks', { done: false, title: 'Quarterly price review', type: 'Call', supplier_id: s.id, due_date: C.addDays(T, 20) });
  await db.insert('supplier_activities', { done: false, supplier_id: s.id, summary: 'Chase revised quote', follow_up_date: C.addDays(T, -3) });
  let pg = (await req(base, 'GET', '/admin/crm', { cookie })).text;
  assert.match(pg, /<h1>Follow-ups<\/h1>/); assert.match(pg, /<b>2<\/b><span>overdue<\/span>/); assert.match(pg, /10 days late/);
  assert.match(pg, /Need the 2026 version/); assert.match(pg, /id="fu-new"/); assert.match(pg, /Move all to today/); assert.match(pg, /1 open follow-up|3 open follow-ups/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/crm?view=later', { cookie })).text, /Ask for CPC certificate/);
  assert.match((await req(base, 'GET', '/admin/crm?type=Call', { cookie })).text, /Quarterly price review/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/crm?type=Call', { cookie })).text, /Ask for CPC/);
  assert.match((await req(base, 'GET', '/admin/crm?q=2026+version', { cookie })).text, /Ask for CPC/);
  const r = await req(base, 'POST', '/admin/crm/tasks/overdue-today', { cookie, form: { back: '/admin/crm' } });
  assert.equal(r.status, 303);
  assert.equal((await db.get('crm_tasks', a.id)).due_date, T);
  assert.equal(db.tables.supplier_activities[0].follow_up_date, T);
  pg = (await req(base, 'GET', '/admin/crm', { cookie })).text;
  assert.match(pg, /<b>0<\/b><span>overdue<\/span>/); assert.match(pg, /<b>2<\/b><span>due today<\/span>/);
});

test('follow-ups: RFQ follow-up titles shown clean ("Follow up RFQ LB-…: RFQ: …" → the subject), RFQ number on hover', async (t) => {
  const C = require('../src/crm');
  assert.deepEqual(C.cleanTitle('Follow up RFQ LB-1009: RFQ: Non-silicone Pet Feeding Mat (~40x60cm, cotton + rubber)'), { title: 'Non-silicone Pet Feeding Mat (~40x60cm, cotton + rubber)', ref: 'LB-1009' });
  assert.equal(C.cleanTitle('Follow up RFQ LB-1009: RFQ').title, 'RFQ LB-1009');
  assert.equal(C.cleanTitle('Chase sample tracking number').title, 'Chase sample tracking number');
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Pet Co' });
  const r = await db.insert('info_requests', { ref: 'LB-1009', supplier_id: s.id, subject: 'RFQ: Non-silicone Pet Feeding Mat', kind: 'rfq' });
  await db.insert('crm_tasks', { done: false, supplier_id: s.id, request_id: r.id, type: 'Follow-up', title: 'Follow up RFQ LB-1009: RFQ: Non-silicone Pet Feeding Mat (~40x60cm, cotton + rubber)', due_date: C.localNow().date });
  const pg = (await req(base, 'GET', '/admin/crm', { cookie })).text;
  assert.match(pg, /data-popcard>Non-silicone Pet Feeding Mat \(~40x60cm, cotton \+ rubber\)<span class="or-pc-card"><b>RFQ LB-1009<\/b>/);
  assert.match(pg, new RegExp(`href="/admin/requests/${r.id}">Open LB-1009 →`));
  assert.doesNotMatch(pg, /<span class="cf-tyl">Follow-up<\/span>/);
});

test('development project: Asana link in the internal block (https only), shown in the header', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const p = await db.insert('dev_projects', { ref: 'DP-1011', name: 'Cat headphone', status: 'Draft', current_version: 1, extra_fields: [] });
  let pg = (await req(base, 'GET', `/admin/projects/${p.id}?tab=spec`, { cookie })).text;
  assert.match(pg, /name="asana_url"/); assert.doesNotMatch(pg, /Asana ↗/);
  await req(base, 'POST', `/admin/projects/${p.id}`, { cookie, form: { name: 'Cat headphone', status: 'Draft', asana_url: 'https://app.asana.com/0/1209/list' } });
  assert.equal((await db.get('dev_projects', p.id)).asana_url, 'https://app.asana.com/0/1209/list');
  pg = (await req(base, 'GET', `/admin/projects/${p.id}?tab=spec`, { cookie })).text;
  assert.match(pg, /href="https:\/\/app\.asana\.com\/0\/1209\/list" target="_blank" rel="noopener" title="Open the Asana project">Asana ↗/);
  await req(base, 'POST', `/admin/projects/${p.id}`, { cookie, form: { name: 'Cat headphone', status: 'Draft', asana_url: 'javascript:alert(1)' } });
  assert.equal((await db.get('dev_projects', p.id)).asana_url, 'https://app.asana.com/0/1209/list');
  await req(base, 'POST', `/admin/projects/${p.id}`, { cookie, form: { name: 'Cat headphone', status: 'Draft', asana_url: '' } });
  assert.equal((await db.get('dev_projects', p.id)).asana_url, null);
});

test('development list: Asana link icon — open when linked, paste a link from the list', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const a = await db.insert('dev_projects', { ref: 'DP-1011', name: 'Cat headphone', status: 'Draft', current_version: 1, extra_fields: [], asana_url: 'https://app.asana.com/0/1/list' });
  const b = await db.insert('dev_projects', { ref: 'DP-1012', name: 'Sponge bather', status: 'Draft', current_version: 1, extra_fields: [] });
  let pg = (await req(base, 'GET', '/admin/projects', { cookie })).text;
  assert.match(pg, /class="dp-as on" href="https:\/\/app\.asana\.com\/0\/1\/list" target="_blank"/);
  assert.match(pg, new RegExp(`action="/admin/projects/${b.id}/asana"`));
  let r = await req(base, 'POST', `/admin/projects/${b.id}/asana`, { cookie, form: { asana_url: 'ftp://x', back: '/admin/projects?status=Draft' } });
  assert.equal(r.location, '/admin/projects?status=Draft'); assert.equal((await db.get('dev_projects', b.id)).asana_url ?? null, null);
  r = await req(base, 'POST', `/admin/projects/${b.id}/asana`, { cookie, form: { asana_url: 'https://app.asana.com/0/2/list', back: 'https://evil.example' } });
  assert.equal(r.location, '/admin/projects'); assert.equal((await db.get('dev_projects', b.id)).asana_url, 'https://app.asana.com/0/2/list');
  pg = (await req(base, 'GET', '/admin/projects', { cookie })).text;
  assert.equal((pg.match(/class="dp-as on"/g) || []).length, 2); assert.ok(a);
});

test('samples ↔ development thread: a sample for the project + supplier shows on the thread, links back, and new ones get linked', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Taizhou Elsa Baby Products' });
  const other = await db.insert('suppliers', { name: 'Other Co' });
  const p = await db.insert('dev_projects', { ref: 'DP-1002', name: 'Training seat (custom print)', status: 'Sourcing', current_version: 1, extra_fields: [] });
  const inv = await db.insert('dev_invitations', { project_id: p.id, supplier_id: s.id, status: 'Quoted', ack_version: 1, created_at: new Date().toISOString() });
  // like SMP-1008: requested from the Samples page — project set, thread not
  const old = await db.insert('samples', { ref: 'SMP-1008', title: 'Training Potty Seat', supplier_id: s.id, project_id: p.id, invitation_id: null, status: 'Shipped', created_at: new Date().toISOString() });
  await db.insert('samples', { ref: 'SMP-1009', title: 'Not this supplier', supplier_id: other.id, project_id: p.id, invitation_id: null, status: 'Requested', created_at: new Date().toISOString() });
  let th = (await req(base, 'GET', `/admin/projects/${p.id}/suppliers/${inv.id}`, { cookie })).text;
  assert.match(th, new RegExp(`href="/admin/samples/${old.id}">SMP-1008`)); assert.doesNotMatch(th, /SMP-1009/); assert.doesNotMatch(th, /No samples yet/);
  // the sample page links to the thread and saves the link
  const sp = (await req(base, 'GET', `/admin/samples/${old.id}`, { cookie })).text;
  assert.match(sp, new RegExp(`href="/admin/projects/${p.id}\\?tab=samples"[^>]*>.*<b>DP-1002</b>`)); assert.match(sp, new RegExp(`href="/admin/projects/${p.id}/suppliers/${inv.id}"[^>]*>conversation`));
  assert.equal((await db.get('samples', old.id)).invitation_id, inv.id);
  // a new sample from the Samples page with the project chosen is linked to the thread
  const r = await req(base, 'POST', '/admin/samples', { cookie, form: { supplier_id: s.id, project_id: p.id, title: 'Revised seat', qty: '2' } });
  assert.equal(r.status, 303);
  const made = (await db.list('samples')).find((x) => x.title === 'Revised seat');
  assert.equal(made.invitation_id, inv.id);
  th = (await req(base, 'GET', `/admin/projects/${p.id}/suppliers/${inv.id}`, { cookie })).text;
  assert.match(th, new RegExp(made.ref));
});

test('development list: category column (click to filter) and category filter', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  await db.insert('dev_projects', { ref: 'DP-1012', name: 'Sponge bather', category: 'Bath', status: 'Draft', current_version: 1, extra_fields: [] });
  await db.insert('dev_projects', { ref: 'DP-1011', name: 'Cat headphone', category: null, status: 'Draft', current_version: 1, extra_fields: [] });
  let pg = (await req(base, 'GET', '/admin/projects', { cookie })).text;
  assert.match(pg, /<th>Category<\/th>/); assert.match(pg, /class="dp-cat" href="\/admin\/projects\?category=Bath"[^>]*>Bath<\/a>/); assert.match(pg, /dp-cat none">No category/);
  pg = (await req(base, 'GET', '/admin/projects?category=Bath', { cookie })).text;
  assert.match(pg, /Sponge bather/); assert.doesNotMatch(pg, /Cat headphone/);
  pg = (await req(base, 'GET', '/admin/projects?category=-', { cookie })).text;
  assert.match(pg, /Cat headphone/); assert.doesNotMatch(pg, /Sponge bather/);
});

test('users: warehouse account without email — temp password required, sign in by username, lockout after 5, admin reset, 12h session', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  // other roles still need an email; warehouse without email needs a password
  await req(base, 'POST', '/admin/users', { cookie, form: { name: 'Ana', username: 'ana', email: '', role: 'manager', password: 'ocean-maple-lemon-54' } });
  assert.equal((await db.list('staff_users')).length, 0);
  await req(base, 'POST', '/admin/users', { cookie, form: { name: 'Luis', username: 'luis', email: '', role: 'warehouse' } });
  assert.equal((await db.list('staff_users')).length, 0);
  await req(base, 'POST', '/admin/users', { cookie, form: { name: 'Luis', username: 'luis', email: '', role: 'warehouse', password: 'ocean-maple-lemon-54' } });
  const u = (await db.list('staff_users'))[0];
  assert.equal(u.email, null); assert.equal(u.must_change, true);
  assert.match((await req(base, 'GET', '/admin/users', { cookie })).text, /no email · password only/);
  // "null" can't sign in as an account without email
  let r = await req(base, 'POST', '/admin/login', { form: { username: 'null', password: 'ocean-maple-lemon-54' } });
  assert.ok(!r.cookies.some((c) => /^lb_admin=[^;]+/.test(c) && !/lb_admin=;/.test(c)));
  // username + password works, session is 12 hours
  r = await req(base, 'POST', '/admin/login', { form: { username: 'luis', password: 'ocean-maple-lemon-54' } });
  const ck = r.cookies.find((c) => c.startsWith('lb_admin='));
  assert.ok(ck); assert.match(ck, /Max-Age=43200/i);
  // 5 wrong passwords lock the account; even the right one is refused while locked
  for (let i = 0; i < 5; i++) await req(base, 'POST', '/admin/login', { form: { username: 'luis', password: `wrong-${i}-password` } });
  r = await req(base, 'POST', '/admin/login', { form: { username: 'luis', password: 'ocean-maple-lemon-54' } });
  assert.ok(!r.cookies.some((c) => c.startsWith('lb_admin=') && !/lb_admin=;/.test(c)));
  assert.match((await req(base, 'GET', `/admin/users/${u.id}`, { cookie })).text, /Locked after too many wrong passwords/);
  // admin sets a new temporary password: unlocks, signs out (session version up), must change
  await req(base, 'POST', `/admin/users/${u.id}/password`, { cookie, form: { password: 'willow-tiger-birch-33' } });
  const u2 = await db.get('staff_users', u.id);
  assert.equal(u2.must_change, true); assert.equal(u2.session_version, (u.session_version || 1) + 1);
  r = await req(base, 'POST', '/admin/login', { form: { username: 'luis', password: 'willow-tiger-birch-33' } });
  assert.ok(r.cookies.some((c) => c.startsWith('lb_admin=') && !/lb_admin=;/.test(c)));
  await req(base, 'POST', `/admin/users/${u.id}/signout`, { cookie });
  assert.equal((await db.get('staff_users', u.id)).session_version, u2.session_version + 1);
});

test('record-only shipment: a PO added to the portal after the record was saved links on the next view', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const y = await db.insert('suppliers', { name: 'YangXing Toys' }); const z = await db.insert('suppliers', { name: 'Ningbo Coooko' });
  await db.insert('plan_orders', { supplier_id: y.id, po: '610000', sku: 'A', product: 'A', qty: 100 });
  // saved when only 610000 was in the portal
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: '40HQ', status: 'arrived', record_only: true, created_at: '2026-11-01T00:00:00Z',
    fwd: { carrier: 'ONE', vessel: 'ONE FORWARD', voyage: '011E', mbl_no: 'ONEYSZPGX1565502', atd: '2026-11-04', ata: '2026-11-21' },
    record: { name: 'YN0009', pos: [{ sid: y.id, po: '610000' }], pos_text: ['610000', '310002'] } });
  let pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(pg, /310002 <span class="sub">not in the portal/);
  // PO 310002 is entered later (e.g. booked in the same container)
  await db.insert('plan_orders', { supplier_id: z.id, po: 'PO 310002', sku: 'B', product: 'B', qty: 200 });
  pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.doesNotMatch(pg, /not in the portal/);
  assert.match(pg, new RegExp(`href="/admin/orders/view\\?supplier=${z.id}&po=310002">310002</a> <span class="sub">Ningbo Coooko`));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual((await db.get('plan_containers', c.id)).record.pos.map((p) => p.po), ['610000', '310002']);   // link kept
});

test('shipment documents: "CI + PL" with a PL file and an INVOICE file files them separately; a combined file can be split', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Level 10 Fashion' });
  const c = await db.insert('plan_containers', { port: 'CNYTN', box: '40HQ', status: 'shipped', fwd: { atd: '2026-11-20' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '310002', sku: 'DPS', product: 'Dino Potty Seat', qty: 1968, container_id: c.id, shipped: true });
  const up = async (names, kind) => { const fd = new FormData(); fd.append('kind', kind); fd.append('po', `${s.id}|310002`); for (const n of names) fd.append('file', new Blob([Buffer.from(`data ${n}`)], { type: 'application/vnd.ms-excel' }), n); return fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' }); };
  const r = await up(['LULYBOO2610009 PL 492CTNS (3).xlsx', 'LULYBOO2610009 LTSI26100092 INVOICE 492CTNS (2).xls'], 'CIPL');
  assert.equal(r.status, 303);
  const files = await db.list('plan_files');
  assert.equal(files.find((f) => /PL 492CTNS/.test(f.name)).kind, 'Packing list');
  assert.equal(files.find((f) => /INVOICE/.test(f.name)).kind, 'Invoice');
  let pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.doesNotMatch(pg, /✓ CI <em>2<\/em>/); assert.doesNotMatch(pg, /Combined CI &amp; PL/);
  // one file that is both stays combined; it can be split from the CI chip
  for (const f of await db.list('plan_files')) await db.remove('plan_files', { id: f.id });
  await up(['PO 310002 CI&PL.pdf'], 'CIPL');
  const one = (await db.list('plan_files'))[0]; assert.equal(one.kind, 'Invoice & packing list');
  pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(pg, /Only a PL/); assert.match(pg, /✓ Delete from CI and PL/);
  await req(base, 'POST', `/admin/orders/shipments/${c.id}/doc/kind`, { cookie, form: { ref: one.id, to: 'Packing list' } });
  assert.equal((await db.get('plan_files', one.id)).kind, 'Packing list');
});

test('customs 7501: quantity and gross weight swapped by the reader are fixed with the packing list', async (t) => {
  const CU = require('../src/customs');
  // read as "732 KG" with gross "3,540" — the PO says 3,540 pcs
  const a = { qty: 732, unit: 'KG', kg: 3540, value: 2124 };
  assert.equal(CU.fixUnits(a, [{ qty: 3540 }]), true);
  assert.deepEqual([a.qty, a.unit, a.kg], [3540, 'NO', 732]);
  // read as "3,540 KG" — pieces with the wrong unit
  const b = { qty: 3540, unit: 'KG', kg: 732 };
  assert.equal(CU.fixUnits(b, [{ qty: 1770 }, { qty: 1770 }]), true); assert.equal(b.unit, 'NO');
  // a real weight-based line stays as it is
  const c = { qty: 500, unit: 'KG', kg: 520 };
  assert.equal(CU.fixUnits(c, [{ qty: 3000 }]), false); assert.equal(c.unit, 'KG');
  // pieces already: untouched
  const d = { qty: 3540, unit: 'NO', kg: 732 };
  assert.equal(CU.fixUnits(d, [{ qty: 3540 }]), false);

  // an entry already saved with the swap is corrected when its review opens
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const e = await db.insert('customs_entries', { entry_no: '9T2-1', status: 'pending', facts: {}, files: [], pos: [], hbls: [],
    lines: [{ no: '002', description: 'OTH.PLSTIC MAT', hts: '3926.90.9989', qty: 732, unit: 'KG', kg: 3540, value: 2124, duty: 537.37, extras: [], products: [{ code: 'WTF 001', name: 'Water Teether - Fruits', qty: 3540 }] }] });
  const v = JSON.parse((await req(base, 'GET', `/admin/logistics/customs/${e.id}/view`, { cookie })).text).view;
  assert.equal(v.lines[0].qty, 3540); assert.equal(v.lines[0].unit, 'NO'); assert.equal(v.lines[0].kg, 732); assert.equal(v.lines[0].value_pc, 0.6);
  assert.equal((await db.get('customs_entries', e.id)).lines[0].qty, 3540);
});

test('warehouse receiving: arrival photos can be added after unloading starts (papers filed as POD); only an Admin deletes, never the last one', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const RV = require('../src/receiving'); const PL = require('../src/planning'); const T = PL.today();
  const c = await db.insert('plan_containers', { name: 'NB0025', port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'TCLU9707538', fwd: { eta: PL.addDays(T, -3), ata: PL.addDays(T, -3), arrived: true }, delivery: { date: T } });
  const l = await db.insert('plan_orders', { po: '600014', sku: 'A', product: 'Bib', cartons: 10, qty: 100, container_id: c.id });
  const img = { name: 'a.jpg', type: 'image/jpeg', buffer: Buffer.from('x') };
  let rc = await RV.start(db, { r: { c, title: 'NB0025', lines: [l] }, container: [img], papers: [img], by: 'Jess' });
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Jess Ruiz', username: 'jess', role: 'warehouse', password: 'temp-pass-1234' } });
  const jess = ck(await req(base, 'POST', '/admin/profile/password', { cookie: ck(await req(base, 'POST', '/admin/login', { form: { username: 'jess', password: 'temp-pass-1234' } })), form: { password: 'jess-pass-5678', confirm: 'jess-pass-5678' } }));
  const send = async (cookie, kind, back) => { const fd = new FormData(); fd.append('kind', kind); fd.append('back', back); fd.append('photos', new Blob(['p1'], { type: 'image/jpeg' }), 'p1.jpg'); fd.append('photos', new Blob(['p2'], { type: 'image/jpeg' }), 'p2.jpg'); return fetch(`${base}/admin/wh/${c.id}/arrival`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' }); };
  // the pages show the "+" tiles
  assert.match((await req(base, 'GET', `/admin/wh/${c.id}`, { cookie: jess })).text, /data-ap-drop/);
  assert.match((await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}`, { cookie: owner })).text, /data-ap-drop/);
  // warehouse adds two papers photos → filed as POD, logged, back to the board
  let r = await send(jess, 'papers', `/admin/wh/${c.id}`);
  assert.equal(r.status, 303); assert.equal(r.headers.get('location'), `/admin/wh/${c.id}`);
  rc = await db.get('wh_receipts', rc.id);
  assert.equal(rc.arrival.papers.length, 3); assert.ok(rc.arrival.papers[2].late); assert.equal(rc.arrival.papers[2].by, 'Jess Ruiz');
  assert.equal((await db.get('plan_containers', c.id)).delivery_files.filter((f) => f.kind === 'Proof of delivery').length, 3);
  assert.match(rc.log.slice(-1)[0].text, /Added 2 driver's papers photos/);
  r = await send(owner, 'container', `/admin/warehouse/receipts/${rc.id}`); assert.equal(r.headers.get('location'), `/admin/warehouse/receipts/${rc.id}`);
  assert.equal((await db.get('wh_receipts', rc.id)).arrival.container.length, 3);
  assert.equal((await send(owner, 'container', 'https://evil.example')).headers.get('location'), `/admin/wh/${c.id}`, 'safe back URL');
  assert.equal((await send(owner, 'other', '')).status, 303); assert.equal((await db.get('wh_receipts', rc.id)).arrival.container.length, 5, 'unknown kind ignored');
  // delete: warehouse can't, admin can, last one stays
  rc = await db.get('wh_receipts', rc.id);
  const p = rc.arrival.papers[2].path;
  assert.equal((await req(base, 'POST', `/admin/wh/${c.id}/arrival/remove`, { cookie: jess, form: { path: p } })).status, 403);
  assert.equal((await req(base, 'POST', `/admin/wh/${c.id}/arrival/remove`, { cookie: owner, form: { path: p } })).status, 303);
  rc = await db.get('wh_receipts', rc.id); assert.equal(rc.arrival.papers.length, 2); assert.ok(!(await db.get('plan_containers', c.id)).delivery_files.some((f) => f.path === p));
  for (const f of rc.arrival.papers) await req(base, 'POST', `/admin/wh/${c.id}/arrival/remove`, { cookie: owner, form: { path: f.path } });
  assert.equal((await db.get('wh_receipts', rc.id)).arrival.papers.length, 1, 'the last papers photo stays');
  // closed once reviewed
  await db.update('wh_receipts', { id: rc.id }, { status: 'reviewed' });
  assert.doesNotMatch((await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}`, { cookie: owner })).text, /data-ap-drop/);
  await send(owner, 'papers', ''); assert.equal((await db.get('wh_receipts', rc.id)).arrival.papers.length, 1);
});

test('shipment documents: a split PO only counts its own CI / PL (earlier part flagged to check); one packing list can cover several POs', async (t) => {
  const db = seedDb();
  const { server, base } = await startServer(db);
  t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const PD = require('../src/podocs');
  const s = await db.insert('suppliers', { name: 'Ningbo Coooko', email: 'lin@coooko.cn' });
  const old = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', loading_date: '2026-11-12', fwd: { booking_no: 'NB0028', atd: '2026-11-12' } });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', fwd: { booking_no: 'NB0031', atd: '2026-12-02' } });
  const L = (cid, po, ctns, qty) => db.insert('plan_orders', { supplier_id: s.id, po, sku: 'X', product: 'P', cartons: ctns, qty, cbm: 1, container_id: cid, shipped: true });
  await L(old.id, '600017', 40, 1680); await L(c.id, '600017', 36, 1512); await L(c.id, '600018', 36, 2880); await L(c.id, '600024', 60, 1200);
  const F = (o) => db.insert('plan_files', { supplier_id: s.id, path: 'x/' + o.name, size: 10, content_type: 'application/pdf', ...o });
  const ci17 = await F({ name: 'CI 600017.pdf', kind: 'Invoice', pos: ['600017'], created_at: '2026-11-10T10:00:00Z' });
  await F({ name: 'CI 600018.pdf', kind: 'Invoice', pos: ['600018', '600024'], created_at: '2026-12-01T10:00:00Z' });
  const pl = await F({ name: 'PL NB0031.xlsx', kind: 'Packing list', pos: ['600018'], created_at: '2026-12-01T10:00:00Z' });
  let st = await PD.check(db, c); let p17 = st.pos.find((p) => p.po === '600017');
  assert.equal(p17.split, true); assert.equal(p17.ci.length, 0, 'earlier file does not count'); assert.equal(p17.ciChk.length, 1); assert.ok(p17.missing.includes('CI'));
  assert.equal(st.pos.find((p) => p.po === '600018').split, false);
  let pg = (await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text;
  assert.match(pg, /⚠ Check/); assert.match(pg, /PO 600017 is split/); assert.match(pg, /36 ctns · 1,512 pcs/); assert.match(pg, /It&#39;s from NB0028|It's from NB0028/);
  assert.match(pg, /One packing list for several POs\? Use:/);
  // the same packing list also covers 600024
  assert.equal((await req(base, 'POST', `/admin/orders/shipments/${c.id}/doc/pos`, { cookie, form: { ref: pl.id, po: '600024' } })).status, 303);
  assert.deepEqual((await db.get('plan_files', pl.id)).pos, ['600018', '600024']);
  st = await PD.check(db, c); assert.equal(st.pos.find((p) => p.po === '600024').pl.length, 1);
  assert.match((await req(base, 'GET', `/admin/orders/shipments/${c.id}`, { cookie })).text, /⧉2/);
  // can't take the last PO off; untick works
  assert.equal((await req(base, 'POST', `/admin/orders/shipments/${c.id}/doc/pos`, { cookie, form: { ref: pl.id, po: '600024' } })).status, 303);
  assert.deepEqual((await db.get('plan_files', pl.id)).pos, ['600018']);
  await req(base, 'POST', `/admin/orders/shipments/${c.id}/doc/pos`, { cookie, form: { ref: pl.id, po: '600018' } });
  assert.deepEqual((await db.get('plan_files', pl.id)).pos, ['600018'], 'last PO stays');
  // confirm the earlier file is for this shipment → counts; or move it to the earlier shipment → missing
  await req(base, 'POST', `/admin/orders/shipments/${c.id}/doc/home`, { cookie, form: { ref: ci17.id, to: 'here' } });
  st = await PD.check(db, c); p17 = st.pos.find((p) => p.po === '600017'); assert.equal(p17.ci.length, 1);
  assert.equal((await PD.check(db, old)).pos[0].ci.length, 0, 'not counted for the earlier shipment any more');
  await req(base, 'POST', `/admin/orders/shipments/${c.id}/doc/home`, { cookie, form: { ref: ci17.id, to: old.id } });
  st = await PD.check(db, c); p17 = st.pos.find((p) => p.po === '600017'); assert.equal(p17.ci.length, 0); assert.equal(p17.ciChk.length, 0); assert.equal(p17.prev.length, 1);
  assert.equal((await PD.check(db, old)).pos[0].ci.length, 1);
  // a file uploaded on this shipment's page belongs to it
  const fd = new FormData(); fd.append('pos', `${s.id}|600017`); fd.append('kind', 'Invoice'); fd.append('file', new Blob(['new'], { type: 'application/pdf' }), 'CI 600017 part 2.pdf');
  assert.equal((await fetch(`${base}/admin/orders/shipments/${c.id}/upload`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' })).status, 303);
  st = await PD.check(db, c); assert.equal(st.pos.find((p) => p.po === '600017').ci.length, 1);
  assert.ok((db.tables.plan_files.find((f) => f.name === 'CI 600017 part 2.pdf').containers || []).includes(c.id));
});

test('warehouse receiving: the receiving report (warehouse receipt) is made again on every submit, withdrawn on a recount and finalised when delivered — never two', async () => {
  const db = seedDb(); const RV = require('../src/receiving'); const PL = require('../src/planning'); const T = PL.today();
  const c = await db.insert('plan_containers', { name: 'NB0025', port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'TCLU9707538', fwd: { eta: PL.addDays(T, -3), arrived: true }, delivery_files: [{ name: 'WR from forwarder.pdf', path: 'delivery/x/wr.pdf', kind: 'Warehouse receipt' }] });
  const l = await db.insert('plan_orders', { po: '600014', sku: 'A', product: 'Bib', cartons: 10, qty: 100, container_id: c.id });
  const img = { name: 'a.jpg', type: 'image/jpeg', buffer: Buffer.from('x') };
  const auto = async () => (await db.get('plan_containers', c.id)).delivery_files.filter((f) => /receiving-report\.pdf$/.test(f.path));
  let rc = await RV.start(db, { r: { c, title: 'NB0025', lines: [l] }, container: [img], papers: [img], by: 'Jess' });
  rc = await RV.addPallet(db, rc, l.id, { ctns: 8 });
  await RV.submit(db, { rc, notes: { [l.id]: '2 short' }, by: 'Jess' });
  let a = await auto(); assert.equal(a.length, 1); const first = a[0].path; assert.ok(db.files.has?.('docs/' + first) ?? true);
  // recount: the old report is withdrawn
  await RV.reopen(db, await db.get('wh_receipts', rc.id), 'Marsel');
  assert.equal((await auto()).length, 0); assert.match((await db.get('wh_receipts', rc.id)).log.at(-1).text, /withdrawn/);
  rc = await RV.addPallet(db, await db.get('wh_receipts', rc.id), l.id, { ctns: 2 });
  await RV.submit(db, { rc, by: 'Jess' });
  a = await auto(); assert.equal(a.length, 1, 'one report, the new one'); assert.notEqual(a[0].path, first); assert.equal(a[0].rev, 2); assert.match(a[0].name, /rev 2/);
  // delivered: made again as the final one
  await RV.reviewed(db, await db.get('wh_receipts', rc.id), 'Marsel');
  const fin = await auto(); assert.equal(fin.length, 1); assert.notEqual(fin[0].path, a[0].path); assert.match(fin[0].note, /reviewed/);
  // the forwarder's own warehouse receipt stays
  assert.ok((await db.get('plan_containers', c.id)).delivery_files.some((f) => f.name === 'WR from forwarder.pdf'));
});

test('warehouse receiving: receipts filed before reports were kept in step (two copies, no revision, not FINAL) are remade when the page is opened', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const PL = require('../src/planning'); const T = PL.today();
  const c = await db.insert('plan_containers', { name: 'NB0025', port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'TCLU9707538', fwd: { booking_no: 'NB0025', eta: PL.addDays(T, -3), arrived: true }, delivered_at: T,
    delivery_files: [{ name: 'Receiving report NB0025 old.pdf', path: `receiving/${'X'}/a-receiving-report.pdf`, kind: 'Warehouse receipt', at: '2026-12-02T17:00:00Z' }] });
  await db.update('plan_containers', { id: c.id }, { delivery_files: [
    { name: 'Receiving report NB0025 v1.pdf', path: `receiving/${c.id}/a-receiving-report.pdf`, kind: 'Warehouse receipt', at: '2026-12-02T17:00:00Z', note: 'Made from the warehouse count' },
    { name: 'Receiving report NB0025 v2.pdf', path: `receiving/${c.id}/b-receiving-report.pdf`, kind: 'Warehouse receipt', at: '2026-12-02T21:00:00Z', note: 'Made from the warehouse count' },
    { name: 'POD.jpg', path: `receiving/${c.id}/p-papers-pod.jpg`, kind: 'Proof of delivery' }] });
  const l = await db.insert('plan_orders', { po: '600014', sku: 'A', product: 'Bib', cartons: 10, qty: 100, container_id: c.id });
  const rc = await db.insert('wh_receipts', { container_id: c.id, status: 'reviewed', title: 'NB0025', lines: [{ id: l.id, po: '600014', sku: 'A', name: 'Bib', expected: 10, pallets: [{ n: 1, ctns: 10 }] }],
    arrival: { container: [], papers: [], at: '2026-12-02T17:26:00Z' }, started_at: '2026-12-02T17:26:00Z', submitted_at: '2026-12-02T21:00:00Z', submitted_by: 'Chase', reviewed_at: '2026-12-02T22:00:00Z', reviewed_by: 'Marsel',
    log: [{ at: '2026-12-02T20:00:00Z', text: 'Submitted — 8 of 10' }, { at: '2026-12-02T20:30:00Z', text: 'Sent back for a recount' }, { at: '2026-12-02T21:00:00Z', text: 'Submitted — 10 of 10' }], report: { at: '2026-12-02T21:00:00Z', by: 'Chase' } });
  const pg = (await req(base, 'GET', '/admin/warehouse', { cookie })).text;
  const autos = (await db.get('plan_containers', c.id)).delivery_files.filter((f) => /receiving-report\.pdf$/.test(f.path));
  assert.equal(autos.length, 1); assert.equal(autos[0].rev, 2); assert.match(autos[0].note, /reviewed/); assert.match(autos[0].name, /rev 2/);
  assert.ok((await db.get('plan_containers', c.id)).delivery_files.some((f) => f.name === 'POD.jpg'), 'other files stay');
  const idx = (await db.get('plan_containers', c.id)).delivery_files.findIndex((f) => f.path === autos[0].path);
  assert.ok(pg.includes(`/file/${idx}?inline=1`), 'Receipt opens the new report');
  // opened again: nothing to do
  const before = autos[0].path; await req(base, 'GET', `/admin/warehouse/receipts/${rc.id}`, { cookie });
  assert.equal((await db.get('plan_containers', c.id)).delivery_files.filter((f) => /receiving-report\.pdf$/.test(f.path))[0].path, before);
});

test('warehouse receiving: Telegram + bell when unloading starts; Telegram, bell and an email to the owners and Jess when it finishes', async (t) => {
  const db = seedDb(); const RV = require('../src/receiving'); const PL = require('../src/planning'); const T = PL.today();
  const realFetch = global.fetch; const tg = []; const mails = [];
  global.fetch = async (url, opts) => { const u = String(url);
    if (u.startsWith('https://api.telegram.org')) { tg.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }); }
    if (u.startsWith('https://api.resend.com')) { mails.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'm1' }), { status: 200 }); }
    return realFetch(url, opts); };
  process.env.TELEGRAM_BOT_TOKEN = 'tg'; process.env.RESEND_API_KEY = 're';
  t.after(() => { global.fetch = realFetch; delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.RESEND_API_KEY; });
  db.tables.settings = [{ id: 1, telegram_chat_id: '42' }];
  const c = await db.insert('plan_containers', { name: 'NB0025', port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'TCLU9707538', fwd: { eta: PL.addDays(T, -3), arrived: true } });
  const l1 = await db.insert('plan_orders', { po: '600014', sku: 'GK 001', product: 'Kit', cartons: 10, qty: 100, container_id: c.id });
  const l2 = await db.insert('plan_orders', { po: '600014', sku: 'DNP 001', product: 'Pads', cartons: 5, qty: 50, container_id: c.id });
  const img = { name: 'a.jpg', type: 'image/jpeg', buffer: Buffer.from('x') };
  let rc = await RV.start(db, { r: { c, title: 'NB0025', lines: [l1, l2] }, container: [img], papers: [img], seal: 'YM1', by: 'Chase' });
  assert.equal(tg.length, 1); assert.match(tg[0].text, /🚚 <b>NB0025 · TCLU 9707538 — unloading started/); assert.match(tg[0].text, /by Chase · 15 cartons on the packing list, 2 items · seal YM1/);
  assert.equal(mails.length, 0, 'no email at the start');
  assert.ok(db.tables.notifications.some((n) => /unloading started/.test(n.title) && n.action === false));
  rc = await RV.addPallet(db, rc, l1.id, { ctns: 10 }); rc = await RV.addPallet(db, rc, l2.id, { ctns: 4 });
  const { buildConfig } = require('../src/server');
  await RV.submit(db, { rc, notes: { [l2.id]: 'one carton missing' }, by: 'Chase', config: buildConfig({ ADMIN_PASSWORD: 'x', SESSION_SECRET: 's', SUPABASE_URL: 'https://x.supabase.co' }) });
  assert.equal(tg.length, 2); assert.match(tg[1].text, /⚠️ <b>NB0025 · TCLU 9707538 — unloading finished, 1 item different/);
  assert.match(tg[1].text, /14 of 15 cartons on 2 pallets/); assert.match(tg[1].text, /DNP 001: 4 of 5 \(-1\) — one carton missing/);
  assert.equal(mails.length, 1); assert.deepEqual([...mails[0].to].sort(), ['jess@lulyboo.com', 'marsel@lulyboo.com']); assert.match(mails[0].subject, /NB0025 · TCLU 9707538 unloaded — 1 item different/);
});

test('samples ↔ development project: link / unlink from the sample, link from the project, Samples tab shows feedback and updates, evaluation lands in project notes', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const sup = await db.insert('suppliers', { name: 'Raffini', email: 'r@raffini.cn', active: true });
  const other = await db.insert('suppliers', { name: 'Other Co', email: 'o@o.cn', active: true });
  const p = await db.insert('dev_projects', { ref: 'DP-1007', name: "Kids' Meal Set", status: 'Sourcing', current_version: 1, created_at: new Date().toISOString() });
  const inv = await db.insert('dev_invitations', { project_id: p.id, supplier_id: sup.id, status: 'Invited' });
  const s1 = await db.insert('samples', { ref: 'SMP-1005', title: 'Feeding set', supplier_id: sup.id, status: 'Delivered', stage: 'Prototype', created_at: new Date().toISOString() });
  const s2 = await db.insert('samples', { ref: 'SMP-1006', title: 'Spoon', supplier_id: other.id, status: 'Requested', created_at: new Date().toISOString() });
  // sample page: not linked → offers the projects
  let sp = (await req(base, 'GET', `/admin/samples/${s1.id}`, { cookie })).text;
  assert.match(sp, /\+ Link to a development project/); assert.match(sp, /name="project_id"/);
  // project Samples tab suggests the invited supplier's sample
  let pg = (await req(base, 'GET', `/admin/projects/${p.id}?tab=samples`, { cookie })).text;
  assert.match(pg, /from Raffini isn&#39;t linked|from Raffini isn't linked/); assert.match(pg, /No samples linked yet/);
  // link from the project page
  let r = await req(base, 'POST', `/admin/samples/${s1.id}/project`, { cookie, form: { project_id: p.id, back: `/admin/projects/${p.id}?tab=samples` } });
  assert.equal(r.status, 303); assert.equal(r.location, `/admin/projects/${p.id}?tab=samples`);
  let s = await db.get('samples', s1.id); assert.equal(s.project_id, p.id); assert.equal(s.invitation_id, inv.id, 'the supplier thread follows');
  assert.ok(db.tables.sample_events.some((e) => e.sample_id === s1.id && /Linked to development project DP-1007/.test(e.description)));
  // evaluation → project note + Samples tab feedback
  await req(base, 'POST', `/admin/samples/${s1.id}/evaluate`, { cookie, form: { result: 'Approved', eval_score: '8', eval_notes: 'Colours good, lid tight', label_0: 'Colour', r_0: 'pass', label_1: 'Smell', r_1: 'fail' } });
  assert.ok(db.tables.dev_notes.some((n) => n.project_id === p.id && n.author === 'Samples' && /SMP-1005 Feeding set \(Prototype\) from Raffini: Approved · 8\/10/.test(n.body) && /Not OK: Smell/.test(n.body)));
  pg = (await req(base, 'GET', `/admin/projects/${p.id}?tab=samples`, { cookie })).text;
  assert.match(pg, /Samples <b>1<\/b>/); assert.match(pg, /8\/10/); assert.match(pg, /✕ Smell/); assert.match(pg, /Colours good, lid tight/); assert.match(pg, /Evaluation: Approved/);
  assert.match(pg, /Other samples/, 'other unlinked samples can be linked from the menu');
  // sample page shows the project chip; unlink through the form
  sp = (await req(base, 'GET', `/admin/samples/${s1.id}`, { cookie })).text; assert.match(sp, /class="smp-proj"[^>]*>.*<b>DP-1007<\/b>/);
  await req(base, 'POST', `/admin/samples/${s1.id}/update`, { cookie, form: { title: 'Feeding set', supplier_id: sup.id, project_id: '' } });
  s = await db.get('samples', s1.id); assert.equal(s.project_id, null); assert.equal(s.invitation_id, null);
  assert.ok(db.tables.sample_events.some((e) => e.sample_id === s1.id && /Unlinked from DP-1007/.test(e.description)));
  assert.equal((await req(base, 'POST', `/admin/samples/${s2.id}/project`, { cookie, form: { project_id: 'nope' } })).status, 404);
});

test('project Samples tab: no courier scans, supplier name links to the company, envelope drafts the "sample received" email', async (t) => {
  const db = seedDb(); const realFetch = global.fetch; const mails = [];
  global.fetch = async (url, opts) => { if (String(url).startsWith('https://api.resend.com')) { mails.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: 'm1' }), { status: 200 }); } return realFetch(url, opts); };
  process.env.RESEND_API_KEY = 're';
  const { server, base } = await startServer(db); t.after(() => { server.close(); global.fetch = realFetch; delete process.env.RESEND_API_KEY; });
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const sup = await db.insert('suppliers', { name: 'Raffini', email: 'r@raffini.cn', contact_name: 'Lily', active: true });
  const p = await db.insert('dev_projects', { ref: 'DP-1008', name: 'Bath Set', status: 'Sourcing', current_version: 1, created_at: new Date().toISOString() });
  const s1 = await db.insert('samples', { ref: 'SMP-1010', title: 'Bath cup', supplier_id: sup.id, project_id: p.id, status: 'Delivered', stage: 'Prototype', qty: 2, delivered_at: '2026-12-02T18:00:00Z', created_at: new Date().toISOString() });
  const s2 = await db.insert('samples', { ref: 'SMP-1011', title: 'Bath toy', supplier_id: sup.id, project_id: p.id, status: 'Requested', created_at: new Date().toISOString() });
  await db.insert('sample_events', { sample_id: s1.id, at: '2026-11-28T10:00:00Z', code: 'transit', description: 'Arrived at DHL hub Leipzig', source: 'dhl' });
  await db.insert('sample_events', { sample_id: s1.id, at: '2026-11-27T10:00:00Z', code: 'note', description: 'Tracking DHL 123 added', source: 'supplier' });
  await db.insert('sample_events', { sample_id: s1.id, at: '2026-11-26T10:00:00Z', code: 'note', description: 'Supplier confirmed · free sample', source: 'supplier' });
  let pg = (await req(base, 'GET', `/admin/projects/${p.id}?tab=samples`, { cookie })).text;
  assert.doesNotMatch(pg, /DHL hub Leipzig/); assert.doesNotMatch(pg, /Tracking DHL 123 added/); assert.match(pg, /Supplier confirmed · free sample/);
  assert.match(pg, new RegExp(`class="ps-sup" href="/admin/suppliers/${sup.id}"`));
  assert.match(pg, new RegExp(`data-open-dialog="ps-mail-${s1.id}"`)); assert.doesNotMatch(pg, new RegExp(`ps-mail-${s2.id}`), 'nothing to confirm before it ships');
  assert.match(pg, /value="r@raffini.cn"/); assert.match(pg, /value="marsel@lulyboo.com"/); assert.match(pg, /Sample received — SMP-1010 Bath cup/);
  assert.match(pg, /Hello Lily,/); assert.match(pg, /received your sample Bath cup \(Prototype, 2 pcs\) for Bath Set on December 2, 2026/);
  const back = `/admin/projects/${p.id}?tab=samples#s-${s1.id}`;
  const r = await req(base, 'POST', `/admin/samples/${s1.id}/received-email`, { cookie, form: { to: 'r@raffini.cn', cc: 'marsel@lulyboo.com', subject: 'Sample received — SMP-1010 Bath cup', body: 'Hello Lily, received.', back } });
  assert.equal(r.status, 303); assert.equal(r.location, back);
  assert.equal(mails.length, 1); assert.deepEqual(mails[0].to, ['r@raffini.cn']); assert.deepEqual(mails[0].cc, ['marsel@lulyboo.com']);
  assert.ok(db.tables.sample_events.some((e) => e.sample_id === s1.id && e.code === 'received_mail'));
  pg = (await req(base, 'GET', `/admin/projects/${p.id}?tab=samples`, { cookie })).text; assert.match(pg, /class="ps-mail sent"/);
  assert.equal((await req(base, 'POST', `/admin/samples/${s1.id}/received-email`, { cookie, form: { to: 'bad', subject: 'x', body: 'y', back } })).status, 303); assert.equal(mails.length, 1);
});

test('photo uploads: receiving forms are marked for shrinking; an upload sent by app.js gets the next page as JSON (flash kept)', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const r = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-upload': '1' }, body: 'password=pw-test', redirect: 'manual' });
  assert.equal(r.status, 200); const j = await r.json(); assert.equal(j.ok, true); assert.match(j.redirect, /^\/admin/);
  const r2 = await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }); assert.equal(r2.status, 303, 'a normal form post still redirects');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src/routes/receiving.js'), 'utf8');
  assert.equal((src.match(/enctype="multipart\/form-data"(?! data-shrink)/g) || []).length, 0, 'every receiving upload form shrinks photos');
  const js = require('fs').readFileSync(require('path').join(__dirname, '..', 'public/app.js'), 'utf8'); assert.match(js, /shrink\(it\.file, 2016,/);
});

test('pallet photo captions carry the SKU, pallet number and cartons (phone item screen too)', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src/routes/receiving.js'), 'utf8');
  assert.match(src, /data-cap-mid="\$\{l\.sku \|\| l\.name\}"/);
  assert.match(src, /photo\(rc\.id, p\.photo, 'sm', 'rc', palCap\(p, T, l\)\)/);
  assert.doesNotMatch(src, /palCap\(p\)|palCap\(x\.p\)|palCap\(p, T\)/);
});

test('outbound shipping: office adds an order, warehouse builds pallets (photo each), ticks them on the truck, BOL photo → shipped', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const flashOf = (r) => { const c = r.cookies.find((x) => x.startsWith('lb_flash=')); return c ? decodeURIComponent(c.split(';')[0].slice(9)) : ''; };
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const OB = require('../src/outbound');
  assert.deepEqual(OB.parseNote('50b, 3p, 900lbs\nDFSU7357159'), { ctns: 50, plt: 3, lb: 900, trailer: 'DFSU7357159' });
  // our PO knows the pieces per carton for the SKU
  const s = await db.insert('suppliers', { name: 'Ningbo' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600030', sku: 'GKP 001', product: 'Grooming kit', qty: 6000, cartons: 100, created_at: '2026-10-01T00:00:00Z' });
  // office: type an order
  const nw = await req(base, 'POST', '/admin/outbound/new', { cookie: owner }); const id = nw.location.split('/').pop();
  const T = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  await req(base, 'POST', `/admin/outbound/${id}`, { cookie: owner, form: { customer: 'Burlington', so_no: 'S-ORD134310', po_no: '385509302', pickup_date: T, pickup_time: '2:00pm', routing: 'RTS ID: 42640977', load_no: 'CS0001158524', notes: '50b, 3p, 900lbs DFSU7357159', l_id: '', l_sku: 'GKP 001', l_name: 'Grooming kit 14 piece set - pink', l_qty: '3000', l_upc: '' } });
  let o = db.tables.outbound_orders[0];
  assert.equal(o.plan_ctns, 50); assert.equal(o.plan_plt, 3); assert.equal(o.plan_lb, 900); assert.equal(o.trailer, 'DFSU7357159'); assert.equal(o.lines[0].upc, 60, 'pcs per carton from our PO');
  let pg = (await req(base, 'GET', '/admin/outbound', { cookie: owner })).text; assert.match(pg, /data-sh-search/);
  assert.match(pg, /Burlington/); assert.match(pg, /50 ctns · 3 plt · 900 lb/); assert.match(pg, new RegExp(`class="ob-poc"><a href="/admin/outbound/${id}"><b>PO 385509302</b></a><div class="sub">S-ORD134310</div>`)); assert.match(pg, /<b class="ob-day">Today<\/b>/);
  // warehouse login
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Jess Ruiz', username: 'jess', email: 'jess@lulyboo.com', role: 'warehouse', password: 'temp-pass-1234' } });
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'jess', password: 'temp-pass-1234' } }));
  const jess = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'jess-pass-5678', confirm: 'jess-pass-5678' } }));
  assert.equal((await req(base, 'GET', '/admin/outbound', { cookie: jess })).status, 403, 'office page is not for the warehouse');
  pg = (await req(base, 'GET', '/admin/whs', { cookie: jess })).text;
  assert.match(pg, /href="\/admin\/whs" class="on"|class="on"[^>]*href="\/admin\/whs"|>Shipping</); assert.match(pg, /PO 385509302/); assert.doesNotMatch(pg, /\$/, 'no prices');
  pg = (await req(base, 'GET', `/admin/whs/${id}`, { cookie: jess })).text;
  assert.match(pg, /of 50 cartons/); assert.match(pg, /Photo of the wrapped pallet/); assert.doesNotMatch(pg, /name="lb"|name="h"|sh-note|of 900 lb/, 'warehouse: no notes, weight or height'); assert.doesNotMatch(pg, /data-wr-set=|Carton labels on/, 'no suggestions, no carton tick'); assert.match(pg, /type="checkbox" required> <span>Pallet label on \(2 sides\)/);
  const post = async (p, fields, files = {}) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => fd.append(k, x)); for (const [k, n] of Object.entries(files)) fd.append(k, new Blob([Buffer.from('jpg')], { type: 'image/jpeg' }), n);
    const r = await fetch(base + p, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie: jess } }); return { status: r.status, location: r.headers.get('location'), cookies: r.headers.getSetCookie() }; };
  const line = o.lines[0].id;
  let r = await post(`/admin/whs/${id}/pallet`, { [`c_${line}`]: '17', lb: '305' });
  assert.match(flashOf(r), /photo of the wrapped pallet/i, 'photo required'); assert.equal(db.tables.outbound_orders[0].pallets.length, 0);
  await post(`/admin/whs/${id}/pallet`, { [`c_${line}`]: '17', lb: '305' }, { photo: 'p1.jpg' });
  await post(`/admin/whs/${id}/pallet`, { [`c_${line}`]: '17', lb: '300' }, { photo: 'p2.jpg' });
  await post(`/admin/whs/${id}/pallet`, { [`c_${line}`]: '16', lb: '300' }, { photo: 'p3.jpg' });
  // ready + spot (chips learn from use); a new pallet after ready → building again
  assert.equal(db.tables.outbound_orders[0].status, 'ready', 'all cartons on pallets → Ready by itself'); assert.ok(db.tables.outbound_orders[0].ready_at);
  pg = (await req(base, 'GET', `/admin/whs/${id}`, { cookie: jess })).text; assert.match(pg, /Add the spot/); assert.match(pg, /Labels not printed yet/);
  let rr = await req(base, 'POST', `/admin/whs/${id}/ready`, { cookie: jess, form: { spot_new: 'Dock 2' } });
  assert.equal(db.tables.outbound_orders[0].status, 'ready'); assert.equal(db.tables.outbound_orders[0].spot, 'Dock 2'); assert.ok(db.tables.notifications.some((n) => /ready/i.test(n.title)), 'the ready notice went out when it became Ready');
  pg = (await req(base, 'GET', `/admin/whs/${id}`, { cookie: jess })).text; assert.match(pg, /<h1>PO 385509302<\/h1><div class="sub">S-ORD134310 · pick-up [^<]*<\/div><div class="sub">Load CS0001158524<\/div>/);
  pg = (await req(base, 'GET', '/admin/whs', { cookie: jess })).text; assert.match(pg, /class="sh-truck/, 'a PO with its own load # is its own truck'); assert.match(pg, /✓ Ready · Dock 2/);
  pg = (await req(base, 'GET', `/admin/whs/${id}`, { cookie: jess })).text; assert.match(pg, /name="spot" value="Dock 2" checked/);
  assert.doesNotMatch(pg, /name="skip"/);
  await post(`/admin/whs/${id}/ready`, { spot: 'Dock 2' }, { staged: 'all.jpg' });
  assert.equal(db.tables.outbound_orders[0].load.staged.length, 1); assert.equal(db.tables.outbound_orders[0].spot, 'Dock 2', 'empty new spot keeps the spot');
  pg = (await req(base, 'GET', `/admin/whs/${id}/load`, { cookie: jess })).text; assert.match(pg, /Pallets are at <span>Dock 2<\/span>/); assert.match(pg, /data-gallery="staged"/);
  pg = (await req(base, 'GET', '/admin/outbound', { cookie: owner })).text; assert.match(pg, /Ready · Dock 2/);
  await req(base, 'POST', `/admin/outbound/${id}/labels`, { cookie: owner, form: { on: '1' } }); assert.ok(db.tables.outbound_orders[0].labels_at);
  pg = (await req(base, 'GET', `/admin/whs/${id}`, { cookie: jess })).text; assert.doesNotMatch(pg, /Labels not printed yet/); assert.match(pg, /✓ Labels/);
  o = db.tables.outbound_orders[0]; assert.equal(o.status, 'ready'); assert.equal(o.pallets.length, 3); assert.equal(OB.summary(o).got, 50); assert.deepEqual(OB.summary(o).diffs, []);
  assert.ok(db.tables.notifications.some((n) => /building pallets/.test(n.title)));
  // labels PDF: 3 pages
  const lab = await fetch(`${base}/admin/whs/${id}/labels.pdf`, { headers: { cookie: jess } }); const pdf = Buffer.from(await lab.arrayBuffer()).toString('latin1');
  assert.equal(lab.headers.get('content-type'), 'application/pdf'); assert.match(pdf, /\/Count 3/); assert.match(pdf, /MediaBox \[0 0 288 432\]/); assert.match(pdf, /1 OF 3/);
  // load truck: tick 2 of 3, ship refused; tick sent with the form counts
  for (const n of [1, 2]) { const x = await req(base, 'POST', `/admin/whs/${id}/pallet/${n}/tick`, { cookie: jess, form: { on: '1' } }); assert.equal(JSON.parse(x.text).loaded, n); }
  assert.equal(db.tables.outbound_orders[0].status, 'loading');
  pg = (await req(base, 'GET', `/admin/whs/${id}/load`, { cookie: jess })).text; assert.match(pg, /data-sh-tick="3"/); assert.match(pg, /value="DFSU7357159"/);
  r = await post(`/admin/whs/${id}/ship`, { trailer: 'DFSU7357159' }, { truck: 't.jpg', papers: 'bol.jpg' });
  assert.match(flashOf(r), /Tick pallet #3/); assert.equal(db.tables.outbound_orders[0].status, 'loading');
  assert.equal(db.tables.outbound_orders[0].load.papers.length, 1, 'photos sent are kept — nothing to retake');
  r = await post(`/admin/whs/${id}/ship`, { trailer: 'DFSU7357159', seal: '0451123', loaded: '3' }, {});
  o = db.tables.outbound_orders[0]; assert.equal(o.status, 'shipped'); assert.equal(o.load.papers.length, 1); assert.equal(o.load.truck.length, 1); assert.equal(o.load.seal, '0451123'); assert.ok(o.pallets.every((p) => p.loaded));
  assert.ok(db.tables.notifications.some((n) => /shipped/.test(n.title) && /Routing plan: 50 ctns · 3 plt · 900 lb ✓/.test(n.body)));
  pg = (await req(base, 'GET', `/admin/whs/${id}`, { cookie: jess })).text; assert.match(pg, /Shipped ·/); assert.match(pg, /class="sh-pl"[^>]*data-gallery="pals"/); assert.match(pg, /<b>Pallet 1<\/b>/); assert.match(pg, /✓ Loaded /); assert.match(pg, /class="sh-pl-sum"/); assert.match(pg, /<b>Signed BOL<\/b>/); assert.doesNotMatch(pg, /\d lb<\/span><span class="sh-pl-i"/);
  pg = (await req(base, 'GET', '/admin/whs', { cookie: jess })).text; assert.match(pg, /class="sh-cl" href=/); assert.match(pg, /data-sh-search[^>]*><span[^>]*>🔍<\/span><input type="search" inputmode="numeric"/); assert.match(pg, /data-sh-q="385509302 s-ord134310 134310 burlington/); assert.match(pg, /data-gallery="bol-[^"]+"[^>]*data-cap="BOL · PO 385509302"[^>]*>✓ BOL<\/a>/); assert.match(pg, /data-gallery="pals-[^"]+"[^>]*>✓ Photos<\/a>/); assert.match(pg, /data-cap-mid="GKP 001"/);
  // photos only for this order
  const ph = o.pallets[0].photo.path; assert.equal((await fetch(`${base}/admin/whs/photo/${id}?path=${encodeURIComponent(ph)}`, { headers: { cookie: jess } })).status, 200);
  assert.equal((await fetch(`${base}/admin/whs/photo/${id}?path=${encodeURIComponent('receiving/x/y.jpg')}`, { headers: { cookie: jess } })).status, 404);
  // Spanish for the warehouse
  pg = (await req(base, 'GET', '/admin/whs', { cookie: `${jess}; wh_lang=es` })).text; assert.match(pg, /Envíos/);
  // routing differences are flagged
  const o2 = { ...o, pallets: [...o.pallets, { n: 4, items: [{ line, ctns: 1 }], ctns: 1, lb: 10 }] }; assert.deepEqual(OB.summary(o2).diffs, ['51 cartons, routed 50', '4 pallets, routed 3']);
  // pallet labels: one pallet (?n=), or the pallet being built with the typed cartons (?c_<line>=)
  { const oo = db.tables.outbound_orders[0]; const get = async (q) => Buffer.from(await (await fetch(`${base}/admin/whs/${id}/labels.pdf${q}`, { headers: { cookie: jess } })).arrayBuffer()).toString('latin1');
    const one = await get('?n=1'); assert.equal((one.match(/\/Type \/Page\b/g) || []).length, 1); assert.match(one, /CARTONS ON THIS PALLET/);
    const nx = await get(`?c_${oo.lines[0].id}=16`); assert.equal((nx.match(/\/Type \/Page\b/g) || []).length, 1); assert.match(nx, /CARTONS ON THIS PALLET: 16/); assert.match(nx, new RegExp(`${oo.pallets.length + 1} OF`)); }
  // shipment report: button on both screens, PDF with the photos in it
  assert.match((await req(base, 'GET', `/admin/outbound/${id}`, { cookie: owner })).text, /data-preview="[^"]*\/report\.pdf" data-type="pdf"[^>]*>Review shipment/);
  assert.match((await req(base, 'GET', `/admin/whs/${id}`, { cookie: jess })).text, /class="sh-rep"[^>]*report\.pdf/);
  const rp = await fetch(`${base}/admin/whs/${id}/report.pdf`, { headers: { cookie: jess } }); assert.equal(rp.status, 200); assert.equal(rp.headers.get('content-type'), 'application/pdf'); assert.equal(rp.headers.get('x-frame-options'), 'SAMEORIGIN'); assert.equal(rp.headers.get('content-security-policy'), "frame-ancestors 'self'");
  const rpt = Buffer.from(await rp.arrayBuffer()).toString('latin1'); assert.match(rpt, /^%PDF/); assert.match(rpt, /SHIPMENT REPORT/); assert.match(rpt, /S-ORD134310/); assert.doesNotMatch(rpt, /PALLET PHOTOS/); assert.equal((rpt.match(/\/Type \/Page\b/g) || []).length, 1);
  // office: admin can undo shipped, then delete
  assert.equal((await req(base, 'POST', `/admin/outbound/${id}/reopen`, { cookie: owner })).status, 303); assert.equal(db.tables.outbound_orders[0].status, 'loading');
  // admin can reset the shipment: pallets, photos, BOL and loading gone; lines stay
  assert.match((await req(base, 'GET', `/admin/outbound/${id}`, { cookie: owner })).text, /Reset shipment/);
  assert.equal((await req(base, 'POST', `/admin/outbound/${id}/reset`, { cookie: jess })).status, 403);
  const before = db.tables.outbound_orders[0]; const paths = OB.photoPaths(before); assert.ok(paths.length >= 5);
  assert.equal((await db.docs.download(paths[0])) != null, true);
  assert.equal((await req(base, 'POST', `/admin/outbound/${id}/reset`, { cookie: owner })).status, 303);
  o = db.tables.outbound_orders[0]; assert.equal(o.status, 'planned'); assert.deepEqual(o.pallets, []); assert.deepEqual(o.load, {}); assert.equal(o.shipped_at, null); assert.equal(o.started_at, null); assert.ok(o.lines.length > 0);
  assert.equal(await db.docs.download(paths[0]), undefined); assert.match(o.log.at(-1).text, /Reset/);
  assert.doesNotMatch((await req(base, 'GET', `/admin/outbound/${id}`, { cookie: owner })).text, /Reset shipment/);
  assert.equal((await req(base, 'POST', `/admin/outbound/${id}/delete`, { cookie: jess })).status, 403);
  await req(base, 'POST', `/admin/outbound/${id}/delete`, { cookie: owner }); assert.equal(db.tables.outbound_orders.length, 0);
});

test('outbound: pasted rows from the order system → AI reads them → orders (same SO again updates, no duplicate)', async (t) => {
  const db = seedDb(); const realFetch = global.fetch; process.env.ANTHROPIC_API_KEY = 'k';
  const ai = { orders: [{ customer: 'Burlington', so_no: 'S-ORD134310', po_no: '385509302', pickup_date: '2026-12-07', routing: 'RTS ID: 42640977', load_no: 'CS0001158524', notes: '50b, 3p, 900lbs', lines: [{ sku: 'GKP 001', name: 'Grooming kit 14 piece set - pink', qty: 3000 }] }] };
  global.fetch = async (url, o) => (String(url).startsWith('https://api.anthropic.com') ? new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_orders', input: ai }] }), { status: 200 }) : realFetch(url, o));
  const { server, base } = await startServer(db); t.after(() => { server.close(); global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
  const owner = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const fd = new FormData(); fd.set('text', 'S-ORD134310 385509302 Burlington …');
  let r = await fetch(`${base}/admin/outbound/import`, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie: owner } });
  assert.equal(r.status, 303); assert.equal(db.tables.outbound_orders.length, 1); const o = db.tables.outbound_orders[0];
  assert.equal(r.headers.get('location'), `/admin/outbound/${o.id}`); assert.equal(o.plan_plt, 3); assert.equal(o.lines[0].qty, 3000);
  ai.orders[0].pickup_date = '2026-12-08';
  r = await fetch(`${base}/admin/outbound/import`, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie: owner } });
  assert.equal(db.tables.outbound_orders.length, 1); assert.equal(db.tables.outbound_orders[0].pickup_date, '2026-12-08');
});

test('outbound: SKUs match catalog products (or a product picked once) → cartons, m³, lb, pallets vs the routing plan', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const owner = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const OB = require('../src/outbound');
  const s = await db.insert('suppliers', { name: 'N' });
  const g = await db.insert('products', { supplier_id: s.id, product_name: 'Grooming kit pink', supplier_sku: 'GKP-001', units_per_carton: 60, carton_l_cm: 52, carton_w_cm: 38, carton_h_cm: 36, carton_gw_kg: 7.4 });
  const n = await db.insert('products', { supplier_id: s.id, product_name: 'Nasal aspirator', supplier_sku: 'NA-B60', units_per_carton: 60, carton_l_cm: 48, carton_w_cm: 40, carton_h_cm: 42, carton_gw_kg: 8 });
  const a = (await OB.create(db, { customer: 'Burlington', so_no: 'S1', po_no: 'P1', notes: '50b, 3p, 900lbs' }, [{ sku: 'GKP 001', qty: 3000 }])).order;
  assert.equal(a.lines[0].product_id, g.id, 'GKP 001 = GKP-001'); assert.equal(a.lines[0].pack_from, 'catalog');
  const c = OB.calc(a); assert.equal(c.ctns, 50); assert.equal(c.cbm, 3.56); assert.equal(c.pallets, 3); assert.equal(c.lb, Math.round(50 * 7.4 * 2.20462 + 3 * 45)); assert.deepEqual(OB.planCheck(a), []);
  const b = (await OB.create(db, { customer: 'Burlington', so_no: 'S2', po_no: 'P2', notes: '38b, 2p, 500lbs' }, [{ sku: 'NAKB 001', qty: 2280 }])).order;
  assert.equal(b.lines[0].product_id, null); assert.equal(OB.calc(b).complete, false);
  let pg = (await req(base, 'GET', `/admin/outbound/${b.id}`, { cookie: owner })).text; assert.match(pg, /⚠ Link product…/); assert.match(pg, /No carton size \/ weight for NAKB 001/);
  // pick the product → linked, packing copied, routing weight flagged
  await req(base, 'POST', `/admin/outbound/${b.id}`, { cookie: owner, form: { customer: 'Burlington', so_no: 'S2', po_no: 'P2', notes: '38b, 2p, 500lbs', plan_ctns: '38', plan_plt: '2', plan_lb: '500', l_id: b.lines[0].id, l_sku: 'NAKB 001', l_name: '', l_qty: '2280', l_upc: '', l_pid: n.id } });
  const b2 = db.tables.outbound_orders.find((x) => x.id === b.id);
  assert.equal(b2.lines[0].product_id, n.id); assert.equal(b2.lines[0].pack_from, 'link'); assert.equal(b2.lines[0].kg, 8); assert.equal(OB.ctnsOf(b2.lines[0]), 38);
  assert.match(OB.planCheck(b2).join(), /Routing says 500 lb, calculated ~760 lb/);
  pg = (await req(base, 'GET', '/admin/outbound', { cookie: owner })).text; assert.match(pg, /calc 3\.06 m³ · ~760 lb · 2 plt ⚠/);
  // the next order with that SKU links by itself; saving again keeps the link
  const c3 = (await OB.create(db, { customer: 'Burlington', so_no: 'S3', po_no: 'P3' }, [{ sku: 'nakb-001', qty: 600 }])).order;
  assert.equal(c3.lines[0].product_id, n.id); assert.equal(c3.lines[0].upc, 60);
  await req(base, 'POST', `/admin/outbound/${b.id}`, { cookie: owner, form: { customer: 'Burlington', so_no: 'S2', po_no: 'P2', l_id: b.lines[0].id, l_sku: 'NAKB 001', l_name: '', l_qty: '2280', l_upc: '60', l_pid: n.id } });
  assert.equal(db.tables.outbound_orders.find((x) => x.id === b.id).lines[0].pack_from, 'link');
  // items: locked table; "Edit items" unlocks the inputs; saving the order from the locked view keeps the lines
  pg = (await req(base, 'GET', `/admin/outbound/${b.id}`, { cookie: owner })).text;
  assert.match(pg, /✎ Edit items/); assert.match(pg, /class="ob-view"/); assert.doesNotMatch(pg, /<input name="l_sku"/); assert.match(pg, /type="hidden" name="l_sku" value="NAKB 001"/);
  pg = (await req(base, 'GET', `/admin/outbound/${b.id}?edit=items`, { cookie: owner })).text; assert.match(pg, /<input name="l_sku" value="NAKB 001"/); assert.match(pg, />Cancel</);
  // × deletes one line (the others stay), then back to editing
  assert.match(pg, new RegExp(`class="ob-x" name="del_line" value="${b.lines[0].id}" data-confirm="Delete the line NAKB 001\\?"`));
  await req(base, 'POST', `/admin/outbound/${b.id}`, { cookie: owner, form: [['customer', 'Burlington'], ['so_no', 'S2'], ['po_no', 'P2'], ...Object.entries({ l_id: [b.lines[0].id, ''], l_sku: ['NAKB 001', 'X 9'], l_name: ['', 'Extra'], l_qty: ['2280', '10'], l_upc: ['60', ''], l_pid: [n.id, ''] }).flatMap(([k, v]) => v.map((x) => [k, x]))] });
  const bx = db.tables.outbound_orders.find((x) => x.id === b.id); assert.equal(bx.lines.length, 2); const extra = bx.lines.find((l) => l.sku === 'X 9');
  const rd = await req(base, 'POST', `/admin/outbound/${b.id}`, { cookie: owner, form: [['customer', 'Burlington'], ['so_no', 'S2'], ['po_no', 'P2'], ['del_line', extra.id], ...Object.entries({ l_id: bx.lines.map((l) => l.id), l_sku: bx.lines.map((l) => l.sku), l_name: bx.lines.map((l) => l.name), l_qty: bx.lines.map((l) => String(l.qty)), l_upc: bx.lines.map((l) => String(l.upc || '')), l_pid: bx.lines.map((l) => l.product_id || '') }).flatMap(([k, v]) => v.map((x) => [k, x]))] });
  assert.match(rd.location, /\?edit=items#items$/);
  const by = db.tables.outbound_orders.find((x) => x.id === b.id); assert.deepEqual(by.lines.map((l) => l.sku), ['NAKB 001']); assert.equal(by.lines[0].product_id, n.id);
});

test('outbound: a SKU with no catalog match gets suggested products (SKU alike / name, right colour) — one click links it', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const owner = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((c) => c.split(';')[0]).join('; ');
  const OB = require('../src/outbound'); const s = await db.insert('suppliers', { name: 'N' });
  const pink = await db.insert('products', { supplier_id: s.id, product_name: 'Baby Health & Grooming Kit 14pc — pink', supplier_sku: 'GK-14P', units_per_carton: 60, carton_l_cm: 52, carton_w_cm: 38, carton_h_cm: 36, carton_gw_kg: 7.4 });
  const blue = await db.insert('products', { supplier_id: s.id, product_name: 'Grooming kit 14 piece - blue', supplier_sku: 'GKB 001' });
  await db.insert('products', { supplier_id: s.id, product_name: '3 Stage infant Self-Feeder', supplier_sku: 'STSF 001' });
  const sg = OB.suggest(db.tables.products, { sku: 'GKP 001', name: 'Grooming kit 14 piece set - pink' });
  assert.equal(sg[0].product.id, pink.id, 'pink first'); assert.ok(!sg[1] || sg[1].product.id === blue.id);
  assert.deepEqual(OB.suggest(db.tables.products, { sku: 'NAKB 001', name: 'Nasal Aspirator B' }), [], 'nothing alike — no guess');
  const o = (await OB.create(db, { customer: 'Burlington', so_no: 'S1', po_no: 'P1' }, [{ sku: 'GKP 001', name: 'Grooming kit 14 piece set - pink', qty: 3000 }])).order;
  assert.equal(o.lines[0].product_id, null, 'not linked without a yes');
  const pg = (await req(base, 'GET', `/admin/outbound/${o.id}`, { cookie: owner })).text;
  assert.match(pg, /Is this the product for <b>GKP 001<\/b>\?/); assert.match(pg, new RegExp(`name="confirm_link" value="${o.lines[0].id}:${pink.id}">Yes, link it`)); assert.match(pg, /★ GK-14P · Baby Health/);
  const r = await req(base, 'POST', `/admin/outbound/${o.id}`, { cookie: owner, form: { customer: 'Burlington', so_no: 'S1', po_no: 'P1', l_id: o.lines[0].id, l_sku: 'GKP 001', l_name: 'Grooming kit 14 piece set - pink', l_qty: '3000', l_upc: '', l_pid: '', confirm_link: `${o.lines[0].id}:${pink.id}` } });
  assert.equal(r.status, 303); const l = db.tables.outbound_orders[0].lines[0];
  assert.equal(l.product_id, pink.id); assert.equal(l.pack_from, 'link'); assert.equal(l.upc, 60); assert.equal(l.kg, 7.4);
  assert.equal((await OB.create(db, { customer: 'Burlington', so_no: 'S2', po_no: 'P2' }, [{ sku: 'GKP 001', qty: 600 }])).order.lines[0].product_id, pink.id, 'remembered');
  // several items: tap an item → its pallet; other items only via "+ Add another item" (rows hidden + disabled until added)
  const m = (await OB.create(db, { customer: 'Ross', so_no: 'S9', po_no: 'P9' }, [{ sku: 'GKP 001', qty: 600, upc: 60 }, { sku: 'CUP', qty: 72, upc: 36 }])).order;
  const wp = (await req(base, 'GET', `/admin/whs/${m.id}`, { cookie: owner })).text;
  assert.match(wp, new RegExp(`data-open-dialog="sh-pal" data-sh-line="${m.lines[0].id}"`)); assert.match(wp, /Tap an item to build its pallet/);
  assert.match(wp, new RegExp(`data-sh-row="${m.lines[1].id}" hidden>.*name="c_${m.lines[1].id}"[^>]*required disabled`)); assert.match(wp, /\+ Add another item \(mixed pallet\)/);
});

test('accountant: Duties (7501 PDF, items, pay with proof) and Freight (shipping orders, POs, invoices, pay with proof)', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Anna', username: 'anna', email: 'anna@books.com', role: 'accountant', password: 'temp-pass-1234' } });
  const anna = ck(await req(base, 'POST', '/admin/profile/password', { cookie: ck(await req(base, 'POST', '/admin/login', { form: { username: 'anna', password: 'temp-pass-1234' } })), form: { password: 'anna-pass-5678', confirm: 'anna-pass-5678' } }));
  const s = await db.insert('suppliers', { name: 'Coooko' });
  const c = await db.insert('plan_containers', { port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: 'MSKU7730012', fwd: { booking_no: 'NB0028', atd: '2026-11-12' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600020', sku: 'GSPP 001', product: 'Silicone plate', cartons: 120, qty: 3000, container_id: c.id });
  await db.docs.upload('customs/a.pdf', Buffer.from('%PDF-1.4'), 'application/pdf');
  const e = await db.insert('customs_entries', { status: 'saved', entry_no: '9T2-0091044-2', entry_date: '2026-11-27', duty_due: require('../src/planning').addDays(require('../src/planning').today(), 10), /* due later: "Part paid", not overdue */ container_id: c.id, duty: 760.1, fees: 83.5, total: 843.6,
    files: [{ name: 'notice.xlsx', path: 'x', type: 'application/vnd.ms-excel' }, { name: '7501.pdf', path: 'customs/a.pdf', type: 'application/pdf' }], lines: [{ hts: '3924.10.4000', products: [{ po: '600020', code: 'GSPP 001', name: 'Silicone plate', qty: 3000, duty: 760.1, fees: 83.5 }] }] });
  await db.insert('customs_entries', { status: 'pending', entry_no: 'DRAFT', total: 5 });
  let pg = (await req(base, 'GET', '/admin/finance/duties', { cookie: anna })).text;
  assert.match(pg, /9T2-0091044-2/); assert.doesNotMatch(pg, /DRAFT/); assert.match(pg, /PDF 7501/); assert.match(pg, /NB0028/); assert.match(pg, /GSPP 001/); assert.match(pg, /3,000/); assert.match(pg, /\$843\.60/);
  assert.doesNotMatch(pg, /notice\.xlsx/, 'only the PDF');
  assert.equal((await req(base, 'GET', `/admin/finance/duties/${e.id}/pdf/1`, { cookie: anna })).status, 200);
  assert.equal((await req(base, 'GET', `/admin/finance/duties/${e.id}/pdf/0`, { cookie: anna })).status, 404);
  const pay = async (url, cookie, amount, withProof = true) => { const fd = new FormData(); fd.append('amount', String(amount)); fd.append('date', '2026-12-01'); fd.append('ref', 'ACH 1'); fd.append('back', url.split('/').slice(0, 4).join('/'));
    if (withProof) fd.append('proof', new Blob(['%PDF'], { type: 'application/pdf' }), 'slip.pdf'); return fetch(base + url, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' }); };
  await pay(`/admin/finance/duties/${e.id}/pay`, anna, 843.6, false);
  assert.equal((await db.get('customs_entries', e.id)).duty_payments, undefined, 'the accountant must attach proof');
  assert.equal((await pay(`/admin/finance/duties/${e.id}/pay`, anna, 500)).status, 303);
  let x = await db.get('customs_entries', e.id); assert.equal(x.duty_payments.length, 1); assert.equal(x.duty_payments[0].files[0].name, 'slip.pdf'); assert.equal(x.duty_payments[0].by, 'Anna');
  pg = (await req(base, 'GET', '/admin/finance/duties', { cookie: anna })).text; assert.match(pg, /Part paid/); assert.match(pg, /\$343\.60 open/);
  assert.equal((await req(base, 'GET', `/admin/finance/duties/${e.id}/proof/0/0`, { cookie: anna })).status, 200);
  await pay(`/admin/finance/duties/${e.id}/pay`, anna, 343.6);
  assert.match((await req(base, 'GET', '/admin/finance/duties?show=paid', { cookie: anna })).text, /✓ Paid/);
  // freight
  const a = await db.insert('freight_actuals', { container_id: c.id, invoice_no: 'OI-268003', invoice_date: '2026-11-14', due_date: '2026-12-14', amount: 3980, company: 'Affinity', files: [{ name: 'OI-268003.pdf', path: 'customs/a.pdf', type: 'application/pdf' }] });
  await db.insert('plan_containers', { port: 'CNNGB', box: '20GP', status: 'shipped', fwd: { booking_no: 'NB0031', atd: '2026-12-02' } });
  pg = (await req(base, 'GET', '/admin/finance/freight', { cookie: anna })).text;
  assert.match(pg, /NB0028/); assert.match(pg, /OI-268003/); assert.match(pg, /\$3,980\.00/); assert.match(pg, /Silicone plate/); assert.match(pg, /Awaiting invoice <b>1<\/b>/);
  await pay(`/admin/finance/freight/${a.id}/pay`, anna, 3980);
  const y = await db.get('freight_actuals', a.id); assert.equal(y.paid, 3980); assert.equal(y.balance, 0); assert.equal(y.payments[0].files.length, 1);
  assert.equal((await req(base, 'GET', `/admin/finance/freight/inv/${a.id}/0`, { cookie: anna })).status, 200);
  assert.match((await req(base, 'GET', '/admin/finance/freight?show=paid', { cookie: anna })).text, /✓ Paid/);
});

test('warehouse screens in Spanish: EN | ES switch (cookie), default language in My profile, English otherwise', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Chase', username: 'chase', role: 'warehouse', password: 'temp-pass-1234' } });
  const wh = ck(await req(base, 'POST', '/admin/profile/password', { cookie: ck(await req(base, 'POST', '/admin/login', { form: { username: 'chase', password: 'temp-pass-1234' } })), form: { password: 'chase-pass-5678', confirm: 'chase-pass-5678' } }));
  let pg = (await req(base, 'GET', '/admin/wh', { cookie: wh })).text;
  assert.match(pg, /<h1>Receiving<\/h1>/); assert.match(pg, /href="\/admin\/wh\/lang\?l=es&amp;back=%2Fadmin%2Fwh"|href="\/admin\/wh\/lang\?l=es&back=%2Fadmin%2Fwh"/);
  // switch
  const sw = await req(base, 'GET', '/admin/wh/lang?l=es&back=%2Fadmin%2Fwh', { cookie: wh });
  assert.equal(sw.status, 303); assert.equal(sw.location, '/admin/wh'); assert.ok(sw.cookies.some((c) => /^wh_lang=es/.test(c)));
  assert.equal((await req(base, 'GET', '/admin/wh/lang?l=es&back=https%3A%2F%2Fevil.example', { cookie: wh })).location, '/admin/wh', 'safe back');
  pg = (await req(base, 'GET', '/admin/wh', { cookie: `${wh}; wh_lang=es` })).text;
  assert.match(pg, /<h1>Recepción<\/h1>/); assert.match(pg, /<html lang="es"/); assert.match(pg, /Próximos 7 días/); assert.match(pg, /Cerrar sesión/); assert.match(pg, /Mi perfil/);
  // default language from the profile
  assert.match((await req(base, 'GET', '/admin/profile', { cookie: wh })).text, /Default language for the warehouse screens/);
  const sv = await req(base, 'POST', '/admin/profile', { cookie: wh, form: { name: 'Chase', email: '', lang: 'es' } });
  assert.equal(db.tables.staff_users.find((u) => u.username === 'chase').lang, 'es'); assert.ok(sv.cookies.some((c) => /^wh_lang=es/.test(c)));
  pg = (await req(base, 'GET', '/admin/wh', { cookie: wh })).text; assert.match(pg, /<h1>Recepción<\/h1>/, 'the default applies without the switch cookie');
  assert.match((await req(base, 'GET', '/admin/profile', { cookie: wh })).text, /Idioma predeterminado/);
  assert.match((await req(base, 'GET', '/admin/wh', { cookie: `${wh}; wh_lang=en` })).text, /<h1>Receiving<\/h1>/, 'the switch wins');
  // the office pages stay English
  assert.match((await req(base, 'GET', '/admin/profile', { cookie: `${owner}; wh_lang=es` })).text, /My profile/);
  const L = require('../src/whlang'); const T = L.tr('es');
  assert.equal(T.n(1, 'pallet'), '1 tarima'); assert.equal(T.n(3, 'item'), '3 artículos'); assert.equal(T('Unknown words'), 'Unknown words');
  assert.equal(T.err('Add a note for LB-1 — counted 4, packing list 5'), 'Agregue una nota para LB-1 — contadas 4, lista de empaque 5');
});

test('Spanish is only for the Warehouse role for now', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Mia', username: 'mia', email: 'mia@lulyboo.com', role: 'whmanager', password: 'temp-pass-1234' } });
  const mia = ck(await req(base, 'POST', '/admin/profile/password', { cookie: ck(await req(base, 'POST', '/admin/login', { form: { username: 'mia', password: 'temp-pass-1234' } })), form: { password: 'mia-pass-5678', confirm: 'mia-pass-5678' } }));
  const pg = (await req(base, 'GET', '/admin/wh', { cookie: `${mia}; wh_lang=es` })).text;
  assert.match(pg, /<h1>Receiving<\/h1>/); assert.doesNotMatch(pg, /wr-lang/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/profile', { cookie: mia })).text, /Default language/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/wh', { cookie: `${owner}; wh_lang=es` })).text, /Recepción/);
});

test('warehouse receiving list: a container marked delivered leaves the list; submitted ones wait under Sent for review', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const RV = require('../src/receiving'); const PL = require('../src/planning'); const T = PL.today();
  const img = { name: 'a.jpg', type: 'image/jpeg', buffer: Buffer.from('x') };
  const mk = async (no) => { const c = await db.insert('plan_containers', { name: no, port: 'CNNGB', box: '40HQ', status: 'shipped', container_no: no, fwd: { eta: PL.addDays(T, -3), ata: PL.addDays(T, -3), arrived: true }, delivery: { date: PL.addDays(T, -1), time: '8:30am', status: 'confirmed' } });
    const l = await db.insert('plan_orders', { po: '6', sku: 'A', product: 'Bib', cartons: 2, qty: 10, container_id: c.id });
    let rc = await RV.start(db, { r: { c, title: no, lines: [l] }, container: [img], papers: [img], by: 'W' }); rc = await RV.addPallet(db, rc, l.id, { ctns: 2 }); await RV.submit(db, { rc, by: 'W' }); return { c, rc: await RV.forContainer(db, c.id) }; };
  const a = await mk('TCLU9707538'); await mk('MSKU7730012');
  let pg = (await req(base, 'GET', '/admin/wh', { cookie })).text;
  assert.match(pg, /Sent for review/); assert.match(pg, /TCLU9707538/); assert.match(pg, /MSKU7730012/);
  assert.equal((await req(base, 'POST', `/admin/warehouse/receipts/${a.rc.id}/delivered`, { cookie })).status, 303);
  pg = (await req(base, 'GET', '/admin/wh', { cookie })).text;
  assert.doesNotMatch(pg, /TCLU9707538/, 'delivered → gone from the warehouse list'); assert.match(pg, /MSKU7730012/);
});

test('split: a line with pieces only but pcs/carton known splits by whole cartons', () => {
  const S = require('../src/split');
  const d = S.divide({ qty: 8808, cartons: null, units_per_carton: 24, cbm: 20.47, gross_kg: 3163.5 }, 200);
  assert.equal(d.byCtn, true); assert.deepEqual(d.a, { cartons: 200, qty: 4800, cbm: 11.16, gross_kg: 1724 }); assert.equal(d.b.cartons, 167); assert.equal(d.b.qty, 4008); assert.equal(d.estimated, false);
  assert.equal(S.divide({ qty: 1000, cartons: null, cbm: 2 }, 400).byCtn, false, 'no packing info → by pieces');
  assert.throws(() => S.divide({ qty: 8808, units_per_carton: 24 }, 367), /Keep between 1 and 366 cartons/);
});

test('load plan: a line without gross kg gets it from cartons × carton gross weight (as on the PO page)', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Ningbo Benno Childcare' });
  const c = await db.insert('plan_containers', { box: '40HQ', port: 'CNNGB', status: 'planned', created_at: '2026-11-01' });
  await db.insert('plan_orders', { supplier_id: s.id, po: '200014', product: 'Basic Baby Car Mirror', qty: 4296, units_per_carton: 24, carton_gw_kg: 8.62, cbm: 9.98, ready_date: '2026-12-07', port: 'CNNGB', container_id: c.id });
  await db.insert('plan_orders', { supplier_id: s.id, po: '200016', product: 'Mirror 2', qty: 100, cartons: 10, carton_gw_kg: 5, gross_kg: 61, cbm: 1, ready_date: '2026-12-07', port: 'CNNGB', container_id: c.id });
  const pg = (await req(base, 'GET', '/admin/logistics/planning/load?port=CNNGB', { cookie })).text;
  assert.match(pg, /&quot;po&quot;:&quot;200014&quot;[^}]*&quot;kg&quot;:1543\.0?[,}]|&quot;kg&quot;:1543[,.]/);   // 179 ctns × 8.62
  assert.match(pg, /&quot;kg&quot;:61[,}]/, 'entered weight wins');
});

test('pdf: a JPEG photo is embedded (size read from the file), anything else is skipped', async () => {
  const PDF = require('../src/pdf'); const sharp = require('sharp');
  const jpg = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#c56b3c' } }).jpeg().toBuffer();
  assert.deepEqual(PDF.jpegInfo(jpg), { w: 40, h: 20, comps: 3 }); assert.equal(PDF.jpegInfo(Buffer.from('x')), null);
  const d = PDF.doc(); const box = d.image(40, 40, 200, 200, jpg); assert.deepEqual([box.w, box.h], [200, 100]); assert.equal(d.image(0, 0, 10, 10, Buffer.from('png')), null);
  const out = d.end().toString('latin1'); assert.match(out, /\/Subtype \/Image \/Width 40 \/Height 20 \/ColorSpace \/DeviceRGB/); assert.match(out, /\/XObject << \/Im1 \d+ 0 R >>/);
});

test('shipping: several POs on one truck (same carrier load #) — office groups them, warehouse loads and ships them as one', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const flashOf = (r) => { const c = r.cookies.find((x) => x.startsWith('lb_flash=')); return c ? decodeURIComponent(c.split(';')[0].slice(9)) : ''; };
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const OB = require('../src/outbound'); const T = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const mk = async (po, sku, qty, upc, extra = {}) => { const nw = await req(base, 'POST', '/admin/outbound/new', { cookie: owner }); const id = nw.location.split('/').pop();
    await req(base, 'POST', `/admin/outbound/${id}`, { cookie: owner, form: { customer: 'Ross', so_no: `S-${po}`, po_no: po, pickup_date: T, l_id: '', l_sku: sku, l_name: sku, l_qty: String(qty), l_upc: String(upc), ...extra } }); return id; };
  const A = await mk('111', 'GKP 001', 600, 60); const Bq = await mk('222', 'STSF', 400, 80); const C = await mk('333', 'NAKB', 120, 60);
  const send = async (p, fields, files = {}, cookie = owner) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => fd.append(k, x)); for (const [k, n] of Object.entries(files)) fd.append(k, new Blob([Buffer.from('jpg')], { type: /pdf$/.test(n) ? 'application/pdf' : 'image/jpeg' }), n);
    const r = await fetch(base + p, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie } }); return { status: r.status, location: r.headers.get('location'), cookies: r.headers.getSetCookie() }; };
  const get = (id) => db.tables.outbound_orders.find((o) => o.id === id);
  // office: tick A and B → one truck
  let pg = (await req(base, 'GET', '/admin/outbound', { cookie: owner })).text;
  assert.match(pg, new RegExp(`<input type="checkbox" form="ob-truck" name="ids" value="${A}"`)); assert.match(pg, /id="ob-truck" method="post" action="\/admin\/outbound\/truck"/);
  assert.match(flashOf(await send('/admin/outbound/truck', { ids: [A, Bq], load_no: '' })), /carrier load #/);
  let r = await send('/admin/outbound/truck', { ids: [A, Bq], load_no: ' CS9 ', bol_no: 'B77', pickup_time: '10:00am' }, { bol: 'office-bol.pdf' });
  assert.match(flashOf(r), /On one truck: PO 111, 222 — Load CS9/);
  assert.equal(get(A).load_no, 'CS9'); assert.equal(get(Bq).load_no, 'CS9'); assert.equal(get(A).bol_no, 'B77'); assert.equal(get(A).bol_file.path, get(Bq).bol_file.path); assert.equal(get(Bq).pickup_time, '10:00am'); assert.equal(get(C).load_no || '', '');
  pg = (await req(base, 'GET', '/admin/outbound', { cookie: owner })).text; assert.match(pg, /class="ob-trh"[\s\S]*?Truck · Load CS9<\/b><\/a> · Ross[\s\S]*?2 POs · 15 ctns/);
  pg = (await req(base, 'GET', `/admin/outbound/${A}`, { cookie: owner })).text; assert.match(pg, /One truck · 2 POs · Load CS9/); assert.match(pg, /Take off this truck/); assert.match(pg, /📄 Office BOL/);
  // warehouse
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Jess Ruiz', username: 'jess', email: 'jess@lulyboo.com', role: 'warehouse', password: 'temp-pass-1234' } });
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'jess', password: 'temp-pass-1234' } }));
  const jess = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'jess-pass-5678', confirm: 'jess-pass-5678' } }));
  pg = (await req(base, 'GET', '/admin/whs', { cookie: jess })).text;
  assert.match(pg, /class="sh-truck[^"]*" data-sh-q="[^"]*111[^"]*222/); assert.match(pg, /0 of 2 ready/); assert.match(pg, /sh-off">🚚 Load truck — when all POs are ready/); assert.match(pg, /BOL from the office/);
  assert.equal((pg.match(/class="wr-card sh-card/g) || []).length, 1, 'only PO 333 on its own');
  pg = (await req(base, 'GET', `/admin/whs/${A}`, { cookie: jess })).text; assert.match(pg, /One truck with PO 222/);
  for (const [id, n] of [[A, '10'], [Bq, '5']]) { await send(`/admin/whs/${id}/pallet`, { [`c_${get(id).lines[0].id}`]: n }, { photo: 'p.jpg' }, jess); await send(`/admin/whs/${id}/ready`, { spot_new: 'Dock 1' }, {}, jess); }
  assert.equal(get(A).status, 'ready'); assert.equal(get(Bq).status, 'ready');
  pg = (await req(base, 'GET', '/admin/whs', { cookie: jess })).text; assert.match(pg, /2 of 2 ready/); assert.match(pg, /href="\/admin\/whs\/truck\/CS9">🚚 Load truck/);
  assert.equal((await req(base, 'GET', `/admin/whs/${A}/load`, { cookie: jess })).location, '/admin/whs/truck/CS9');
  pg = (await req(base, 'GET', '/admin/whs/truck/CS9', { cookie: jess })).text;
  assert.match(pg, new RegExp(`name="loaded" value="${A}:1"[^>]*data-sh-base="/admin/whs/${A}"`)); assert.match(pg, /Truck left — ships all 2 POs/);
  // only A ticked → kept, asks for B's pallet
  r = await send('/admin/whs/truck/CS9/ship', { loaded: `${A}:1`, trailer: 'TRL1' }, { truck: 't.jpg' }, jess);
  assert.match(flashOf(r), /PO 222 #1/); assert.equal(get(A).status, 'loading'); assert.equal(get(A).pallets[0].loaded, true); assert.equal(get(Bq).load.truck.length, 1, 'the truck photo is kept for every PO');
  r = await send('/admin/whs/truck/CS9/ship', { loaded: `${Bq}:1` }, { papers: 'bol.jpg' }, jess);
  assert.match(flashOf(r), /Truck shipped with 2 POs/); assert.equal(get(A).status, 'shipped'); assert.equal(get(Bq).status, 'shipped');
  assert.equal(get(A).load.papers[0].path, get(Bq).load.papers[0].path); assert.equal(get(Bq).load.trailer, 'TRL1'); assert.match(get(Bq).log.at(-1).text, /one truck with PO 111, 222/);
  // B can show the shared photo (stored under A)
  const tp = get(Bq).load.truck[0].path; assert.ok(tp.startsWith(`outbound/${A}/`));
  assert.equal((await fetch(`${base}/admin/whs/photo/${Bq}?path=${encodeURIComponent(tp)}`, { headers: { cookie: jess } })).status, 200);
  assert.equal((await fetch(`${base}/admin/whs/photo/${C}?path=${encodeURIComponent(tp)}`, { headers: { cookie: jess } })).status, 404, 'not another order’s photo');
  // admin: reset the truck — shared files go only when no PO uses them any more
  assert.equal((await send('/admin/outbound/truck/reset', { key: 'CS9' }, {}, jess)).status, 403);
  r = await send('/admin/outbound/truck/reset', { key: 'CS9' }, {}); assert.match(flashOf(r), /Truck reset — 2 POs/);
  assert.equal(get(A).status, 'planned'); assert.equal(get(Bq).status, 'planned'); assert.equal(get(A).load_no, 'CS9', 'still on the truck'); assert.equal(await db.docs.download(tp), undefined);
  // take one off
  r = await send(`/admin/outbound/${Bq}/offtruck`, {}); assert.equal(get(Bq).load_no, null); assert.equal(get(Bq).bol_file, null);
  pg = (await req(base, 'GET', '/admin/whs', { cookie: jess })).text; assert.equal((pg.match(/class="sh-truck/g) || []).length, 1, 'the PO left on CS9 is still a truck of its own');
});

test('shipping: scan a BOL — AI reads POs + handwritten pallets, check screen, the order stays as it is (BOL numbers kept to compare), new POs added, all on one truck', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const flashOf = (r) => { const c = (r.cookies || []).find((x) => x.startsWith('lb_flash=')); return c ? decodeURIComponent(c.split(';')[0].slice(9)) : ''; };
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const mk = async (po, sku, qty, upc, extra = {}) => { const nw = await req(base, 'POST', '/admin/outbound/new', { cookie: owner }); const id = nw.location.split('/').pop();
    await req(base, 'POST', `/admin/outbound/${id}`, { cookie: owner, form: { customer: 'Burlington', so_no: `S-${po}`, po_no: po, l_id: '', l_sku: sku, l_name: sku, l_qty: String(qty), l_upc: String(upc), ...extra } }); return id; };
  const OB = require('../src/outbound');
  const A = await mk('385509302', 'GKP 001', 3000, 60, { notes: '50b, 3p, 900lbs' }); const Bq = await mk('385509304', 'STSF', 3040, 80, { notes: '38b, 2p, 760lbs' });
  const X = await mk('385509377', 'NAKB', 600, 60, { load_no: 'CS0001158524' }); // on the load but not on the BOL
  const get = (id) => db.tables.outbound_orders.find((o) => o.id === id);
  for (const [u, role] of [['whmgr', 'whmanager'], ['jessw', 'warehouse']]) await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: u, username: u, email: `${u}@lulyboo.com`, role, password: 'temp-pass-1234' } });
  const login = async (u) => { const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: u, password: 'temp-pass-1234' } })); return ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'new-pass-5678', confirm: 'new-pass-5678' } })); };
  const wm = await login('whmgr'); const jess = await login('jessw');
  assert.equal((await req(base, 'GET', '/admin/whs/bol', { cookie: jess })).status, 403, 'warehouse workers can’t scan a BOL');
  assert.doesNotMatch((await req(base, 'GET', '/admin/whs', { cookie: jess })).text, /Scan a BOL/);
  assert.match((await req(base, 'GET', '/admin/whs', { cookie: wm })).text, /class="sh-scan" href="\/admin\/whs\/bol"/);
  assert.match((await req(base, 'GET', '/admin/outbound', { cookie: owner })).text, /href="\/admin\/whs\/bol">📷 Scan a BOL/);
  const AI = require('../src/ai'); const old = AI.callTool; let sent; t.after(() => { AI.callTool = old; });
  AI.callTool = async (o) => { sent = o; return { result: { bol_no: '385509301BUR', date: '2026-12-07', carrier: 'JB Hunt Dedicated', freight_terms: 'Collect', load_no: 'CS0001158524', ship_to: '512_CA', ship_to_city: 'San Bernardino, CA',
    lines: [{ po: '385509302', pkgs: 50, weight_lb: 900, pallets: 3 }, { po: '385509304', pkgs: 38, weight_lb: 760, pallets: 1, pallets_printed: 2, by_hand: true }, { po: '385588302', pkgs: 3, weight_lb: 60, pallets: 1, unsure: true, note: '75 units' }],
    total_pkgs: 91, total_weight_lb: 1720 } }; };
  const send = async (p, fields, files = {}, cookie = wm) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => fd.append(k, x)); for (const [k, n] of Object.entries(files)) fd.append(k, new Blob([Buffer.from('jpgdata')], { type: 'image/jpeg' }), n);
    const r = await fetch(base + p, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie } }); return { status: r.status, location: r.headers.get('location'), cookies: r.headers.getSetCookie() }; };
  let r = await send('/admin/whs/bol', {}, { bol: 'IMG_1990.jpg' });
  assert.equal(sent.tool.name, 'record_bol'); const sid = r.location.split('/').pop(); assert.match(r.location, /^\/admin\/whs\/bol\/[a-z0-9]+$/);
  let pg = (await req(base, 'GET', r.location, { cookie: wm })).text;
  assert.match(pg, /BOL 385509301BUR/); assert.match(pg, /name="load_no" value="CS0001158524"/); assert.match(pg, /name="carrier" value="JB Hunt Dedicated"/);
  assert.match(pg, /order 2 · BOL <b>1<\/b> plt/, 'order vs BOL'); assert.doesNotMatch(pg, /name="use_plan"/); assert.match(pg, /Your orders are not changed/); assert.match(pg, /class="bol-pop" tabindex="0"><b>385509302<\/b><span class="bol-tip" role="tooltip">[\s\S]*?GKP 001[\s\S]*?3,000 pcs<\/td><td class="n">50<\/td>/, 'hover a PO: its items and qty'); assert.match(pg, /“75 units” — check/);
  assert.match(pg, /Add the 1 POs not in the portal/); assert.match(pg, /name="customer" value="Burlington"/, 'BUR → Burlington');
  assert.match(pg, /BOL grand total 91 · 1,720 ✓/); assert.match(pg, new RegExp(`name="off" value="${X}" checked> PO 385509377 is on load CS0001158524 too but not on this BOL`));
  assert.equal((await fetch(`${base}/admin/whs/bol/${sid}/file`, { headers: { cookie: wm } })).status, 200);
  // confirm (the unsure line fixed by hand: 3 cartons)
  r = await send(`/admin/whs/bol/${sid}`, { load_no: 'CS0001158524', bol_no: '385509301BUR', pickup_date: '2026-12-07', pickup_time: '2:00pm', carrier: 'JB Hunt Dedicated', customer: 'Burlington', add_new: '1', off: X,
    ln_po: ['385509302', '385509304', '385588302'], ln_ctns: ['50', '38', '3'], ln_plt: ['3', '1', '1'], ln_lb: ['900', '760', '60'] });
  assert.match(flashOf(r), /On one truck: 3 POs — load CS0001158524 · added 1/); assert.equal(r.location, '/admin/whs', 'the warehouse manager goes back to Shipping');
  assert.equal(get(Bq).plan_plt, 2, 'the order keeps its routing plan'); assert.equal(get(Bq).plan_ctns, 38); assert.deepEqual([get(Bq).bol_plan.plt, get(Bq).bol_plan.ctns, get(Bq).bol_plan.bol_no], [1, 38, '385509301BUR']);
  assert.doesNotMatch(get(Bq).log.map((x) => x.text).join('|'), /Routing plan from the BOL/);
  assert.deepEqual(OB.bolDiff(get(Bq)), [{ field: 'plt', order: 2, bol: 1, unit: 'plt' }]);
  const N = db.tables.outbound_orders.find((o) => o.po_no === '385588302'); assert.ok(N); assert.equal(N.customer, 'Burlington'); assert.equal(N.plan_ctns, 3); assert.equal(N.lines[0].ctns, 3); assert.equal(N.carrier, 'JB Hunt Dedicated');
  for (const o of [get(A), get(Bq), N]) { assert.equal(o.load_no, 'CS0001158524'); assert.equal(o.bol_no, '385509301BUR'); assert.match(o.bol_file.path, /^outbound\/scan-/); }
  assert.equal(get(X).load_no, null, 'taken off: not on the BOL');
  // coming back to the scan shows what was confirmed (the edited numbers), not the AI's reading again
  pg = (await req(base, 'GET', `/admin/whs/bol/${sid}`, { cookie: wm })).text;
  assert.match(pg, /class="bol-done">✓ Confirmed/); assert.match(pg, /Save the changes/); assert.match(pg, /name="pickup_time" value="2:00pm"/);
  // the BOL can be opened from any of its orders
  assert.equal((await fetch(`${base}/admin/whs/photo/${N.id}?path=${encodeURIComponent(N.bol_file.path)}`, { headers: { cookie: jess } })).status, 200);
  // the warehouse builds a BOL-only order by cartons
  pg = (await req(base, 'GET', `/admin/whs/${N.id}`, { cookie: jess })).text; assert.match(pg, /of 3 cartons/);
  // office truck page
  pg = (await req(base, 'GET', '/admin/outbound/truck/CS0001158524', { cookie: owner })).text;
  assert.match(pg, /<span class="">38 ctns<\/span> · <span class="ob-bdif">1 plt<\/span>/, 'truck page: BOL next to the order, the difference in orange');
  // an order changed by an earlier version (BOL written over the routing plan) can be restored
  await db.update('outbound_orders', { id: A }, { plan_plt: 9, log: [...get(A).log, { at: new Date().toISOString(), by: 'x', text: 'Routing plan from the BOL 385509301BUR: 3 → 9 plt' }] });
  assert.match((await req(base, 'GET', '/admin/outbound/truck/CS0001158524', { cookie: owner })).text, /Restore the orders/);
  await send('/admin/outbound/truck/CS0001158524/restore', {}, {}, owner); assert.equal(get(A).plan_plt, 3); assert.doesNotMatch((await req(base, 'GET', '/admin/outbound/truck/CS0001158524', { cookie: owner })).text, /Restore the orders/);
  pg = (await req(base, 'GET', '/admin/outbound/truck/CS0001158524', { cookie: owner })).text;
  assert.match(pg, /<h1>Load CS0001158524<\/h1>/); assert.match(pg, /BOL 385509301BUR · JB Hunt Dedicated/); assert.match(pg, /⚠ Add items/); assert.match(pg, /Save for all 3 POs/); assert.match(pg, /\+ Add a PO to this truck/);
  r = await send('/admin/outbound/truck/CS0001158524/add', { id: X }, {}, owner); assert.equal(get(X).load_no, 'CS0001158524'); assert.equal(get(X).bol_file.path, N.bol_file.path);
  r = await send('/admin/outbound/truck/CS0001158524/edit', { load_no: 'CS0001158999', bol_no: '385509301BUR', carrier: 'JB Hunt', pickup_date: '2026-12-08', pickup_time: '9:00am' }, {}, owner);
  assert.equal(r.location, '/admin/outbound/truck/CS0001158999'); assert.equal(get(A).load_no, 'CS0001158999'); assert.equal(get(X).pickup_date, '2026-12-08'); assert.equal(get(A).carrier, 'JB Hunt');
  r = await send(`/admin/outbound/${X}/offtruck`, { back: 'truck' }, {}, owner); assert.equal(r.location, '/admin/outbound/truck/CS0001158999');
  // an admin who confirms lands on the truck page
  AI.callTool = async () => ({ result: { bol_no: 'B2', load_no: 'L2', lines: [{ po: '385509377', pkgs: 10, pallets: 1 }] } });
  r = await send('/admin/whs/bol', {}, { bol: 'b.jpg' }, owner); const sid2 = r.location.split('/').pop();
  r = await send(`/admin/whs/bol/${sid2}`, { load_no: 'L2', ln_po: '385509377', ln_ctns: '10', ln_plt: '1', ln_lb: '' }, {}, owner); assert.equal(r.location, '/admin/outbound/truck/L2'); assert.equal(get(X).load_no, 'L2'); assert.equal(get(X).plan_plt ?? null, null, 'the plan is never changed by a BOL'); assert.equal(get(X).bol_plan.plt, 1);
});

test('Inspection calendar: supplier asked 14 days before ready (POs within 7 days joined) → supplier date → review → company after 24 h → inspector schedules; inspector sees inspection info only', async (t) => {
  const IN = require('../src/inspections');
  const PL = require('../src/planning');
  const db = seedDb();
  const { server, base } = await startServer(db);
  process.env.RESEND_API_KEY = 're_test'; process.env.ANTHROPIC_API_KEY = 'sk-test';
  const realFetch = global.fetch; const sent = []; let ai = {};
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ id: `em_${sent.length}` }), { status: 200 }); }
    if (u.includes('api.anthropic.com')) return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'read_inspection_email', input: ai }] }), { status: 200 });
    if (u.includes('api.telegram.org')) return new Response('{"ok":true}', { status: 200 });
    return realFetch(url, opts);
  };
  t.after(() => { global.fetch = realFetch; delete process.env.RESEND_API_KEY; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const ck = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');
  const cookie = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const config = { publicUrl: 'http://t' };
  const today = PL.today(); const D = (n) => PL.addDays(today, n);
  const k = await db.insert('suppliers', { name: 'Shenzhen Kean', email: 'sales@kean.cn', address: 'Bao An, Shenzhen', contact_name: 'Vivi', phone: '+86 138' });
  await db.insert('plan_orders', { supplier_id: k.id, po: '900030', product: 'Toothbrush', qty: 5000, units_per_carton: 100, ready_date: D(10), port: 'CNYTN', unit_price: 1.25 });
  await db.insert('plan_orders', { supplier_id: k.id, po: '900031', product: 'Rattle', qty: 2000, ready_date: D(14), port: 'CNYTN' });
  await db.insert('plan_orders', { supplier_id: k.id, po: '900032', product: 'Bib', qty: 800, ready_date: D(40), port: 'CNYTN' });
  const other = await db.insert('inspection_companies', { name: 'SGS', email: 'book@sgs.com', active: true });
  const co = await db.insert('inspection_companies', { name: 'QIMA', email: 'booking@qima.com', active: true });
  await req(base, 'POST', `/admin/orders/inspections/companies/${co.id}/default`, { cookie });
  assert.equal(db.tables.inspection_companies.find((c) => c.id === co.id).is_default, true);

  // 1. hourly run: one "to request" row per PO, then the two POs ready within 7 days → one inspection, one email to the supplier
  // default: no automatic supplier emails — you ask from the calendar
  const nMail = sent.length; const r1 = await IN.runInspections({ db, config });
  assert.equal(r1.created, 3); assert.equal(r1.asked, 0); assert.equal(sent.length, nMail, 'nothing sent automatically');
  const t30 = db.tables.inspections.find((i) => i.pos.includes('900030'));
  const pv = (await req(base, 'GET', `/admin/orders/inspections/calendar?sel=${t30.id}`, { cookie })).text;
  assert.match(pv, /Ask the supplier for the ready date/); assert.match(pv, /Will be joined: PO 900031/); assert.match(pv, /Supplier emails: you ask/);
  await req(base, 'POST', `/admin/orders/inspections/${t30.id}/review`, { cookie, form: { action: 'ask' } });
  const open = db.tables.inspections.filter((i) => i.status !== 'cancelled');
  const i0 = open.find((i) => i.status === 'asked');
  assert.deepEqual(i0.pos.slice().sort(), ['900030', '900031']);
  assert.equal(open.find((i) => i.pos.includes('900032')).status, 'todo');
  assert.equal(open.filter((i) => i.pos.includes('900031')).length, 1, 'joined, not duplicated');
  const ask = sent.at(-1); assert.deepEqual(ask.to, ['sales@kean.cn']); assert.match(ask.subject, /Inspection date — PO 900030, 900031/); assert.match(ask.html, /finished/);
  assert.equal(sent.length, nMail + 1);
  // no second email within 2 days (button gone, POST refused)
  assert.match((await req(base, 'GET', `/admin/orders/inspections/calendar?sel=${i0.id}`, { cookie })).text, /a reminder is possible from/);
  await req(base, 'POST', `/admin/orders/inspections/${i0.id}/review`, { cookie, form: { action: 'ask' } });
  assert.equal(sent.length, nMail + 1, 'not re-sent');
  // automatic: on → asked 14 days before ready, at most one email per supplier a day
  await req(base, 'POST', '/admin/orders/inspections/auto-ask', { cookie, form: { on: '1' } });
  assert.equal(await IN.autoAsk(db), true);
  { const p2 = await db.insert('plan_orders', { supplier_id: k.id, po: '900033', product: 'Spoon', qty: 100, ready_date: D(13), port: 'CNYTN' });
    const r = await IN.runInspections({ db, config }); assert.equal(r.asked, 0, 'Kean already emailed today');
    const k2 = await db.insert('suppliers', { name: 'Other Co', email: 'a@other.cn' }); await db.insert('plan_orders', { supplier_id: k2.id, po: '900034', product: 'Cup', qty: 100, ready_date: D(9), port: 'CNYTN' });
    const r2 = await IN.runInspections({ db, config }); assert.equal(r2.asked, 1); assert.deepEqual(sent.at(-1).to, ['a@other.cn']);
    for (const x of db.tables.inspections.filter((y) => y.pos.includes('900033') || y.pos.includes('900034'))) await db.remove('inspections', { id: x.id });
    await db.remove('plan_orders', { id: p2.id }); for (const x of db.tables.plan_orders.filter((y) => y.po === '900034')) await db.remove('plan_orders', { id: x.id }); }
  await req(base, 'POST', '/admin/orders/inspections/auto-ask', { cookie, form: { on: '' } });
  assert.equal(await IN.autoAsk(db), false);

  // a PO whose ready date has passed gets no email
  { const late = await db.insert('plan_orders', { supplier_id: k.id, po: '900039', product: 'Cup', qty: 100, ready_date: D(-3), port: 'CNYTN' });
    const n0 = sent.length; await IN.runInspections({ db, config });
    const lr = db.tables.inspections.find((x) => x.pos.includes('900039')); assert.equal(lr.status, 'todo'); assert.equal(sent.length, n0, 'no email for a past ready date');
    await db.remove('inspections', { id: lr.id }); await db.remove('plan_orders', { id: late.id }); }

  // 2. office calendar: ready dates, the question to the supplier, filters, side panel
  const cal = (await req(base, 'GET', `/admin/orders/inspections/calendar?sel=${i0.id}`, { cookie })).text;
  assert.match(cal, /<b>PO 900030<\/b><small>Shenzhen Kean<\/small>/); assert.match(cal, /&quot;sku&quot;/); assert.match(cal, /&quot;company&quot;:&quot;QIMA&quot;/); assert.match(cal, /Waiting for the supplier/); assert.match(cal, /Joined: 2 POs/); assert.match(cal, /Next to ask/);
  assert.equal((await req(base, 'GET', `/admin/orders/inspections/calendar?supplier=${k.id}&po=900032&status=all`, { cookie })).status, 200);
  assert.match((await req(base, 'GET', '/admin/orders/inspections', { cookie })).text, /📅 Calendar/);

  // 3. the supplier answers with a date → review, auto-send in 24 h
  ai = { sender_role: 'supplier', booked_date: D(12), summary: 'Ready on that day' };
  await IN.handleInspectionEmail({ db, config, from: 'Vivi <sales@kean.cn>', subject: `Re: ${ask.subject}`, text: 'All packed by then' });
  let i = db.tables.inspections.find((x) => x.id === i0.id);
  assert.equal(i.status, 'review'); assert.equal(i.supplier_date, D(12)); assert.ok(Date.parse(i.review_until) > Date.now() + 23 * 3600e3);
  assert.match((await req(base, 'GET', `/admin/orders/inspections/calendar?sel=${i.id}`, { cookie })).text, /★ Supplier&#39;s date|★ Supplier's date/);

  // review actions: hold stops the automatic send; split one PO off and add it back
  await req(base, 'POST', `/admin/orders/inspections/${i.id}/review`, { cookie, form: { action: 'hold' } });
  await db.update('inspections', { id: i.id }, { review_until: new Date(Date.now() - 1000).toISOString() });
  const n0 = sent.length; await IN.runInspections({ db, config });
  assert.equal(db.tables.inspections.find((x) => x.id === i.id).status, 'review', 'on hold: not sent'); assert.equal(sent.filter((m) => m.to.includes('booking@qima.com')).length, 0);
  await req(base, 'POST', `/admin/orders/inspections/${i.id}/review`, { cookie, form: { action: 'split', po: '900031' } });
  assert.deepEqual(db.tables.inspections.find((x) => x.id === i.id).pos, ['900030']);
  const sp = db.tables.inspections.find((x) => x.id !== i.id && x.pos.includes('900031') && x.status !== 'cancelled');
  assert.ok(sp);
  await db.remove('inspections', { id: sp.id }); await db.insert('inspections', { ...sp, id: undefined, status: 'todo', pos: ['900031'] });
  await req(base, 'POST', `/admin/orders/inspections/${i.id}/review`, { cookie, form: { action: 'add', po: '900031' } });
  assert.deepEqual(db.tables.inspections.find((x) => x.id === i.id).pos.slice().sort(), ['900030', '900031']);
  await req(base, 'POST', `/admin/orders/inspections/${i.id}/review`, { cookie, form: { action: 'hold' } });   // release
  await db.update('inspections', { id: i.id }, { review_until: new Date(Date.now() - 1000).toISOString() });

  // a date that passed while waiting for the review is held, not emailed; a past date can't be set
  { const keep = i.supplier_date; await db.update('inspections', { id: i.id }, { supplier_date: D(-1) });
    const n0 = sent.length; await IN.runInspections({ db, config });
    const h = db.tables.inspections.find((x) => x.id === i.id); assert.equal(h.status, 'review'); assert.equal(h.hold, true); assert.equal(sent.slice(n0).filter((m) => m.to.includes('booking@qima.com')).length, 0, 'not sent to the company'); assert.match(h.log.at(-1).text, /has passed/);
    await req(base, 'POST', `/admin/orders/inspections/${i.id}/review`, { cookie, form: { action: 'date', date: D(-2) } });
    assert.equal(db.tables.inspections.find((x) => x.id === i.id).supplier_date, D(-1), 'past date refused');
    await db.update('inspections', { id: i.id }, { supplier_date: keep, hold: false, review_until: new Date(Date.now() - 1000).toISOString() }); }

  // 4. no review in 24 h → the default company gets the supplier's date
  await IN.runInspections({ db, config });
  i = db.tables.inspections.find((x) => x.id === i0.id);
  assert.equal(i.status, 'requested'); assert.equal(i.company_id, co.id);
  const toCo = sent.filter((m) => m.to.includes('booking@qima.com')).at(-1); assert.ok(toCo); assert.match(toCo.html, /factory ready/);
  assert.equal(sent.filter((m) => m.to.includes('book@sgs.com')).length, 0);

  // 5. inspector account for QIMA: sees its inspection, schedules the day; nothing else of the business
  await req(base, 'POST', '/admin/users', { cookie, form: { name: 'Ann QIMA', username: 'annq', email: 'ann@qima.com', role: 'inspector', inspection_company: co.id, password: 'temp-pass-1234' } });
  assert.equal(db.tables.staff_users.find((u) => u.username === 'annq').inspection_company_id, co.id);
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'annq', password: 'temp-pass-1234' } }));
  const ann = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'ann-pass-5678x', confirm: 'ann-pass-5678x' } }));
  assert.equal((await req(base, 'GET', '/admin', { cookie: ann })).location, '/admin/inspect');
  const home = (await req(base, 'GET', '/admin/inspect', { cookie: ann })).text;
  assert.match(home, new RegExp(i.ref)); assert.match(home, /To schedule/);
  const det = await req(base, 'GET', `/admin/inspect/${i.id}`, { cookie: ann });
  assert.equal(det.status, 200); assert.match(det.text, /Bao An, Shenzhen/); assert.match(det.text, /Toothbrush/); assert.match(det.text, /5,000/);
  assert.doesNotMatch(det.text, /1\.25|sales@kean\.cn|SGS|marsel@/, 'no prices, supplier emails or other companies');
  for (const u of ['/admin/orders/inspections', '/admin/orders/inspections/calendar', `/admin/orders/inspections/${i.id}`, '/admin/orders', '/admin/suppliers', '/admin/finance']) assert.notEqual((await req(base, 'GET', u, { cookie: ann })).status, 200, u);
  // another company's inspection is not theirs
  const sg = await db.insert('inspections', { ref: 'LBI-ZZZZ', supplier_id: k.id, pos: ['900032'], status: 'requested', company_id: other.id, type: 'psi' });
  assert.equal((await req(base, 'GET', `/admin/inspect/${sg.id}`, { cookie: ann })).status, 404);
  assert.doesNotMatch((await req(base, 'GET', '/admin/inspect', { cookie: ann })).text, /LBI-ZZZZ/);
  await req(base, 'POST', `/admin/inspect/${i.id}/schedule`, { cookie: ann, form: { date: D(13), note: 'Inspector Li' } });
  i = db.tables.inspections.find((x) => x.id === i0.id);
  assert.equal(i.inspection_date, D(13)); assert.equal(i.status, 'scheduled'); assert.match(i.log.at(-1).text, /Inspector Li/);
  assert.match((await req(base, 'GET', `/admin/orders/inspections/calendar?m=${D(13).slice(0, 7)}`, { cookie })).text, new RegExp(`${i.ref} · PSI`));
  assert.equal((await req(base, 'POST', `/admin/inspect/${sg.id}/schedule`, { cookie: ann, form: { date: D(20) } })).status, 404);
});

test('cartons per pallet: calculated / set / actual from receiving; container pallets; weekly pallet forecast for admin + warehouse manager', async (t) => {
  const PA = require('../src/pallets'); const PL = require('../src/planning'); const WH = require('../src/warehouse');
  // 48×38×15 carton on a 48×40" pallet, 218 cm loaded: 2×2=4 or 2×2… best way round, (218-14.5)/15 = 13 layers
  const c = PA.calc(48, 38, 15); assert.equal(c.layers, 13); assert.equal(c.perLayer, Math.max(Math.floor(121.9 / 48) * Math.floor(101.6 / 38), Math.floor(121.9 / 38) * Math.floor(101.6 / 48))); assert.equal(c.ctns, c.perLayer * 13);
  assert.equal(PA.calc(0, 10, 10), null);
  assert.deepEqual(PA.used({ pallet_ctns_actual: 96, pallet_ctns_set: 90, pallet_ctns_calc: 104 }), { n: 96, src: 'actual' });
  assert.deepEqual(PA.used({ pallet_ctns_set: 90, pallet_ctns_calc: 104 }), { n: 90, src: 'set' });
  // container: no data → default; partial → rest estimated from this container's volume per pallet
  assert.equal(PA.forLines([{ sku: 'X', cartons: 500 }], [], '40HQ').pallets, 40); assert.equal(PA.forLines([{ sku: 'X', cartons: 500 }], [], '40GP').pallets, 30); assert.equal(PA.forLines([{ sku: 'X', cartons: 50 }], [], '20GP').pallets, 20);
  const fl = PA.forLines([{ sku: 'A-1', cartons: 200, cbm: 10 }, { sku: 'B', cartons: 100, cbm: 5 }], [{ supplier_sku: 'a1', pallet_ctns_set: 50 }], '40HQ');
  assert.equal(fl.pallets, 4 + 2); assert.equal(fl.known, 1); assert.equal(fl.missing, 1);

  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const s = await db.insert('suppliers', { name: 'Shenzhen Kean' });
  const p = await db.insert('products', { supplier_id: s.id, product_name: 'Glass bottle', supplier_sku: 'LB-BTL-260', unit_price: 1, units_per_carton: 48, carton_l_cm: 48, carton_w_cm: 38, carton_h_cm: 15 });
  await req(base, 'POST', `/admin/products/${p.id}/pallet`, { cookie: owner, form: { action: 'calc' } });
  assert.equal((await db.get('products', p.id)).pallet_ctns_calc, c.ctns);
  await req(base, 'POST', `/admin/products/${p.id}/pallet`, { cookie: owner, form: { action: 'set', n: '90' } });
  assert.equal((await db.get('products', p.id)).pallet_ctns_set, 90);
  const pg = (await req(base, 'GET', `/admin/products/${p.id}`, { cookie: owner })).text;
  assert.match(pg, /Cartons per pallet|cartons per pallet/); assert.match(pg, /Used for pallet forecasts: <b>90<\/b>/);
  assert.match((await req(base, 'GET', '/admin/products', { cookie: owner })).text, /Ctns\/pallet/);
  // receiving fills the actual: largest single-item pallet (loose cartons don't count)
  const T = WH.laNow().day;
  const cont = await db.insert('plan_containers', { name: 'NB0040', box: '40HQ', container_no: 'CSGU6372623', fwd: { atd: PL.addDays(T, -20), eta: PL.addDays(T, -2), ata: PL.addDays(T, -2), arrived: true }, delivery: { date: PL.addDays(T, 2), time: '8:30' } });
  const o1 = await db.insert('plan_orders', { supplier_id: s.id, po: '600030', sku: 'LB-BTL-260', product: 'Glass bottle', qty: 9600, cartons: 200, cbm: 6, container_id: cont.id, shipped: true });
  const rc = await db.insert('wh_receipts', { container_id: cont.id, status: 'unloading', title: 'CSGU6372623', lines: [{ id: o1.id, po: '600030', sku: 'LB-BTL-260', name: 'Glass bottle', expected: 200, pallets: [{ n: 1, ctns: 96 }, { n: 2, ctns: 88 }, { n: 0, ctns: 16, loose: true }], note: '', photos: [] }], log: [] });
  await require('../src/receiving').submit(db, { rc, by: 'Jess' });
  const pa = await db.get('products', p.id); assert.equal(pa.pallet_ctns_actual, 96); assert.equal(pa.pallet_actual_info.best.cont, 'CSGU6372623');
  assert.deepEqual(PA.used(pa), { n: 96, src: 'actual' });
  // forecast: booked container in this week + one estimated from the ETA (no data → 40GP default)
  const c2 = await db.insert('plan_containers', { name: 'YN0050', box: '40GP', container_no: 'SEGU5928655', fwd: { atd: PL.addDays(T, -10), eta: PL.addDays(T, 10) } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '200019', sku: 'LB-CUP-1', product: 'Cup', qty: 9720, cartons: 810, container_id: c2.id, shipped: true });
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Mia', username: 'miapf', email: 'miapf@lulyboo.com', role: 'whmanager', password: 'temp-pass-1234' } });
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'miapf', password: 'temp-pass-1234' } }));
  const mia = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'mia-pass-5678x', confirm: 'mia-pass-5678x' } }));
  for (const ckv of [owner, mia]) {
    const f = await req(base, 'GET', '/admin/warehouse/pallets', { cookie: ckv }); assert.equal(f.status, 200);
    assert.match(f.text, /CSGU 6372623/); assert.match(f.text, /SEGU 5928655/); assert.match(f.text, /<b>≈ 30<\/b>/, '40GP default'); assert.match(f.text, /<b>3<\/b>/, '200 ÷ 96 → 3 pallets');
    assert.match(f.text, /not booked · ETA/); assert.match(f.text, /Week of/); assert.doesNotMatch(f.text, /Shenzhen Kean/);
  }
  // PDF for the next 30 days: week → container → item, pallets per item, no supplier names; ETA + 7 days when not booked
  const PLc = require('../src/planning');
  for (const ckv of [owner, mia]) {
    const r = await fetch(`${base}/admin/warehouse/pallets.pdf`, { headers: { cookie: ckv } }); assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /pdf/);
    const t = Buffer.from(await r.arrayBuffer()).toString('latin1'); assert.match(t, /^%PDF/);
    assert.match(t, /CSGU 6372623/); assert.match(t, /SEGU 5928655/); assert.match(t, /LB-BTL-260/); assert.match(t, /Glass bottle/); assert.match(t, /SUMMARY BY WEEK/); assert.match(t, /Container total/);
    assert.match(t, new RegExp(`port ETA \\w+ ${PLc.short(PLc.addDays(T, 10))} \\+ 7 days`)); assert.doesNotMatch(t, /Shenzhen Kean/);
  }
  assert.match((await req(base, 'GET', '/admin/warehouse/pallets', { cookie: owner })).text, /pallets\.pdf/);
  // pallets out: open outbound orders by pick-up day (a truck = one line), net and running balance per week; late pick-ups count this week
  await db.insert('outbound_orders', { customer: 'Burlington', po_no: '777001', status: 'planned', pickup_date: PL.addDays(T, 2), load_no: 'CS0009', plan_ctns: 100, plan_plt: 5, lines: [], pallets: [], load: {}, log: [] });
  await db.insert('outbound_orders', { customer: 'Burlington', po_no: '777002', status: 'building', pickup_date: PL.addDays(T, 2), load_no: 'CS0009', plan_ctns: 40, plan_plt: 2, lines: [], pallets: [{ n: 1 }, { n: 2 }, { n: 3 }], load: {}, log: [] });
  await db.insert('outbound_orders', { customer: 'Ross', po_no: '777003', status: 'planned', pickup_date: PL.addDays(T, -2), plan_ctns: 10, lines: [{ id: 'a', sku: 'X', qty: 100, upc: 10, l: 60, w: 40, h: 40 }], pallets: [], load: {}, log: [] });
  await db.insert('outbound_orders', { customer: 'TJ', po_no: '777004', status: 'planned', plan_plt: 9, lines: [], pallets: [], load: {}, log: [] });
  await db.insert('outbound_orders', { customer: 'Old', po_no: '777005', status: 'shipped', pickup_date: PL.addDays(T, 1), plan_plt: 50, lines: [], pallets: [], load: {}, log: [] });
  const bal = (await req(base, 'GET', '/admin/warehouse/pallets', { cookie: mia })).text;
  assert.match(bal, /Pallets out/); assert.match(bal, /🚚 Load CS0009<\/a> <span class="sub">Burlington · 2 POs/); assert.match(bal, /pf-out"><b>8<\/b>/, '5 routed + 3 built (more than 2 routed)');
  assert.match(bal, /PO 777003<\/a>/); assert.match(bal, /pick-up date passed/); assert.match(bal, /1 without a date not counted/); assert.doesNotMatch(bal, /PO 777005/);
  assert.match(bal, /Since today/); assert.match(bal, /Net change/);
  const bp = Buffer.from(await (await fetch(`${base}/admin/warehouse/pallets.pdf`, { headers: { cookie: owner } })).arrayBuffer()).toString('latin1');
  assert.match(bp, /OUT · outbound trucks/); assert.match(bp, /Load CS0009 · 2 POs/); assert.match(bp, /PALLETS OUT/); assert.match(bp, /SINCE TODAY/);
  // hover on a container: shipping order, then PO · SKU · cartons · pallets per SKU
  const hv = (await req(base, 'GET', '/admin/warehouse/pallets', { cookie: mia })).text;
  assert.match(hv, /class="pf-tip" role="tooltip"/); assert.match(hv, /<span class="pf-so">NB0040<\/span>/); assert.match(hv, /<td class="sub">600030<\/td><td><b>LB-BTL-260<\/b><\/td><td class="r">200<\/td><td class="r">96<\/td><td class="r"><b>3<\/b><\/td>/);
  assert.match(hv, /<span class="pf-so">YN0050<\/span>/);
  { const c3 = await db.insert('plan_containers', { box: 'LCL', container_no: 'OOLU9427011', fwd: { atd: PL.addDays(T, -10), eta: PL.addDays(T, 5) } });
    await db.insert('plan_orders', { supplier_id: s.id, po: '200030', sku: 'LB-CUP-1', product: 'Cup', qty: 100, cartons: 10, container_id: c3.id, shipped: true });
    const h3 = (await req(base, 'GET', '/admin/warehouse/pallets', { cookie: owner })).text; const m3 = h3.match(/<span class="pf-so">([^<]*)<\/span><b>OOLU 9427011<\/b>/);
    assert.ok(!m3 || !/OOLU|·/.test(m3[1]), `shipping order tag repeats the container: ${m3 && m3[1]}`); } assert.match(hv, /the usual 30 pallets for a 40GP/); assert.doesNotMatch(hv, /Shenzhen Kean/);
  assert.match((await req(base, 'GET', '/admin/warehouse', { cookie: owner })).text, /Pallet forecast/);
});

test('warehouse manager: adds outbound orders like the office — screenshot / file / typed — on Outbound (in their menu); no deleting', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Mia', username: 'miaob', email: 'miaob@lulyboo.com', role: 'whmanager', password: 'temp-pass-1234' } });
  const l1 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'miaob', password: 'temp-pass-1234' } }));
  const mia = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l1, form: { password: 'mia-pass-5678x', confirm: 'mia-pass-5678x' } }));
  const sh = (await req(base, 'GET', '/admin/whs', { cookie: mia })).text;
  assert.doesNotMatch(sh, /outbound\/import/, 'adding orders lives on Outbound, not on the Shipping floor screen');
  const ob = await req(base, 'GET', '/admin/outbound', { cookie: mia }); assert.equal(ob.status, 200); assert.match(ob.text, /href="\/admin\/outbound"/);
  const n = await req(base, 'POST', '/admin/outbound/new', { cookie: mia, form: {} }); assert.equal(n.status, 303);
  const o = db.tables.outbound_orders?.[0] || Object.values(db.tables).flat().find((x) => x && x.status === 'planned' && Array.isArray(x.pallets)); assert.ok(o, 'order created');
  assert.equal((await req(base, 'GET', n.location, { cookie: mia })).status, 200);
  assert.notEqual((await req(base, 'POST', `/admin/outbound/${o.id}/delete`, { cookie: mia, form: {} })).status, 303);
  // the warehouse worker still can't
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Jo', username: 'joob', email: 'joob@lulyboo.com', role: 'warehouse', password: 'temp-pass-1234' } });
  const l2 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'joob', password: 'temp-pass-1234' } }));
  const jo = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l2, form: { password: 'jo-pass-5678xx', confirm: 'jo-pass-5678xx' } }));
  assert.doesNotMatch((await req(base, 'GET', '/admin/whs', { cookie: jo })).text, /outbound\/import/);
  assert.equal((await req(base, 'GET', '/admin/outbound', { cookie: jo })).status, 403);
});

test('outbound: close a whole truck the warehouse never handled with one signed BOL + ship date (truck page) — AI checks each PO, warnings kept, still shipped; admin + warehouse manager only', async (t) => {
  const OB = require('../src/outbound');
  const db = seedDb(); const { server, base } = await startServer(db);
  process.env.ANTHROPIC_API_KEY = 'sk-test'; const realFetch = global.fetch;
  const bol = { bol_no: '385509301BUR', date: '2026-12-02', carrier: 'Schneider', load_no: 'CS0001158524', trailer_no: 'SNLU 53-4471', seal_no: '0098812', signed: true, lines: [{ po: '385509301', pkgs: 257, pallets: 13, weight_lb: 3100 }, { po: '385509302', pkgs: 48, pallets: 3, weight_lb: 1092, by_hand: true, note: '48' }] };
  global.fetch = async (url, opts = {}) => { const u = String(url);
    if (u.includes('api.anthropic.com')) return new Response(JSON.stringify({ model: 'm', content: [{ type: 'tool_use', name: 'record_bol', input: bol }] }), { status: 200 });
    if (u.includes('api.telegram.org') || u.includes('api.resend.com')) return new Response('{"ok":true,"id":"x"}', { status: 200 });
    return realFetch(url, opts); };
  t.after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; server.close(); });
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const mk = (po, ctns, plt, lb) => db.insert('outbound_orders', { customer: 'Burlington', po_no: po, so_no: `S-${po}`, status: 'planned', pickup_date: '2026-12-02', load_no: 'CS0001158524', plan_ctns: ctns, plan_plt: plt, plan_lb: lb, lines: [{ id: `l${po}`, sku: 'IBSS 001', qty: ctns * 10, upc: 10 }], pallets: [], load: {}, log: [] });
  const a = await mk('385509301', 257, 13, 3100); const b = await mk('385509302', 50, 3, 1140);
  const pg = (await req(base, 'GET', `/admin/outbound/${a.id}`, { cookie: owner })).text;
  assert.match(pg, /Close the truck with the signed BOL/); assert.doesNotMatch(pg, /close-bol"/, 'a PO on a shared truck links to the truck — closed once for all');
  const tk = (await req(base, 'GET', '/admin/outbound/truck/CS0001158524', { cookie: owner })).text;
  assert.match(tk, /action="\/admin\/outbound\/truck\/CS0001158524\/close-bol"/); assert.match(tk, /Close all 2 open POs at once/);
  // the warehouse worker can't
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Jo', username: 'jocb', email: 'jocb@lulyboo.com', role: 'warehouse', password: 'temp-pass-1234' } });
  const l2 = ck(await req(base, 'POST', '/admin/login', { form: { username: 'jocb', password: 'temp-pass-1234' } }));
  const jo = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l2, form: { password: 'jo-pass-5678xx', confirm: 'jo-pass-5678xx' } }));
  const post = async (cookie, path, parts) => { const fd = new FormData(); for (const [k, v, n] of parts) { if (n) fd.append(k, new Blob([v], { type: 'application/pdf' }), n); else fd.append(k, v); } return fetch(base + path, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' }); };
  // step 1 reads the BOL and opens the check popup (nothing shipped); step 2 confirms
  let lastPop = '';
  const send = async (cookie, path, parts) => { const r = await post(cookie, path, parts); const loc = r.headers.get('location') || ''; const m = loc.match(/\?close=([a-z0-9]+)$/); if (!m) return r.status;
    lastPop = (await req(base, 'GET', loc, { cookie })).text; assert.match(lastPop, /Check the signed BOL — nothing is shipped until you confirm/);
    const d = parts.find((x) => x[0] === 'date'); const nt = parts.find((x) => x[0] === 'note');
    return (await post(cookie, `/admin/outbound/close-bol/${m[1]}`, [['date', d ? d[1] : ''], ['note', nt ? nt[1] : '']])).status; };
  assert.notEqual(await send(jo, '/admin/outbound/truck/CS0001158524/close-bol', [['bol', '%PDF', 'bol.pdf'], ['date', '2026-12-02']]), 303);
  // no BOL / no date → refused, nothing shipped
  await send(owner, '/admin/outbound/truck/CS0001158524/close-bol', [['date', '2026-12-02']]); assert.equal((await db.get('outbound_orders', a.id)).status, 'planned');
  // step 1 alone ships nothing
  const c1 = await post(owner, '/admin/outbound/truck/CS0001158524/close-bol', [['bol', '%PDF-1.4 signed', 'BOL_signed.pdf'], ['date', '2026-12-02']]);
  assert.match(c1.headers.get('location'), /^\/admin\/outbound\/truck\/CS0001158524\?close=[a-z0-9]+$/); assert.equal((await db.get('outbound_orders', a.id)).status, 'planned');
  const pop1 = (await req(base, 'GET', c1.headers.get('location'), { cookie: owner })).text;
  assert.match(pop1, /data-autoopen/); assert.match(pop1, /PO 385509302/); assert.match(pop1, /Cartons: BOL 48, routed 50/); assert.match(pop1, /BOL_signed\.pdf/); assert.match(pop1, /Confirm — mark 2 POs shipped/);
  assert.equal(await send(owner, '/admin/outbound/truck/CS0001158524/close-bol', [['bol', '%PDF-1.4 signed', 'BOL_signed.pdf'], ['date', '2026-12-02'], ['note', 'scanner was down']]), 303);
  const A = await db.get('outbound_orders', a.id); const Bo = await db.get('outbound_orders', b.id);
  assert.equal(A.status, 'shipped'); assert.equal(Bo.status, 'shipped', 'whole truck');
  assert.match(A.bol_file.name, /BOL_signed\.pdf/); assert.equal(Bo.bol_file.path, A.bol_file.path, 'the signed BOL is the attachment of every PO'); assert.equal(A.shipped_at.slice(0, 10), '2026-12-02');
  assert.equal(A.bol_check.real, 0); assert.equal(OB.bolWarn(A), 0); assert.equal(A.result.ctns, 257); assert.ok(A.load.papers.length);
  assert.ok(Bo.bol_check.real >= 1); assert.ok(Bo.bol_check.warnings.some((w) => /Cartons: BOL 48, routed 50/.test(w))); assert.equal(Bo.result.ctns, 48);
  assert.ok(db.tables.notifications.some((n) => /BOL check: PO 385509302/.test(n.title)));
  // IDs from the BOL: carrier / trailer / seal saved where the order had none; BOL # (suffix BUR) matches the customer
  assert.equal(A.carrier, 'Schneider'); assert.equal(A.trailer, 'SNLU 53-4471'); assert.equal(A.load.trailer, 'SNLU 53-4471'); assert.equal(A.load.seal, '0098812'); assert.equal(A.bol_no, '385509301BUR');
  const rk = (o, k) => o.bol_check.rows.find((r) => r.k === k);
  assert.equal(rk(A, 'carrier').filled, true); assert.equal(rk(A, 'load').ok, true); assert.equal(rk(A, 'signed').ok, true);
  if (rk(A, 'customer')) assert.notEqual(rk(A, 'customer').ok, false);
  assert.deepEqual([A.bol_check.bol_row.po, A.bol_check.bol_row.ctns], ['385509301', 257]); assert.equal(Bo.bol_check.bol_row.by_hand, true);
  const pa = (await req(base, 'GET', `/admin/outbound/${a.id}`, { cookie: owner })).text; assert.match(pa, /On the BOL/); assert.match(pa, />saved</);
  const list = (await req(base, 'GET', '/admin/outbound', { cookie: owner })).text;
  // shipped POs of one truck are grouped under a truck row too
  assert.match(list, /<tr class="ob-trh ob-trs"[^>]*><td colspan="10"><div class="ob-trh-in"><span>🚚 <a href="\/admin\/outbound\/truck\/CS0001158524"><b>Truck · Load CS0001158524<\/b><\/a> · Burlington · <b>Shipped Dec 2<\/b> — 2 POs/);
  assert.match(list, /⚠ BOL \d/); assert.match(list, /BOL ✓/); assert.match(list, /from BOL/); assert.match(list, /closed with a BOL warning/);
  assert.doesNotMatch((await req(base, 'GET', '/admin/outbound?bolw=1', { cookie: owner })).text, /S-385509301/);
  assert.match((await req(base, 'GET', `/admin/outbound/${b.id}`, { cookie: owner })).text, /BOL check — \d warning/);
  const tk2 = (await req(base, 'GET', '/admin/outbound/truck/CS0001158524', { cookie: owner })).text; assert.match(tk2, /⚠ BOL \d/); assert.match(tk2, /BOL ✓/); assert.doesNotMatch(tk2, /close-bol"/);
  // a PO alone (no other open POs on its truck) still closes from its own page
  const c = await db.insert('outbound_orders', { customer: 'Ross', po_no: '777', status: 'planned', pickup_date: '2026-12-01', plan_ctns: 10, lines: [], pallets: [], load: {}, log: [] });
  assert.match((await req(base, 'GET', `/admin/outbound/${c.id}`, { cookie: owner })).text, new RegExp(`/admin/outbound/${c.id}/close-bol`));
  // wrong customer, a different carrier, no driver signature, PO not on the BOL → warnings, still shipped
  await db.update('outbound_orders', { id: c.id }, { carrier: 'JB Hunt' }); bol.signed = false;
  assert.equal(await send(owner, `/admin/outbound/${c.id}/close-bol`, [['bol', '%PDF-1.4', 'b.pdf'], ['date', '2026-12-01']]), 303);
  const C = await db.get('outbound_orders', c.id); const ws = C.bol_check.warnings.join(' | ');
  assert.equal(C.status, 'shipped'); assert.equal(C.carrier, 'JB Hunt', 'a different carrier is not overwritten');
  assert.match(ws, /Carrier on the BOL is Schneider, the order has JB Hunt/); assert.match(ws, /Customer on the BOL is Burlington, the order has Ross/); assert.match(ws, /not look signed/);
  assert.equal(C.bol_check.bol_row, null); assert.match((await req(base, 'GET', `/admin/outbound/${c.id}`, { cookie: owner })).text, /row was not found on the BOL/);
  await req(base, 'POST', `/admin/outbound/${b.id}/bol-checked`, { cookie: owner, form: {} });
  // the truck card is not shrunk by the checkbox class; dropping a BOL on a truck → AI reads it → check popup on the truck page, nothing applied until confirmed
  const d = await mk('385509303', 20, 1, 300); await db.update('outbound_orders', { id: d.id }, { load_no: 'CS0001158599' });
  const tk3 = (await req(base, 'GET', '/admin/outbound/truck/CS0001158599', { cookie: owner })).text;
  assert.doesNotMatch(tk3, /class="card ob-cb"/); assert.match(tk3, /class="card ob-closec"/); assert.match(tk3, /name="truck" value="CS0001158599"/);
  const fd = new FormData(); fd.append('truck', 'CS0001158599'); fd.append('bol', new Blob(['%PDF'], { type: 'application/pdf' }), 'bol.pdf');
  const r1 = await fetch(`${base}/admin/whs/bol`, { method: 'POST', headers: { cookie: owner }, body: fd, redirect: 'manual' });
  const loc = r1.headers.get('location'); assert.match(loc, /^\/admin\/outbound\/truck\/CS0001158599\?scan=[a-z0-9]+$/);
  const pop = (await req(base, 'GET', loc, { cookie: owner })).text;
  assert.match(pop, /<dialog class="rp-modal ob-scandlg" data-autoopen/); assert.match(pop, /Check the BOL against the orders/); assert.match(pop, /class="bol-rv"/); assert.match(pop, /href="\/admin\/outbound\/truck\/CS0001158599">Cancel/);
  assert.equal((await db.get('outbound_orders', d.id)).load_no, 'CS0001158599', 'nothing changed before confirm');
  assert.equal(OB.bolWarn(await db.get('outbound_orders', b.id)), 0);
});

test('receiving: loose cartons can have a photo too (optional), shown like a pallet photo', async (t) => {
  const PL = require('../src/planning'); const T = PL.today();
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const s = await db.insert('suppliers', { name: 'F' });
  const c = await db.insert('plan_containers', { name: 'YN0050', box: '40GP', status: 'shipped', container_no: 'SEGU5928655', fwd: { eta: PL.addDays(T, -2), ata: PL.addDays(T, -2), arrived: true }, delivery: { date: T, time: '8:30' } });
  await db.insert('plan_orders', { supplier_id: s.id, po: '600050', sku: 'SST 001', product: 'Sea Spinner Toy', qty: 6000, cartons: 120, cbm: 6, container_id: c.id, shipped: true });
  const png = (n) => new Blob([Buffer.from('\x89PNG' + n)], { type: 'image/png' });
  const fd = new FormData(); fd.append('seal', 'X1'); fd.append('container', png('c'), 'c.png'); fd.append('papers', png('p'), 'p.png');
  await fetch(`${base}/admin/wh/${c.id}/start`, { method: 'POST', headers: { cookie: owner }, body: fd, redirect: 'manual' });
  const line = db.tables.wh_receipts[0].lines[0];
  const pg = (await req(base, 'GET', `/admin/wh/${c.id}/item/${line.id}`, { cookie: owner })).text;
  assert.match(pg, /id="wr-loose"[\s\S]*Photo of the loose cartons[\s\S]*<\/dialog>/);
  const add = async (n, photo) => { const f2 = new FormData(); f2.append('ctns', String(n)); f2.append('loose', '1'); if (photo) f2.append('photo', png('l'), 'loose.png'); return (await fetch(`${base}/admin/wh/${c.id}/item/${line.id}/pallet`, { method: 'POST', headers: { cookie: owner }, body: f2, redirect: 'manual' })).status; };
  assert.equal(await add(12, true), 303); assert.equal(await add(3, false), 303, 'photo stays optional');
  const ps = db.tables.wh_receipts[0].lines[0].pallets; assert.equal(ps[0].loose, true); assert.ok(ps[0].photo?.path); assert.equal(ps[1].photo, null);
  assert.match((await req(base, 'GET', `/admin/wh/${c.id}/item/${line.id}?lang=es`, { cookie: owner })).text, /Foto de las cajas sueltas|Photo of the loose cartons/);
});

test('shipping data from the item packaging: PO totals repeated on every line are recalculated per line, with a warning', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const s = await db.insert('suppliers', { name: 'Coooko' });
  await db.insert('products', { supplier_id: s.id, product_name: 'Flower rattle & teether set of 2', supplier_sku: 'FRTS 001', units_per_carton: 30, carton_l_cm: 50, carton_w_cm: 40, carton_h_cm: 30, carton_gw_kg: 8 });
  await db.insert('products', { supplier_id: s.id, product_name: 'Flower rattle & teether', supplier_sku: 'FRT 001', units_per_carton: 60 });
  // the packing list's PO totals (518 ctns · 12.37 m³ · 2,020 kg) written on both lines; already shipped
  const a = await db.insert('plan_orders', { supplier_id: s.id, po: '600023', sku: 'FRTS 001', product: 'Flower rattle & teether set of 2', qty: 7020, cartons: 518, cbm: 12.37, gross_kg: 2020, units_per_carton: 30, shipped: true });
  const b = await db.insert('plan_orders', { supplier_id: s.id, po: '600023', sku: 'FRT 001', product: 'Flower rattle & teether', qty: 5040, cartons: 518, cbm: 12.37, gross_kg: 2020, units_per_carton: 50, shipped: true });
  const pg = (await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=600023`, { cookie })).text;
  const A = await db.get('plan_orders', a.id); const B = await db.get('plan_orders', b.id);
  assert.equal(A.cartons, 234); assert.equal(A.cbm, 14.04); assert.equal(A.gross_kg, 1872);                       // 7,020 ÷ 30; × 0.06 m³; × 8 kg
  assert.equal(B.cartons, 84); assert.equal(B.units_per_carton, 60); assert.equal(B.cbm, 2.01); assert.equal(B.gross_kg, 327.6);   // 5,040 ÷ 60; no carton size → the document's m³ / kg per carton
  assert.deepEqual(A.pack_check.doc, { cartons: 518, cbm: 12.37, gross_kg: 2020, units_per_carton: 30 });
  assert.match(A.pack_check.warn.join(' | '), /Packing list: 518 ctns — by item packaging 234 \(7,020 ÷ 30\)/);
  assert.match(B.pack_check.warn.join(' | '), /Packing list: 50 pcs\/ctn — item packaging: 60 pcs\/ctn/); assert.match(B.pack_check.warn.join(' | '), /518 ctns — by item packaging 84/);
  assert.match(pg, /The packing list doesn(?:'|&#39;)t match the item packaging on 2 lines/); assert.match(pg, /⚠ Packing list: 518 ctns — by item packaging 234/);
  // opening it again changes nothing and keeps the warning
  await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=600023`, { cookie });
  const A2 = await db.get('plan_orders', a.id); assert.equal(A2.cartons, 234); assert.equal(A2.pack_check.doc.cartons, 518);
  // the item's packaging changes on the product → the line follows, the packing list now matches pcs/carton
  await new Promise((r) => setTimeout(r, 5)); await db.update('products', { supplier_sku: 'FRT 001' }, { units_per_carton: 50, updated_at: new Date().toISOString() });
  await req(base, 'GET', `/admin/orders/view?supplier=${s.id}&po=600023`, { cookie });   // the product changed → its lines are checked again
  const B2 = await db.get('plan_orders', b.id); assert.equal(B2.cartons, 101); assert.doesNotMatch(B2.pack_check.warn.join(' | '), /pcs\/ctn/);
});

test('shipping: a mixed pallet holds items of ONE PO only — other POs on the truck are never offered or saved', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const a = await db.insert('outbound_orders', { customer: 'Burlington', po_no: '385509301', status: 'planned', load_no: 'CS0001158524', plan_ctns: 37, plan_plt: 2, labels_at: '2026-12-14T10:00:00Z', lines: [{ id: 'l1', sku: 'SGNB 001', qty: 100, upc: 10 }, { id: 'l2', sku: 'SGND 001', qty: 120, upc: 10 }], pallets: [], load: {}, log: [] });
  const b = await db.insert('outbound_orders', { customer: 'Burlington', po_no: '385588302', status: 'planned', load_no: 'CS0001158524', plan_ctns: 3, lines: [{ id: 'm1', sku: 'BSBM 001', qty: 30, upc: 10 }], pallets: [], load: {}, log: [] });
  const pg = (await req(base, 'GET', `/admin/whs/${a.id}`, { cookie })).text;
  assert.match(pg, /Add another item \(mixed pallet\)/); assert.match(pg, /data-sh-mixtag/); assert.doesNotMatch(pg, /BSBM 001/, 'no other PO offered');
  const fd = new FormData(); fd.append('c_l1', '10'); fd.append('c_l2', '4'); fd.append('c_m1', '3'); fd.append(`x_${b.id}__m1`, '3');
  fd.append('photo', new Blob([Buffer.from('\x89PNG')], { type: 'image/png' }), 'p.png');
  assert.equal((await fetch(`${base}/admin/whs/${a.id}/pallet`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' })).status, 303);
  const A = await db.get('outbound_orders', a.id); assert.equal(A.pallets.length, 1); assert.equal(A.pallets[0].ctns, 14); assert.deepEqual(A.pallets[0].items.map((x) => x.line), ['l1', 'l2']);
  assert.equal((await db.get('outbound_orders', b.id)).pallets.length, 0, 'the other PO is untouched');
  assert.match((await req(base, 'GET', `/admin/whs/${a.id}`, { cookie })).text, /14 ctns<\/b> <span class="sh-mixtag">MIXED<\/span>/);
  const lab = Buffer.from(await (await fetch(`${base}/admin/whs/${a.id}/labels.pdf?n=1`, { headers: { cookie } })).arrayBuffer()).toString('latin1');
  assert.match(lab, /MIXED · CARTONS ON THIS PALLET: 14/); assert.match(lab, /SGND 001/); assert.doesNotMatch(lab, /BSBM/);
});

test('shipping: the pallet popup has no weight / height fields for the warehouse roles (kept for the office)', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const o = await db.insert('outbound_orders', { customer: 'Burlington', po_no: '1', status: 'planned', plan_ctns: 10, labels_at: '2026-12-14T10:00:00Z', lines: [{ id: 'l1', sku: 'A', qty: 100, upc: 10 }], pallets: [], load: {}, log: [] });
  assert.match((await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: owner })).text, /class="sh-wt"/);
  for (const [u, role] of [['wk1', 'warehouse'], ['ld1', 'whlead'], ['mg1', 'whmanager']]) {
    await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: u, username: u, email: `${u}@lulyboo.com`, role, password: 'temp-pass-1234' } });
    const l = ck(await req(base, 'POST', '/admin/login', { form: { username: u, password: 'temp-pass-1234' } }));
    const c = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l, form: { password: `${u}-pass-56789`, confirm: `${u}-pass-56789` } }));
    const pg = (await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: c })).text;
    assert.doesNotMatch(pg, /class="sh-wt"/, role); assert.match(pg, /Photo of the wrapped pallet/, role);
  }
});

test('shipping: not enough stock — the warehouse reports it, warning + email to the warehouse manager and lead, loading blocked until they decide (ship short / wait / found)', async (t) => {
  const OB = require('../src/outbound');
  const db = seedDb(); const { server, base } = await startServer(db);
  const sent = []; const realFetch = global.fetch; process.env.RESEND_API_KEY = 'rk';
  global.fetch = async (url, opts = {}) => { if (String(url).includes('api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response('{"id":"x"}', { status: 200 }); } return realFetch(url, opts); };
  t.after(() => { server.close(); global.fetch = realFetch; delete process.env.RESEND_API_KEY; });
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  const user = async (u, role, email) => { await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: u, username: u, email, role, password: 'temp-pass-1234' } });
    const l = ck(await req(base, 'POST', '/admin/login', { form: { username: u, password: 'temp-pass-1234' } })); return ck(await req(base, 'POST', '/admin/profile/password', { cookie: l, form: { password: `${u}-pass-56789`, confirm: `${u}-pass-56789` } })); };
  const wk = await user('wkr', 'warehouse', 'wkr@lulyboo.com'); const mg = await user('mgr', 'whmanager', 'mgr@lulyboo.com'); await user('lead', 'whlead', 'lead@lulyboo.com');
  const o = await db.insert('outbound_orders', { customer: 'Burlington', po_no: '385509301', status: 'planned', pickup_date: '2026-12-16', plan_ctns: 26, labels_at: '2026-12-14T10:00:00Z', lines: [{ id: 'l1', sku: 'SGNB 001', qty: 240, upc: 24 }, { id: 'l2', sku: 'BT 001', qty: 160, upc: 10 }], pallets: [], load: {}, log: [] });
  assert.match((await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: wk })).text, /Not enough stock\?/);
  { // the dialog lists only items not fully on pallets; button is "Confirm and inform"
    await db.update('outbound_orders', { id: o.id }, { pallets: [{ n: 1, items: [{ line: 'l2', ctns: 16 }], ctns: 16, at: '2026-12-15T10:00:00Z', by: 'wkr' }] });
    const pg = (await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: wk })).text; const dlg = pg.slice(pg.indexOf('id="sh-short"'), pg.indexOf('</dialog>', pg.indexOf('id="sh-short"')));
    assert.match(dlg, /name="h_l1"[^>]*max="10"/); assert.doesNotMatch(dlg, /name="h_l2"/); assert.match(dlg, /Confirm and inform/);
    await db.update('outbound_orders', { id: o.id }, { pallets: [] }); }
  // the warehouse reports: SGNB 6 of 10 cartons
  const fd = new FormData(); fd.append('h_l1', '6'); fd.append('h_l2', ''); fd.append('reason', 'stock'); fd.append('note', 'only 6 on the shelf');
  assert.equal((await fetch(`${base}/admin/whs/${o.id}/short`, { method: 'POST', headers: { cookie: wk }, body: fd, redirect: 'manual' })).status, 303);
  let O = await db.get('outbound_orders', o.id); assert.equal(O.short.status, 'open'); assert.deepEqual(O.short.lines.l1, { sku: 'SGNB 001', need: 10, have: 6 }); assert.ok(!O.short.lines.l2);
  const em = sent.find((m) => /not enough stock/.test(m.subject)); assert.ok(em, 'email sent');
  assert.match(String(em.to), /mgr@lulyboo\.com/); assert.match(String(em.to), /lead@lulyboo\.com/); assert.doesNotMatch(String(em.to), /wkr@/); assert.match(String(em.cc), /jess@lulyboo\.com/);
  assert.match(em.text, /SGNB 001: 6 of 10 cartons \(4 short\)/);
  assert.ok(db.tables.notifications.some((n) => /not enough stock/.test(n.title)));
  // warnings everywhere
  assert.match((await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: wk })).text, /Waiting for the warehouse manager — do not load the truck/);
  assert.match((await req(base, 'GET', `/admin/whs`, { cookie: mg })).text, /Not enough stock/);
  assert.match((await req(base, 'GET', `/admin/outbound`, { cookie: mg })).text, /⚠ Not enough stock/);
  const op = (await req(base, 'GET', `/admin/outbound/${o.id}`, { cookie: mg })).text; assert.match(op, /id="short"/); assert.match(op, /Ship short/);
  // loading is blocked; the worker can't decide
  await assert.rejects(OB.ship(db, O, { truck: [], papers: [], by: 'x' }), /warehouse manager decides first/);
  assert.equal((await req(base, 'POST', `/admin/outbound/${o.id}/short/decide`, { cookie: wk, form: { action: 'ship' } })).status, 403);
  // wait → new date; then report again and ship short → order lowered, Ready works
  assert.equal((await req(base, 'POST', `/admin/outbound/${o.id}/short/decide`, { cookie: mg, form: { action: 'wait', date: '2026-12-22' } })).status, 303);
  O = await db.get('outbound_orders', o.id); assert.equal(O.short.status, 'wait'); assert.equal(O.pickup_date, '2026-12-22');
  await OB.reportShort(db, O, { have: { l1: 6 }, by: 'wkr' }); O = await db.get('outbound_orders', o.id);
  assert.equal((await req(base, 'POST', `/admin/outbound/${o.id}/short/decide`, { cookie: mg, form: { action: 'ship', note: 'buyer agreed' } })).status, 303);
  O = await db.get('outbound_orders', o.id); assert.equal(O.short.status, 'ship_short'); assert.equal(O.lines[0].qty, 144); assert.equal(OB.summary(O).need, 22); assert.equal(O.plan_ctns, 22);
  assert.ok(sent.some((m) => /shipping short/.test(m.subject)));
  assert.match((await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: wk })).text, /Ships short/);
});

test('outbound list: every load # is its own truck (one PO too) — a PO never looks like part of another truck', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const mk = (po, cust, load, status) => db.insert('outbound_orders', { customer: cust, po_no: po, status, pickup_date: '2026-12-17', load_no: load, plan_ctns: 10, lines: [], pallets: [], load: {}, log: [], ...(status === 'shipped' ? { shipped_at: '2026-12-10T20:00:00Z' } : {}) });
  await mk('01-769854', 'Marshalls', '11347658', 'planned'); await mk('04-769854', 'Marshalls', '11347658', 'planned');
  await mk('70-769857', 'TJ Maxx', '11337031', 'planned'); await mk('71-769857', 'TJ Maxx', '11337031', 'shipped');
  const pg = (await req(base, 'GET', '/admin/outbound', { cookie })).text;
  const row = (po) => pg.match(new RegExp(`<tr data-sh-q="[^"]*${po}[^"]*" class="([^"]*)"`))?.[1];
  assert.equal(row('01-769854'), 'ob-intr'); assert.equal(row('04-769854'), 'ob-intr ob-intr-end', 'the last PO closes the truck');
  assert.match(pg, /Truck · Load 11337031<\/b><\/a> · TJ Maxx · [^—]*— 1 PO ·/); assert.equal(row('70-769857'), 'ob-intr ob-intr-end', 'its own truck');
  await db.insert('outbound_orders', { customer: 'Ross', po_no: '55', status: 'planned', plan_ctns: 5, lines: [], pallets: [], load: {}, log: [] });
  const p2 = (await req(base, 'GET', '/admin/outbound', { cookie })).text;
  assert.equal(p2.match(/<tr data-sh-q="[^"]*55[^"]*" class="([^"]*)"/)?.[1], '', 'no load # → no truck yet');
  assert.match(p2, /Not on a truck yet · no load #<\/b> — 1 PO/); assert.ok(p2.indexOf('Not on a truck yet') < p2.indexOf('Truck · Load'), 'its own section, first');
});

test('shipping: "Not enough?" on one item from the pallet popup — reports it, adds to an open report, marks the PO Ready when everything else is on pallets', async (t) => {
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Carlos', username: 'wk2', email: 'wk2@x.com', role: 'warehouse', password: 'temp-pass-1234' } });
  const l = ck(await req(base, 'POST', '/admin/login', { form: { username: 'wk2', password: 'temp-pass-1234' } }));
  const wk = ck(await req(base, 'POST', '/admin/profile/password', { cookie: l, form: { password: 'wk2-pass-56789', confirm: 'wk2-pass-56789' } }));
  const o = await db.insert('outbound_orders', { customer: 'Burlington', po_no: '1', status: 'building', plan_ctns: 13, labels_at: '2026-12-14T10:00:00Z',
    lines: [{ id: 'l1', sku: 'BBT 001', qty: 48, upc: 12 }, { id: 'l2', sku: 'BTB 001', qty: 60, upc: 12 }, { id: 'l3', sku: 'CT 001', qty: 48, upc: 12 }],
    pallets: [{ n: 1, items: [{ line: 'l1', ctns: 4 }], ctns: 4, at: '2026-12-15T10:00:00Z' }, { n: 2, items: [{ line: 'l2', ctns: 4 }, { line: 'l3', ctns: 2 }], ctns: 6, at: '2026-12-15T10:00:00Z' }], load: {}, log: [] });
  let pg = (await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: wk })).text;
  assert.match(pg, /data-open-dialog="sh-s1-l2"/); assert.match(pg, /data-open-dialog="sh-s1-l3"/); assert.doesNotMatch(pg, /data-open-dialog="sh-s1-l1"/);
  assert.match(pg, /id="sh-s1-l2"[\s\S]*?name="h_l2"[^>]*value="4"/); assert.match(pg, /Confirm and inform/);
  assert.match(pg, /class="sh-print"|sh-print/); assert.match(pg, /sh-labchk/); // hidden on phones by CSS
  // BTB short: still CT missing → not Ready
  const post = async (f) => { const fd = new FormData(); for (const [k, v] of Object.entries(f)) fd.append(k, v); return fetch(`${base}/admin/whs/${o.id}/short`, { method: 'POST', headers: { cookie: wk }, body: fd, redirect: 'manual' }); };
  assert.equal((await post({ h_l2: '4', reason: 'stock' })).status, 303);
  let O = await db.get('outbound_orders', o.id); assert.equal(O.status, 'building'); assert.deepEqual(Object.keys(O.short.lines), ['l2']);
  pg = (await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: wk })).text; assert.doesNotMatch(pg, /data-open-dialog="sh-s1-l2"/);
  assert.match(pg, /data-sh-line="l3"/); assert.doesNotMatch(pg, /data-sh-line="l2"/); // the short item with all there is on pallets can't be tapped
  // CT short too: added to the open report; now everything there is on pallets → Ready
  assert.equal((await post({ h_l3: '2', reason: 'damaged', note: 'wet' })).status, 303);
  O = await db.get('outbound_orders', o.id); assert.deepEqual(Object.keys(O.short.lines).sort(), ['l2', 'l3']); assert.equal(O.short.status, 'open');
  assert.equal(O.status, 'ready'); assert.ok(O.ready_at);
  pg = (await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: wk })).text; assert.match(pg, /✓ Ready/); assert.match(pg, /do not load the truck/);
});

test('outbound list: green when every carton is on pallets; amber when marked Ready but cartons are short — Ready is allowed for the short cartons only', async (t) => {
  const OB = require('../src/outbound');
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const cookie = (await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } })).cookies.map((x) => x.split(';')[0]).join('; ');
  const P = (n, c) => Array.from({ length: n }, (_, i) => ({ n: i + 1, items: [{ line: 'l', ctns: c }], ctns: c, photo: { path: 'x' }, loaded: false }));
  const mk = (po, extra = {}) => db.insert('outbound_orders', { customer: 'Burlington', po_no: po, status: 'planned', pickup_date: '2026-12-28', load_no: 'CS1', plan_ctns: 20, labels_at: '2026-12-14T10:00:00Z', lines: [{ id: 'l', sku: 'PTUB 001', qty: 200, upc: 10 }], pallets: [], load: {}, log: [], ...extra });
  await mk('111', { status: 'ready', pallets: P(2, 10) });
  const b = await mk('222', { status: 'building', pallets: P(1, 14) });
  await mk('333', { status: 'building', pallets: P(1, 10) });
  // Ready refused while cartons are missing; allowed once those cartons are reported short
  await assert.rejects(OB.markReady(db, await db.get('outbound_orders', b.id), { by: 'x' }), /6 cartons are not on a pallet yet/);
  await OB.reportShort(db, await db.get('outbound_orders', b.id), { have: { l: 14 }, by: 'Chase' });
  assert.equal((await db.get('outbound_orders', b.id)).status, 'building'); await req(base, 'GET', `/admin/whs/${b.id}`, { cookie });
  assert.equal((await db.get('outbound_orders', b.id)).status, 'ready', 'all the cartons there are on pallets → Ready by itself');
  await OB.markReady(db, await db.get('outbound_orders', b.id), { spot: 'Dock 2', by: 'Chase' });
  assert.equal((await db.get('outbound_orders', b.id)).status, 'ready');
  { // the total matches but one item's extra cartons cover another's missing ones → not green, not Ready, a note
    const two = await db.insert('outbound_orders', { customer: 'TJ Maxx', po_no: '555', status: 'building', pickup_date: '2026-12-28', load_no: 'CS9', plan_ctns: 14, labels_at: '2026-12-14T10:00:00Z', lines: [{ id: 'a', sku: 'AAA 001', qty: 70, upc: 10 }, { id: 'b', sku: 'BBB 001', qty: 70, upc: 10 }], pallets: [{ n: 1, items: [{ line: 'a', ctns: 8 }, { line: 'b', ctns: 6 }], ctns: 14, photo: { path: 'x' } }], load: {}, log: [] });
    const pg0 = (await req(base, 'GET', '/admin/outbound', { cookie })).text;
    assert.equal((await db.get('outbound_orders', two.id)).status, 'building');
    assert.doesNotMatch(pg0.match(/<tr data-sh-q="[^"]*555[^"]*" class="([^"]*)"/)?.[1] || '', /ob-built/); assert.match(pg0, /Wrong item on a pallet\? AAA 001 \+1 · BBB 001 -1/); }
  { // the PO number typed in the spot box isn't a spot
    const OB2 = require('../src/outbound'); const x = await mk('385448809', { status: 'building', pallets: P(1, 20) });
    assert.equal((await db.get('outbound_orders', x.id)).status, 'building');
    const r1 = await OB2.markReady(db, await db.get('outbound_orders', x.id), { spot: 'PO 385448809', by: 'x' }); assert.equal(r1.spot, null);
    await db.update('outbound_orders', { id: x.id }, { spot: 'PO 385448809' });
    assert.doesNotMatch((await req(base, 'GET', '/admin/outbound', { cookie })).text, /Ready · PO 385448809/);
    assert.equal(OB2.poSpot({ po_no: '385448809' }, 'Dock 2'), false); await db.update('outbound_orders', { id: x.id }, { status: 'shipped' }); }
  { // Open / Shipped / All switch, opens on Open; the BOL-warning link shows All
    const pv = (await req(base, 'GET', '/admin/outbound', { cookie })).text;
    assert.match(pv, /class="ob-view-seg"/); assert.match(pv, /data-ob-view="open" aria-selected="true">Open <span>/); assert.match(pv, /data-ob-view="shipped"/); assert.match(pv, /class="ob-views" data-ob-v="open"/);
    assert.match((await req(base, 'GET', '/admin/outbound?bolw=1', { cookie })).text, /class="ob-views" data-ob-v="all"/); }
  const full = await mk('444', { status: 'building', pallets: P(1, 20) }); // e.g. 13/13 ctns but still "Building"
  await req(base, 'GET', '/admin/whs', { cookie }); assert.equal((await db.get('outbound_orders', full.id)).status, 'ready', 'the list fixes a full PO still saying Building');
  assert.equal((await db.get('outbound_orders', (await db.list('outbound_orders')).find((x) => x.po_no === '333').id)).status, 'building', 'not full → stays Building');
  const pg = (await req(base, 'GET', '/admin/outbound', { cookie })).text;
  const cls = (po) => pg.match(new RegExp(`<tr data-sh-q="[^"]*${po}[^"]*" class="([^"]*)"`))?.[1] || '';
  assert.match(cls('111'), /ob-built/); assert.match(cls('222'), /ob-bshort/); assert.doesNotMatch(cls('333'), /ob-built|ob-bshort/);
  assert.match(pg, /⚠ 6 ctns short<\/a> · No stock · decide before loading/);
  // loading still waits for the decision
  await assert.rejects(OB.ship(db, await db.get('outbound_orders', b.id), { by: 'x' }), /decides first/);
});

test('outbound: "truck shipped" email — date, load and customer up top, one row per PO against the routing', () => {
  const OB = require('../src/outbound');
  const P = (n, c) => Array.from({ length: n }, (_, i) => ({ n: i + 1, items: [{ line: 'l', ctns: c }], ctns: c, lb: 200 }));
  const a = { id: 'a1', customer: 'Burlington', po_no: '385509101', so_no: 'S-ORD134315', load_no: 'CS0001172219', bol_no: '42896407', shipped_at: '2026-12-16T22:05:00Z', shipped_by: 'Chase', plan_ctns: 260, plan_plt: 13, lines: [{ id: 'l', sku: 'X', qty: 2600, upc: 10 }], pallets: P(13, 20), load: { trailer: 'TRLU1' } };
  const b = { ...a, id: 'b1', po_no: '385509102', so_no: 'S-ORD134313', plan_ctns: 100, plan_plt: 7, lines: [{ id: 'l', sku: 'Y', qty: 1000, upc: 10 }], pallets: P(5, 20) };
  const m = OB.shippedEmail(a, [a, b]);
  assert.equal(m.subject, '⚠ Burlington · Load CS0001172219 shipped Wed, Dec 16 · 2 POs — different from the routing');
  assert.match(m.html, /OUTBOUND · TRUCK SHIPPED/); assert.match(m.html, /Burlington — truck shipped/); assert.match(m.html, />CS0001172219</); assert.match(m.html, /BOL 42896407/);
  assert.match(m.html, /PO 385509102/); assert.match(m.html, /5 pallets, routed 7/); assert.match(m.html, /Total/); assert.match(m.html, /\/admin\/outbound\/truck\/CS0001172219/);
  assert.match(m.text, /PO 385509101: 13 plt · 260 ctns/);
  const one = OB.shippedEmail(a, null); assert.match(one.subject, /^Burlington · Load CS0001172219 shipped Wed, Dec 16 · PO 385509101$/); assert.match(one.html, /✓ Matches the routing/);
});

test('shipping documents email: status badge, PO / container / loaded, received vs still missing, supplier summary', () => {
  const SD = require('../src/shipdocs');
  const sc = { pos: ['100011'], missing: ['Bill of lading', 'Packing list'], container_no: 'TGHU8812376', loaded_on: '2026-12-14', facts: { loaded: true, cartons: 612, invoice_total: 21865, summary: 'B/L follows after departure.' } };
  const m = SD.docsEmail({ sc, supplier: 'Luckibuy Imp & Exp. CO., Ltd', note: 'Reply received', kinds: ['Packing list', 'Invoice'], link: 'https://x/y' });
  assert.equal(m.subject, 'Luckibuy Imp & Exp. CO., Ltd · PO 100011 — shipped · missing Bill of lading');
  assert.match(m.html, /SHIPPING DOCUMENTS/); assert.match(m.html, /✓ Confirmed shipped/); assert.match(m.html, />TGHU8812376</); assert.match(m.html, /✓ Packing list/); assert.match(m.html, /○ Bill of lading/);
  assert.doesNotMatch(m.html, /○ Packing list/, 'what came in is not missing'); assert.match(m.html, /\$21,865/); assert.match(m.html, /B\/L follows after departure/); assert.doesNotMatch(m.html, /REQUEST_CC/);
  const d = SD.docsEmail({ sc: { pos: ['100012'], facts: { new_date: '2026-12-28' } }, supplier: 'S', note: 'x', delayed: true, link: 'https://x' });
  assert.match(d.subject, /— delay reported$/); assert.match(d.html, /⏳ Delayed — new date/);
});

test('forwarder update email: shipment + route, document type, key dates, the summary as points with open items and "not confirmed yet"', () => {
  const FW = require('../src/forwarding');
  const facts = { doc_type: 'other', forwarder: 'Affinity Shipping', eta: '2027-01-06', cy_cutoff: '2026-12-17',
    summary: 'Reply from Oscar Tsai on booking NB0032: cut-off is 12/17 and ISF details are still pending from overseas; forwarder will advise when received. Office closed Dec 25, 2026 and Jan 1, 2027. The reply does not confirm cargo received, vessel/voyage, ETD, draft B/L, or carton/CBM figures.' };
  const e = FW.fwdEmail({ facts, c: { name: 'NB0032', port: 'CNNGB', box: '40HQ' }, link: 'https://x' });
  assert.equal(e.subject, 'NB0032 · Forwarder document — Affinity Shipping · ETA Jan 6');
  assert.match(e.html, /FORWARDER UPDATE/); assert.match(e.html, />NB0032</); assert.match(e.html, /CY cut-off/); assert.match(e.html, />Dec 17</);
  assert.match(e.html, /Cut-off is 12\/17 and ISF details are still pending from overseas.{0,400}OPEN/); assert.doesNotMatch(e.html, /Reply from Oscar Tsai on booking/);
  for (const c of ['cargo received', 'vessel/voyage', 'ETD', 'draft B/L', 'carton/CBM figures']) assert.match(e.html, new RegExp(`>${c.replace('/', '\\/')}</span>`));
  const u = FW.fwdEmail({ facts: { doc_type: 'arrival_notice' }, c: null, link: 'https://x' }); assert.match(u.subject, /not matched$/); assert.match(u.html, /Pick the shipment when you review/);
});

test('planning: Business Central Planning Availability upload → overview, customer order forecast, shortages & restock, item, PO and order journeys, expenses', async (t) => {
  const { zip } = require('../src/lib/zip');
  const PN = require('../src/plan');
  const T = PN.today(); const D = (n) => require('../src/planning').addDays(T, n);
  const us = (iso) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(2, 4)}`;
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const col = (i) => String.fromCharCode(65 + i);
  const sheet = (rows) => `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => (v === '' || v == null ? '' : typeof v === 'number' ? `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>` : `<c r="${col(ci)}${ri + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`)).join('')}</row>`).join('')}</sheetData></worksheet>`;
  const H = ['Date', 'Supplier Name', 'Customer Name', 'Gross Requirement', 'Planned Receipts', 'Scheduled Receipts', 'Projected Balance', 'Document Type', 'Document No.'];
  const rows = [['Planning Availability', '', '', '', '', '', '', '', '', '', '', 'December 17, 2026'], [], ['LULYBOO LLC'], [],
    ['', 'BCM 001', '   Basic Baby Car Mirror'], ['', 'Available Inventory', 2353], H,
    [us(D(18)), '', 'Ross Procurement, Inc.', 4800, 0, 0, -2447, 'Sales Order', 'S-ORD135318'],
    [us(D(21)), 'Ningbo Benno Childcare Products', '', 0, 0, 8808, 6361, 'Purchase Order', '200014'],
    [us(D(40)), '', 'Burlington', 1200, 0, 0, 5161, 'Sales Order', 'S-ORD136286'],
    [us(D(120)), '', 'PROJECTIONS-BURLINGTON', 9000, 0, 0, -3839, 'Sales Order', 'S-ORD102834'],
    ['01/01/30', '', 'PROJECTION SHOPIFY', 1, 0, 0, -3840, 'Sales Order', 'S-ORD123662'],
    ['', 'IFSP 001', '   Infant Feeder- Set of 2 - Pink'], ['', 'Available Inventory', 500], H,
    [us(D(6)), '', 'TJ Maxx', 300, 0, 0, 200, 'Sales Order', 'S-ORD136795'],
    [us(D(6)), '', 'TJ Maxx', 480, 0, 0, -280, 'Sales Order', 'S-ORD136797'],
    ['', 'HHHP 001', '   Heart Hook - Pink'], ['', 'Available Inventory', -503], H];
  const xlsx = zip([{ name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>' }, { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' }, { name: 'xl/worksheets/sheet1.xml', data: sheet(rows) }], { paths: true });
  const parsed = PN.parseFile(xlsx);
  assert.equal(parsed.report_date, '2026-12-17'); assert.deepEqual(parsed.items.map((i) => i.sku), ['BCM 001', 'IFSP 001', 'HHHP 001']);
  assert.equal(parsed.items[0].rows[1].supplier, 'Ningbo Benno Childcare Products'); assert.equal(parsed.items[0].rows[1].scheduled, 8808);

  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  // empty state, then the upload
  assert.match((await req(base, 'GET', '/admin/plan', { cookie: owner })).text, /Start with the report/);
  const up = async (buf) => { const fd = new FormData(); fd.append('file', new Blob([buf]), 'CBR_Planning_Availability.xlsx'); return fetch(`${base}/admin/plan/upload`, { method: 'POST', body: fd, headers: { cookie: owner }, redirect: 'manual' }); };
  assert.equal((await up(Buffer.from('not a workbook'))).status, 303); assert.equal((db.tables.plan_snapshots || []).length, 0);
  assert.equal((await up(xlsx)).status, 303); assert.equal(db.tables.plan_snapshots.length, 1);
  // the portal knows where PO 200014 really is: on a container with ETA D(20) → in the warehouse ≈ D(25)
  const s = await db.insert('suppliers', { name: 'Ningbo Benno Childcare Products' });
  const c = await db.insert('plan_containers', { name: 'NB0029', box: '40HQ', status: 'shipped', container_no: 'TGHU1234567', fwd: { etd: D(-5), atd: D(-5), eta: D(20), booking_no: 'NGB2612345' } });
  const l = await db.insert('plan_orders', { supplier_id: s.id, po: '200014', sku: 'BCM 001', product: 'Basic Baby Car Mirror', qty: 8808, unit_price: 1.25, units_per_carton: 48, cbm: 30, container_id: c.id, shipped: true, created_at: D(-70) });
  await db.insert('ship_confirmations', { supplier_id: s.id, pos: ['200014'], status: 'complete', container_no: 'TGHU1234567' });
  await db.insert('po_payments', { supplier_id: s.id, po: '200014', no: 1, of_n: 2, pct: 30, trigger: 'po', status: 'paid', paid_amount: 3303, paid_at: D(-60) });
  c.record = { files: [{ name: 'inv.pdf', ai: { type: 'invoice', facts: { ocean_usd: 2800, charges: [{ name: 'Drayage', usd: 650 }] } } }] }; await db.update('plan_containers', { id: c.id }, { record: c.record });
  await db.insert('outbound_orders', { so_no: 'S-ORD135318', po_no: '52062249', customer: 'Ross', status: 'building', pallets: [{ n: 1 }], lines: [], load: {}, log: [] });

  let pg = (await req(base, 'GET', '/admin/plan', { cookie: owner })).text;
  assert.match(pg, /Plan · Buy · Ship · Store · Deliver/); assert.match(pg, /items short on customer orders/); assert.match(pg, /PO lines on a container/);
  assert.match(pg, /IFSP 001 — restock|can&#39;t ship complete|can’t ship complete/); assert.match(pg, /Goods \(PO value\)/); assert.match(pg, /\$11,010/, 'PO value 8,808 × $1.25');
  // customer orders: Ross waits for PO 200014 (arrives D(25) by the container ETA, not BC's D(21)) → complete late; TJ Maxx short with no PO
  pg = (await req(base, 'GET', '/admin/plan/orders', { cookie: owner })).text;
  assert.match(pg, /Ross Procurement, Inc\./); assert.match(pg, /PO 52062249 · S-ORD135318/, 'customer PO from Outbound');
  assert.match(pg, /⏱ Complete [A-Z][a-z]{2} \d+ · 7 days late/); assert.match(pg, /in the warehouse ≈ <b>/); assert.match(pg, /4 days later than Business Central/);
  assert.match(pg, /S-ORD136797/); assert.match(pg, /✕ Can’t ship complete/); assert.match(pg, /−280 short<\/b>, no PO open/);
  // where pieces come from: Burlington (D40) gets all 1,200 from PO 200014 (in the warehouse ≈ D25) — 15 days before, not "from stock"
  assert.match(pg, /✓ On time · depends on 1 PO/); assert.match(pg, /1,200 on <span class="pl-po"[^]*?15 days before/); assert.match(pg, /2,353 from stock/);
  assert.match(pg, /1 from stock · 1 on incoming POs/);
  assert.match((await req(base, 'GET', '/admin/plan/orders?view=order', { cookie: owner })).text, /pl-ord/);
  assert.match((await req(base, 'GET', '/admin/plan/orders?view=item&q=bcm', { cookie: owner })).text, /BCM 001/);
  // shortages & restock: BCM is short on Ross (timing), restock for the forecast, negative stock to count, placeholder ignored
  pg = (await req(base, 'GET', '/admin/plan/cockpit', { cookie: owner })).text;
  assert.match(pg, /Short on customer orders/); assert.match(pg, /Move pick-up to/); assert.match(pg, /Restock advice/);
  assert.match(pg, /3,840 pcs/, 'BCM restock: 3,839 short rounded up to 80 full cartons of 48'); assert.match(pg, /Negative stock/); assert.match(pg, /HHHP 001/);
  // item, PO and order journeys
  pg = (await req(base, 'GET', `/admin/plan/item/${encodeURIComponent('BCM 001')}`, { cookie: owner })).text;
  assert.match(pg, /Projected balance/); assert.match(pg, /<svg/); assert.match(pg, /ignored/, 'placeholder line shown greyed');
  assert.match((await req(base, 'GET', '/admin/plan/item/BCM%20001', { cookie: owner })).text, /<b><a href="\/admin\/orders\/view\?supplier=[^"&]+&amp;po=200014">PO 200014<\/a> · 8,808 pcs<\/b><span class="sub">Shipping order \(S\/O\) <b>NGB2612345<\/b>/);
  pg = (await req(base, 'GET', '/admin/plan/po/200014', { cookie: owner })).text;
  assert.match(pg, /Customer orders waiting for this PO/); assert.match(pg, /depend on 3,647 pcs of this PO/); assert.match(pg, /7 days late/); assert.match(pg, /15 days spare/);
  assert.match(pg, /Plan back from the first order/); assert.match(pg, /Ross Procurement, Inc\. S-ORD135318: move pick-up to/);
  assert.match(pg, /PO 200014/); assert.match(pg, /On the water/); assert.match(pg, /NB0029/); assert.match(pg, /\$3,450/, 'freight from the forwarder invoice'); assert.match(pg, /Paid/); assert.match(pg, /S-ORD135318/);
  pg = (await req(base, 'GET', '/admin/plan/so/S-ORD135318', { cookie: owner })).text;
  assert.match(pg, /Open in Outbound/); assert.match(pg, /1 built/);
  // By item: hover cards on customer orders (customer PO from Outbound) and incoming supplier POs
  const bi = (await req(base, 'GET', '/admin/plan/orders?view=item&all=1', { cookie: owner })).text;
  assert.match(bi, /BCM 001 · 2 customer orders · 6,000 pcs/); assert.match(bi, /S-ORD135318/); assert.match(bi, /S-ORD135318<\/small><\/span><span class="sub">[^<]+<\/span><span class="r">−4,800<\/span><span class="r"><span class="pl-chip amb">/);
  assert.match(bi, /BCM 001 · 1 supplier PO · 8,808 pcs/); assert.match(bi, /href="\/admin\/plan\/po\/200014"/);
  // on hand next to the item; From stock hover card walks on hand → earlier orders → free → left after
  assert.match(pg, /2,353 on hand/); assert.match(pg, /Free for this order<\/span><span>2,353/); assert.match(pg, /Left after this order<\/span><span><b class="neg">-2,447/); assert.match(pg, /Next incoming: PO 200014 \+8,808/);
  const bu = (await req(base, 'GET', '/admin/plan/so/S-ORD136286', { cookie: owner })).text;
  assert.match(bu, /Earlier orders take \(1\)<\/span><span>−4,800/); assert.match(bu, /Arriving before this order<\/span><span class="pos">\+8,808/); assert.match(bu, /Free for this order<\/span><span>6,361/); assert.match(bu, /Left after this order<\/span><span><b class="">5,161/);
  // expenses
  assert.equal((await req(base, 'POST', '/admin/plan/expense', { cookie: owner, form: { scope: 'po', ref: '200014', category: 'inspection', amount: '298', vendor: 'QIMA', note: 'final inspection' } })).status, 303);
  pg = (await req(base, 'GET', '/admin/plan/po/200014', { cookie: owner })).text; assert.match(pg, /Inspection · QIMA/); assert.match(pg, /\$14,758/, 'total 11,010 + 3,450 + 298');
  await req(base, 'POST', '/admin/plan/expense', { cookie: owner, form: { scope: 'so', ref: 'S-ORD135318', category: 'trucking', amount: '120.5' } });
  assert.match((await req(base, 'GET', '/admin/plan/so/S-ORD135318', { cookie: owner })).text, /Trucking \/ drayage/);
  // roles: a manager sees planning but no costs and can't add expenses; the warehouse can't open it
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Mia', username: 'mia', email: 'mia@x.com', role: 'manager', password: 'temp-pass-1234' } });
  const ml = ck(await req(base, 'POST', '/admin/login', { form: { username: 'mia', password: 'temp-pass-1234' } })); const mg = ck(await req(base, 'POST', '/admin/profile/password', { cookie: ml, form: { password: 'mia-pass-56789', confirm: 'mia-pass-56789' } }));
  pg = (await req(base, 'GET', '/admin/plan/po/200014', { cookie: mg })).text; assert.match(pg, /PO 200014/); assert.doesNotMatch(pg, /Goods \(PO value\)|Add an expense/);
  assert.equal((await req(base, 'POST', '/admin/plan/expense', { cookie: mg, form: { scope: 'po', ref: '200014', amount: '5' } })).status, 403);
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Wk', username: 'wkp', email: 'w@x.com', role: 'warehouse', password: 'temp-pass-1234' } });
  const wl = ck(await req(base, 'POST', '/admin/login', { form: { username: 'wkp', password: 'temp-pass-1234' } })); const wk = ck(await req(base, 'POST', '/admin/profile/password', { cookie: wl, form: { password: 'wkp-pass-56789', confirm: 'wkp-pass-56789' } }));
  assert.equal((await req(base, 'GET', '/admin/plan', { cookie: wk })).status, 403);
  // Warehouse manager: Planning read only — no costs, no upload, no links into Orders; the Warehouse lead still can't open it
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Whm', username: 'whmp', email: 'whm@x.com', role: 'whmanager', password: 'temp-pass-1234' } });
  const wml = ck(await req(base, 'POST', '/admin/login', { form: { username: 'whmp', password: 'temp-pass-1234' } })); const wm = ck(await req(base, 'POST', '/admin/profile/password', { cookie: wml, form: { password: 'whm-pass-56789', confirm: 'whm-pass-56789' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'Wl', username: 'wlp', email: 'wl@x.com', role: 'whlead', password: 'temp-pass-1234' } });
  const wll = ck(await req(base, 'POST', '/admin/login', { form: { username: 'wlp', password: 'temp-pass-1234' } })); const wld = ck(await req(base, 'POST', '/admin/profile/password', { cookie: wll, form: { password: 'wlp-pass-56789', confirm: 'wlp-pass-56789' } }));
  assert.equal((await req(base, 'GET', '/admin/plan', { cookie: wld })).status, 403);
  pg = (await req(base, 'GET', '/admin/plan', { cookie: wm })).text; assert.match(pg, /Plan · Buy · Ship · Store · Deliver/); assert.match(pg, /Only a report dated after Dec 17 can be uploaded/); assert.doesNotMatch(pg, /Goods \(PO value\)|Costs are shown|href="\/admin\/logistics"/);
  // upload: only a report newer than the one in Planning
  const wup = async (buf) => { const fd = new FormData(); fd.append('file', new Blob([buf]), 'CBR.xlsx'); const r = await fetch(`${base}/admin/plan/upload`, { method: 'POST', body: fd, headers: { cookie: wm }, redirect: 'manual' }); return r; };
  const nsnap = () => db.tables.plan_snapshots.length; const n0s = nsnap();
  const flashOf = (r) => decodeURIComponent((r.headers.getSetCookie?.() || []).join(';'));
  let wr = await wup(xlsx); assert.equal(wr.status, 303); assert.equal(nsnap(), n0s, 'same date refused');
  const xlsxOf = (date) => zip([{ name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>' }, { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' }, { name: 'xl/worksheets/sheet1.xml', data: sheet([[...rows[0].slice(0, 11), date], ...rows.slice(1)]) }], { paths: true });
  wr = await wup(xlsxOf('December 10, 2026')); assert.equal(nsnap(), n0s, 'older refused');
  wr = await wup(xlsxOf('December 18, 2026')); assert.equal(nsnap(), n0s + 1, 'newer accepted'); assert.equal(db.tables.plan_snapshots.at(-1).report_date, '2026-12-18'); assert.equal(db.tables.plan_snapshots.at(-1).created_by != null, true);
  db.tables.plan_snapshots.pop();
  pg = (await req(base, 'GET', '/admin/plan/po/200014', { cookie: wm })).text; assert.match(pg, /Customer orders waiting for this PO/); assert.doesNotMatch(pg, /\/admin\/orders\/view|Add an expense|\$11,010/);
  assert.equal((await req(base, 'GET', '/admin/plan/orders?view=order', { cookie: wm })).status, 200);
  assert.equal((await req(base, 'GET', '/admin/plan/item/BCM%20001', { cookie: wm })).status, 200);
  assert.equal((await req(base, 'POST', '/admin/plan/expense', { cookie: wm, form: { scope: 'po', ref: '200014', amount: '5' } })).status, 403);
  assert.equal((await req(base, 'GET', '/admin/orders', { cookie: wm })).status, 403);
});

test('shipping fixes: pick-ups by date count every open PO; "Not enough?" from the pallet popup saves the pallet first; two phones adding pallets keep both', async (t) => {
  const OB = require('../src/outbound'); const PL = require('../src/planning');
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'w', username: 'wfx', email: 'wfx@x.com', role: 'warehouse', password: 'temp-pass-1234' } });
  const wl = ck(await req(base, 'POST', '/admin/login', { form: { username: 'wfx', password: 'temp-pass-1234' } })); const wk = ck(await req(base, 'POST', '/admin/profile/password', { cookie: wl, form: { password: 'wfx-pass-56789', confirm: 'wfx-pass-56789' } }));
  const t0 = PL.today();
  // 1 · a PO picked up today that is already Ready / Building still counts as "Pick up today"
  await db.insert('outbound_orders', { customer: 'Burlington', po_no: 'P-R', load_no: 'L1', status: 'ready', pickup_date: t0, lines: [{ id: 'a', sku: 'A 001', qty: 24, upc: 24 }], pallets: [{ n: 1, items: [{ line: 'a', ctns: 1 }], ctns: 1, photo: { path: 'x' } }], load: {}, log: [] });
  await db.insert('outbound_orders', { customer: 'Burlington', po_no: 'P-B', load_no: 'L1', status: 'building', pickup_date: t0, lines: [{ id: 'b', sku: 'B 001', qty: 48, upc: 24 }], pallets: [{ n: 1, items: [{ line: 'b', ctns: 1 }], ctns: 1, photo: { path: 'y' } }], load: {}, log: [] });
  const pg = (await req(base, 'GET', '/admin/whs', { cookie: wk })).text;
  assert.match(pg, /<b>2<\/b><span>Pick up today<\/span>/);
  // 3 · two phones open the same PO and each saves a pallet from the page they loaded: both pallets (and photos) stay
  const o = await db.insert('outbound_orders', { customer: 'TJ Maxx', po_no: 'P-2', status: 'planned', pickup_date: PL.addDays(t0, 2), lines: [{ id: 'l1', sku: 'SGNB 001', qty: 240, upc: 24 }, { id: 'l2', sku: 'BT 001', qty: 160, upc: 10 }], pallets: [], load: {}, log: [] });
  const photo = () => [{ name: 'p.jpg', type: 'image/jpeg', buffer: Buffer.from('jpg') }];
  const stale = { ...o };
  await OB.addPallet(db, stale, { items: { l1: 4 }, photo: photo(), by: 'phone A' });
  await OB.addPallet(db, stale, { items: { l1: 3 }, photo: photo(), by: 'phone B' });
  let O = await db.get('outbound_orders', o.id); assert.equal(O.pallets.length, 2); assert.deepEqual(O.pallets.map((p) => p.n), [1, 2]); assert.ok(O.pallets.every((p) => p.photo?.path));
  await OB.tick(db, stale, 1, true, 'phone A'); O = await db.get('outbound_orders', o.id); assert.equal(O.pallets.length, 2, 'a tick from an old page keeps every pallet');
  await db.update('outbound_orders', { id: o.id }, { status: 'building', pallets: O.pallets.map((p) => ({ ...p, loaded: false })) });
  // the "Not enough?" popup can warn instead of losing the work (pallet with cartons but no photo, or a photo but no cartons)
  assert.match((await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: wk })).text, /data-sh-palwarn hidden/);
  // 2 · "Not enough?" pressed while building pallet 3 (cartons + photo): the pallet is saved, then the shortage is reported
  const fd = new FormData(); fd.append('c_l2', '16'); fd.append('photo', new Blob([Buffer.from('jpg')], { type: 'image/jpeg' }), 'p3.jpg');
  fd.append('then_short', '1'); fd.append('s_h_l1', '7'); fd.append('s_reason', 'stock'); fd.append('s_note', 'shelf empty');
  assert.equal((await fetch(`${base}/admin/whs/${o.id}/pallet`, { method: 'POST', headers: { cookie: wk }, body: fd, redirect: 'manual' })).status, 303);
  O = await db.get('outbound_orders', o.id);
  assert.equal(O.pallets.length, 3); assert.equal(O.pallets[2].ctns, 16); assert.ok(O.pallets[2].photo?.path, 'the photo taken before "Not enough?" is kept');
  assert.equal(O.short.status, 'open'); assert.deepEqual(O.short.lines.l1, { sku: 'SGNB 001', need: 10, have: 7 }); assert.match(O.short.note, /shelf empty/);
});

test('shipping photos are saved the moment they are taken: a reload keeps them; the pallet uses the saved photo; × removes it; the truck ships with photos saved earlier', async (t) => {
  const OB = require('../src/outbound'); const PL = require('../src/planning');
  const db = seedDb(); const { server, base } = await startServer(db); t.after(() => server.close());
  const ck = (r) => r.cookies.map((x) => x.split(';')[0]).join('; ');
  const owner = ck(await req(base, 'POST', '/admin/login', { form: { password: 'pw-test' } }));
  await req(base, 'POST', '/admin/users', { cookie: owner, form: { name: 'w', username: 'wsn', email: 'wsn@x.com', role: 'warehouse', password: 'temp-pass-1234' } });
  const wl = ck(await req(base, 'POST', '/admin/login', { form: { username: 'wsn', password: 'temp-pass-1234' } })); const wk = ck(await req(base, 'POST', '/admin/profile/password', { cookie: wl, form: { password: 'wsn-pass-56789', confirm: 'wsn-pass-56789' } }));
  const o = await db.insert('outbound_orders', { customer: 'Burlington', po_no: 'P-S', status: 'planned', pickup_date: PL.today(), labels_at: '2026-12-14T10:00:00Z', lines: [{ id: 'l1', sku: 'A 001', qty: 48, upc: 24 }], pallets: [], load: {}, log: [] });
  const snap = async (kind, name) => { const fd = new FormData(); fd.append('kind', kind); fd.append('photo', new Blob([Buffer.from('jpg-' + name)], { type: 'image/jpeg' }), name); const r = await fetch(`${base}/admin/whs/${o.id}/snap`, { method: 'POST', headers: { cookie: wk, accept: 'application/json' }, body: fd }); return r.json(); };
  // pallet photo saved while the popup is open → after a reload the popup shows it, the tile isn't required any more
  const a = await snap('pallet', 'a.jpg'); assert.equal(a.ok, true);
  let O = await db.get('outbound_orders', o.id); assert.equal(O.load.pallet_draft.length, 1);
  let pg = (await req(base, 'GET', `/admin/whs/${o.id}`, { cookie: wk })).text;
  assert.match(pg, new RegExp(`data-snap-path="${a.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`)); assert.match(pg, /data-snap-up="\/admin\/whs\/[^"]+\/snap" data-snap-kind="pallet"/);
  // × removes it (and the file)
  const fd0 = new FormData(); fd0.append('path', a.path); assert.equal((await (await fetch(`${base}/admin/whs/${o.id}/snap/remove`, { method: 'POST', headers: { cookie: wk }, body: fd0 })).json()).ok, true);
  O = await db.get('outbound_orders', o.id); assert.equal(O.load.pallet_draft.length, 0);
  // a new photo, then "Save pallet" without sending a photo again → the pallet gets the saved photo, the draft is cleared
  const b = await snap('pallet', 'b.jpg');
  const fd = new FormData(); fd.append('c_l1', '2');
  assert.equal((await fetch(`${base}/admin/whs/${o.id}/pallet`, { method: 'POST', headers: { cookie: wk }, body: fd, redirect: 'manual' })).status, 303);
  O = await db.get('outbound_orders', o.id); assert.equal(O.pallets.length, 1); assert.equal(O.pallets[0].photo.path, b.path); assert.equal(O.load.pallet_draft.length, 0);
  // the photo route gives a small thumbnail when asked (falls back to the file if it isn't an image)
  assert.equal((await req(base, 'GET', `/admin/whs/photo/${o.id}?path=${encodeURIComponent(b.path)}&w=thumb`, { cookie: wk })).status, 200);
  // truck: the truck photo is saved first; the page reloads; "Truck left" with only the BOL photo ships
  await db.update('outbound_orders', { id: o.id }, { status: 'ready' });
  const tr = await snap('truck', 'truck.jpg'); assert.equal(tr.ok, true);
  pg = (await req(base, 'GET', `/admin/whs/${o.id}/load`, { cookie: wk })).text; assert.match(pg, /data-snap-kind="truck"/); assert.match(pg, /wr-th ok/);
  const fs = new FormData(); fs.append('loaded', '1'); fs.append('trailer', 'CAJU7332872'); fs.append('papers', new Blob([Buffer.from('bol')], { type: 'image/jpeg' }), 'bol.jpg');
  assert.equal((await fetch(`${base}/admin/whs/${o.id}/ship`, { method: 'POST', headers: { cookie: wk }, body: fs, redirect: 'manual' })).status, 303);
  O = await db.get('outbound_orders', o.id); assert.equal(O.status, 'shipped'); assert.deepEqual(O.load.truck.map((f) => f.path), [tr.path]); assert.equal(O.load.papers.length, 1);
  // nothing can be added after it shipped
  assert.equal((await snap('truck', 'late.jpg')).ok, false);
});
