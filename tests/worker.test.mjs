import test from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from '../deploy/worker.js';
import { startSupplier } from './mock-supplier.mjs';

/** node:sqlite ustidagi kichik D1 o'rinbosari */
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  const prepare = (sql, args = []) => ({
    bind: (...a) => prepare(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } })
  });
  return { prepare, batch: async (list) => { for (const s of list) await s.run(); } };
}

async function setup(t, extra = {}) {
  const s = await startSupplier();
  t.after(() => s.close());
  const env = { DB: fakeD1(), BULKEPIN_KEY: 'test', PRICES_PIN: '4821', BULKEPIN_BASE: s.url, TELEGRAM_BASE: s.url, ...extra };
  const call = async (method, path, body, headers = {}) => {
    const res = await worker.fetch(new Request('http://shop' + path, { method, headers, body: body && JSON.stringify(body) }), env);
    return { status: res.status, headers: res.headers, data: await res.json() };
  };
  const { data } = await call('POST', '/api/admin/session', { pin: '4821' });
  const auth = { authorization: 'Bearer ' + data.token };
  const links = { 'pubg-60:GLOBAL': { product: 'pubg_global', offer: 'O60' }, 'steam-5': { product: 'steam_usd', offer: 'C5' } };
  assert.equal((await call('POST', '/api/admin/wholesale', { links }, auth)).status, 200);
  const order = (over = {}) => call('POST', '/api/order', { game: 'pubg', packageId: 'pubg-60', playerId: '5123456789', buyerContact: '998901234567', clientOrderId: 'client-order-1', ...over });
  const admin = (id, action, body = {}) => call('POST', `/api/order/${id}/${action}`, body, auth);
  return { s, env, call, auth, order, admin };
}

test('muvaffaqiyat: tasdiqsiz pul yechilmaydi, tasdiqdan keyin yetkaziladi', async (t) => {
  const { s, order, admin, call } = await setup(t);
  const a = await order();
  assert.equal(a.status, 201);
  assert.equal(a.data.status, 'pending');
  assert.equal(s.charges, 0);
  const b = await admin(a.data.orderId, 'approve');
  assert.equal(b.data.order.status, 'processing');
  assert.equal(b.data.order.supplier_order_id, 'S1');
  assert.equal(b.data.order.amount_som, 13000);
  s.next = { status: 'completed' };
  await admin(a.data.orderId, 'refresh');
  const c = await call('GET', '/api/order/' + a.data.orderId);
  assert.equal(c.data.status, 'completed');
  assert.equal(s.charges, 1);
  assert.ok(!/usd|cost|supplier|bulk/i.test(JSON.stringify(c.data)), 'mijozga optom ma’lumot chiqmasin');
  assert.equal(c.headers.get('cache-control'), 'no-store');
});

test('takroriy clientOrderId (parallel ham): bitta buyurtma, bitta to‘lov', async (t) => {
  const { s, order, admin } = await setup(t, { AUTO_FULFILL: '1' });
  const all = await Promise.all([order(), order(), order()]);
  const again = await order();
  assert.equal(new Set([...all, again].map((r) => r.data.orderId)).size, 1);
  assert.equal(again.data.duplicate, true);
  assert.equal((await admin(again.data.orderId, 'approve')).status, 409);
  assert.equal(s.charges, 1);
});

test('402: mijozga "mavjud emas", buyurtma adminda qoladi, to‘ldirilgach qayta tasdiqlanadi', async (t) => {
  const { s, order, admin, call, auth } = await setup(t);
  s.balance = 0;
  const a = await order();
  assert.match(a.data.publicMessage, /hozircha mavjud emas/);
  const list = await call('GET', '/api/admin/orders', null, auth);
  assert.equal(list.data.lowBalance, true);
  assert.equal(list.data.orders[0].error_code, 'insufficient_balance');
  assert.equal((await admin(a.data.orderId, 'approve')).data.order.status, 'pending');
  s.balance = 50;
  s.mode['POST /orders'] = 402;
  assert.equal((await admin(a.data.orderId, 'approve')).data.order.status, 'pending');
  s.mode = {};
  assert.equal((await admin(a.data.orderId, 'approve')).data.order.status, 'processing');
  assert.equal(s.charges, 1);
});

test('422: noto‘g‘ri hisob to‘lovdan oldin aniqlanadi', async (t) => {
  const { s, order } = await setup(t);
  s.mode['POST /quote'] = 422;
  const r = await order({ dryRun: true });
  assert.equal(r.status, 422);
  assert.equal(r.data.code, 'bad_recipient');
  assert.equal((await order({ playerId: "1'; DROP" })).status, 422);
  assert.equal((await order({ game: '__proto__' })).status, 422);
});

test('429: Retry-After tugaguncha supplierga so‘rov ketmaydi, buyurtma yo‘qolmaydi', async (t) => {
  const { s, order, admin } = await setup(t);
  const a = await order();
  s.mode['POST /orders'] = 429;
  assert.equal((await admin(a.data.orderId, 'approve')).data.order.status, 'processing');
  s.mode = {};
  const before = s.calls.length;
  assert.equal((await admin(a.data.orderId, 'refresh')).data.order.status, 'processing');
  assert.equal(s.calls.length, before);
});

test('timeout: pul yechilib javob kelmasa, shu kalit bilan qayta so‘raladi', { timeout: 30000 }, async (t) => {
  const { s, order, admin } = await setup(t);
  const a = await order();
  s.mode['POST /orders'] = 'charge-then-hang';
  const b = await admin(a.data.orderId, 'approve');
  assert.equal(b.data.order.status, 'processing');
  assert.equal(b.data.order.supplier_order_id, 'S1');
  assert.equal(s.charges, 1);
  assert.equal(new Set(s.calls.filter((c) => c.key === 'POST /orders').map((c) => c.body.idempotency_key)).size, 1);
});

test('5xx dan keyin 402: noaniq buyurtma bekor bo‘lmaydi', { timeout: 30000 }, async (t) => {
  const { s, order, admin } = await setup(t);
  const a = await order();
  s.mode['POST /orders'] = 503;
  assert.equal((await admin(a.data.orderId, 'approve')).data.order.error_code, 'unsure');
  assert.equal(s.calls.filter((c) => c.key === 'POST /orders').length, 3);
  s.mode['POST /orders'] = 402;
  for (const action of ['refresh', 'approve']) {
    const o = (await admin(a.data.orderId, action)).data.order;
    assert.deepEqual([o.status, o.error_code], ['processing', 'unsure']);
  }
  s.mode = {};
  assert.equal((await admin(a.data.orderId, 'refresh')).data.order.supplier_order_id, 'S1');
  assert.equal(s.charges, 1);
});

test('zarar himoyasi, failed holati, Steam kodi', async (t) => {
  const { s, order, admin, call } = await setup(t);
  s.usd = 5;
  const a = await order();
  assert.equal((await admin(a.data.orderId, 'approve')).data.code, 'loss');
  assert.equal(s.charges, 0);
  assert.equal((await admin(a.data.orderId, 'approve', { force: true })).data.order.status, 'processing');
  s.next = { status: 'refunded' };
  await admin(a.data.orderId, 'refresh');
  assert.equal((await call('GET', '/api/order/' + a.data.orderId)).data.status, 'failed');

  const g = await order({ game: 'steam', packageId: 'steam-5', playerId: '', clientOrderId: 'client-order-2' });
  await admin(g.data.orderId, 'approve');
  s.next = { status: 'completed', codes: ['AAAA-BBBB'] };
  await admin(g.data.orderId, 'refresh');
  assert.deepEqual((await call('GET', '/api/order/' + g.data.orderId)).data.codes, ['AAAA-BBBB']);
});

test('xavfsizlik: sessiya, PIN taxmin qilish, IP limiti, katta body, katalog', async (t) => {
  const { order, call, auth } = await setup(t);
  const a = await order();
  for (const action of ['refresh', 'approve', 'reject']) assert.equal((await call('POST', `/api/order/${a.data.orderId}/${action}`, {})).status, 401);
  assert.equal((await call('GET', '/api/admin/orders')).status, 401);
  assert.equal((await call('GET', '/api/catalog?kind=topups')).status, 401);
  assert.equal((await order({ buyerContact: 'x'.repeat(5000) })).status, 413);
  assert.ok(!/usd|link/.test(JSON.stringify((await call('GET', '/api/catalog')).data)));
  const own = (await call('GET', '/api/catalog', null, auth)).data.games.find((g) => g.id === 'pubg').packages[0];
  assert.equal(own.usd, 0.9);
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await order({ clientOrderId: 'limit-test-' + i })).status);
  assert.equal(codes.at(-1), 429);
  const pins = [];
  for (let i = 0; i < 6; i++) pins.push((await call('POST', '/api/prices', { pin: '0000', prices: {} })).status);
  assert.deepEqual(pins, [401, 401, 401, 401, 401, 429]);
});

test('Telegram: faqat haqiqiy imzo va ro‘yxatdagi ID admin bo‘ladi, ownerga xabar boradi', async (t) => {
  const { s, env, order, call } = await setup(t, { BOT_TOKEN: '1:TEST', ADMIN_IDS: '777:owner, 888:viewer' });
  const sign = (id, age = 0, token = '1:TEST') => {
    const p = { auth_date: String(Math.floor(Date.now() / 1000) - age), query_id: 'q', user: JSON.stringify({ id, first_name: 'A & B' }) };
    const text = Object.keys(p).sort().map((k) => k + '=' + p[k]).join('\n');
    const key = createHmac('sha256', 'WebAppData').update(token).digest();
    return { initData: new URLSearchParams({ ...p, hash: createHmac('sha256', key).update(text).digest('hex') }).toString() };
  };
  const auth = (body) => call('POST', '/api/telegram/auth', body);
  const owner = (await auth(sign(777))).data;
  assert.equal(owner.role, 'owner');
  assert.equal((await call('GET', '/api/admin/orders', null, { authorization: 'Bearer ' + owner.token })).status, 200);
  const viewer = (await auth(sign(888))).data;
  assert.equal(viewer.role, 'viewer');
  const asViewer = { authorization: 'Bearer ' + viewer.token };
  assert.equal((await auth(sign(999))).data.role, null);
  assert.equal((await auth(sign(777, 0, '2:FAKE'))).status, 401);
  assert.equal((await auth(sign(777, 7200))).status, 401);
  assert.equal((await auth({ initData: sign(999).initData.replace('999', '777') })).status, 401);
  assert.equal((await auth({})).status, 401);

  const a = await order();
  assert.equal((await call('GET', '/api/admin/orders', null, asViewer)).data.orders.length, 1);
  assert.equal((await call('POST', `/api/order/${a.data.orderId}/approve`, {}, asViewer)).status, 401);
  assert.equal((await call('POST', '/api/admin/wholesale', { links: {} }, asViewer)).status, 401);
  assert.equal((await call('GET', '/api/catalog?kind=topups', null, asViewer)).status, 401);

  // chek rasmi -> ownerning chati -> tugma
  const receipt = (id, bytes) => worker.fetch(new Request(`http://shop/api/order/${id}/receipt`, { method: 'POST', body: new Uint8Array(bytes) }), env);
  assert.equal((await receipt(a.data.orderId, [1, 2, 3])).status, 422);
  assert.equal((await receipt(a.data.orderId, [0xff, 0xd8, 0xff])).status, 200);
  const photos = s.calls.filter((c) => c.key.endsWith('/sendPhoto'));
  assert.equal(photos.length, 1);
  assert.ok(photos[0].body.includes('approve:' + a.data.orderId) && photos[0].body.includes('777'));

  const secret = { 'x-telegram-bot-api-secret-token': createHash('sha256').update('webhook:1:TEST').digest('hex') };
  const press = (from, data, headers = secret) => call('POST', '/api/telegram/webhook',
    { callback_query: { id: 'q', from: { id: from }, data, message: { message_id: 5, chat: { id: from } } } }, headers);
  const status = async () => (await call('GET', '/api/order/' + a.data.orderId)).data.status;
  assert.equal((await press(777, 'approve:' + a.data.orderId, {})).status, 401);
  for (const id of [888, 999]) await press(id, 'approve:' + a.data.orderId);
  assert.equal(await status(), 'pending');
  await press(777, 'approve:' + a.data.orderId);
  await press(777, 'approve:' + a.data.orderId);
  assert.equal(await status(), 'processing');
  assert.equal(s.charges, 1);
  assert.match(s.calls.filter((c) => c.key.endsWith('/editMessageCaption'))[0].body.caption, /Qabul qilindi/);

  s.next = { status: 'failed' };
  await env.DB.prepare("UPDATE orders SET updated_at = '2020-01-01T00:00:00.000Z'").run();
  await worker.scheduled({}, env);
  assert.equal(await status(), 'failed');
  assert.ok(s.calls.some((c) => c.key.endsWith('/sendMessage') && /Yetkazilmadi/.test(c.body.text)));

  await call('POST', '/api/telegram/webhook', { message: { text: '/start', from: { id: 5 }, chat: { id: 5, type: 'private' } } }, secret);
  assert.equal(s.calls.at(-1).body.reply_markup.inline_keyboard[0][0].web_app.url, 'http://shop/');
  const ownerAuth = { authorization: 'Bearer ' + owner.token };
  assert.equal((await call('POST', '/api/admin/bot', {}, ownerAuth)).status, 200);
  assert.equal((await call('POST', '/api/admin/pay', { card: '1'.repeat(16), name: 'A' }, asViewer)).status, 401);
  assert.equal((await call('POST', '/api/admin/pay', { card: '0000000000000000', name: 'Test' }, ownerAuth)).data.pay.card, '0000 0000 0000 0000');
});

test('profil: har kim faqat o‘z buyurtmalarini ko‘radi', async (t) => {
  const { call, env } = await setup(t, { BOT_TOKEN: '1:TEST' });
  const init = (id, token = '1:TEST') => {
    const p = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id }) };
    const key = createHmac('sha256', 'WebAppData').update(token).digest();
    const hash = createHmac('sha256', key).update('auth_date=' + p.auth_date + '\nuser=' + p.user).digest('hex');
    return { 'x-telegram-init': new URLSearchParams({ ...p, hash }).toString() };
  };
  const body = (n) => ({ game: 'pubg', packageId: 'pubg-60', playerId: '5123456789', buyerContact: '@mijoz', clientOrderId: 'profile-test-' + n });
  const a = (await call('POST', '/api/order', body(1), init(11))).data;
  await call('POST', '/api/order', body(2), init(22));
  await call('POST', '/api/order', body(3), init(11, '2:FAKE'));
  const mine = (await call('GET', '/api/me', null, init(11))).data.orders;
  assert.deepEqual(mine.map((o) => o.orderId), [a.orderId]);
  assert.ok(!/usd|cost|supplier|tg_user/i.test(JSON.stringify(mine)));
  assert.equal((await call('GET', '/api/me', null, init(11, '2:FAKE'))).status, 401);
  assert.equal((await call('GET', '/api/me')).status, 401);
});

test('egasi: chekni ko‘radi, kod yuboradi, mijozga xabar boradi, narxni PINsiz saqlaydi', async (t) => {
  const { s, env, call, auth } = await setup(t, { BOT_TOKEN: '1:TEST', ADMIN_IDS: '777:owner' });
  const p = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 4242 }) };
  const key = createHmac('sha256', 'WebAppData').update('1:TEST').digest();
  const hash = createHmac('sha256', key).update('auth_date=' + p.auth_date + '\nuser=' + p.user).digest('hex');
  const buyer = { 'x-telegram-init': new URLSearchParams({ ...p, hash }).toString() };
  const a = (await call('POST', '/api/order', { game: 'ml', packageId: 'ml-86', playerId: '987654321', buyerContact: '@mijoz', clientOrderId: 'owner-flow-1' }, buyer)).data;
  const url = `http://shop/api/order/${a.orderId}/receipt`;
  assert.equal((await worker.fetch(new Request(url, { headers: auth }), env)).status, 404);
  const bytes = [0xff, 0xd8, 0xff, 7, 8, 9];
  assert.equal((await worker.fetch(new Request(url, { method: 'POST', body: new Uint8Array(bytes) }), env)).status, 200);
  assert.equal((await worker.fetch(new Request(url), env)).status, 401);
  const shown = await worker.fetch(new Request(url, { headers: auth }), env);
  assert.deepEqual([...new Uint8Array(await shown.arrayBuffer())], bytes);
  const row = (await call('GET', '/api/admin/orders', null, auth)).data.orders[0];
  assert.deepEqual([row.has_receipt, row.auto], [1, false]);

  const done = await call('POST', `/api/order/${a.orderId}/approve`, { manual: true, delivery: 'KOD-123 yuborildi' }, auth);
  assert.deepEqual([done.data.order.status, done.data.order.has_receipt], ['completed', 1]);
  assert.deepEqual((await call('GET', '/api/me', null, buyer)).data.orders[0].codes, ['KOD-123 yuborildi']);
  const told = s.calls.filter((c) => c.key.endsWith('/sendMessage') && c.body.chat_id === '4242');
  assert.equal(told.length, 1);
  assert.match(told[0].body.text, /yetkazildi[\s\S]*KOD-123/);

  const saved = await call('POST', '/api/prices', { pin: '', prices: { 'ml-86': { price: 25000, cost: 16000 } } }, auth);
  assert.equal(saved.data.prices['ml-86'].price, 25000);
  assert.equal((await call('POST', '/api/prices', { pin: '', prices: {} })).status, 401);
});

test('do‘kon nomi/ikonkasi va narx eslatmasi: obuna, jadval, o‘chirish', async (t) => {
  const { s, env, call, auth } = await setup(t, { BOT_TOKEN: '1:TEST', ADMIN_IDS: '777:owner' });
  assert.equal((await call('GET', '/api/brand')).data.brand.name, 'UC Shop');
  assert.equal((await call('POST', '/api/admin/brand', { name: 'X' })).status, 401);
  assert.equal((await call('POST', '/api/admin/brand', { name: 'X', icon: 'data:text/html;base64,AAAA' }, auth)).status, 422);
  const icon = 'data:image/png;base64,' + 'A'.repeat(20000);
  assert.equal((await call('POST', '/api/admin/brand', { name: 'Ali Store', icon }, auth)).status, 200);
  assert.equal((await call('POST', '/api/admin/brand', { name: 'Ali Store' }, auth)).data.brand.icon, icon);

  const secret = createHash('sha256').update('webhook:1:TEST').digest('hex');
  const hook = (body) => call('POST', '/api/telegram/webhook', body, { 'x-telegram-bot-api-secret-token': secret });
  const say = (id, text) => hook({ message: { text, chat: { id, type: 'private' }, from: { id } } });
  for (let i = 0; i < 20; i++) await say(1000 + i, '/start');
  await say(1000, '/stop');
  await hook({ callback_query: { id: 'q', data: 'unsub', from: { id: 1001 } } });
  await say(1001, 'salom');
  const state = await call('POST', '/api/admin/reminder', {}, auth);
  assert.deepEqual([state.data.subscribers, state.data.reminder.enabled], [18, false]);

  const sentTo = () => s.calls.filter((c) => c.key.endsWith('/sendMessage') && /Sotib olish/.test(JSON.stringify(c.body))).map((c) => String(c.body.chat_id));
  const tick = () => worker.scheduled({}, env);
  await tick();
  assert.equal(sentTo().length, 0, 'yoqilmaguncha yuborilmaydi');
  assert.equal((await call('POST', '/api/admin/reminder', { action: 'save', enabled: true, everyDays: 0, hour: 11, text: 'a' }, auth)).status, 422);
  await call('POST', '/api/admin/reminder', { action: 'test', text: 'Sinov' }, auth);
  assert.deepEqual(sentTo(), ['777']);

  s.calls.length = 0;
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2027, 0, 10, 6, 30) }); // Toshkentda 11:30
  const login = await call('POST', '/api/admin/session', { pin: '4821' });
  const owner = { authorization: 'Bearer ' + login.data.token };
  await call('POST', '/api/admin/reminder', { action: 'save', enabled: true, everyDays: 3, hour: 11, text: 'Narxlar' }, owner);
  await tick();
  await tick();
  await tick();
  assert.equal(sentTo().length, 18);
  assert.equal(new Set(sentTo()).size, 18);
  assert.match(s.calls.find((c) => c.key.endsWith('/sendMessage')).body.text, /Ali Store[\s\S]*Narxlar[\s\S]*60 UC — 13/);
  t.mock.timers.setTime(Date.UTC(2027, 0, 12, 6, 30));
  await tick();
  assert.equal(sentTo().length, 18, '3 kun o‘tmaguncha takrorlanmaydi');
  t.mock.timers.setTime(Date.UTC(2027, 0, 13, 6, 30));
  await tick();
  assert.equal(sentTo().length, 33);
});

test('Telegram Stars: username shart, miqdor supplierga ketadi, eski narxlar bazasida ham chiqadi', async (t) => {
  const { s, env, call, order, admin } = await setup(t);
  await env.DB.prepare("INSERT INTO shop_kv (k, v, at) VALUES ('prices', ?, 0)").bind(JSON.stringify({ prices: { 'pubg-60': { price: 14000, cost: 9600 } }, updatedAt: 'x' })).run();
  const prices = (await call('GET', '/api/prices')).data.prices;
  assert.deepEqual([prices['pubg-60'].price, prices['st-100'].price], [14000, 25000]);
  const stars = { game: 'stars', packageId: 'st-100', playerId: '', telegramUsername: '' };
  assert.equal((await order(stars)).status, 422);
  const a = await order({ ...stars, telegramUsername: '@mijoz_stars' });
  assert.equal(a.status, 201);
  const b = await admin(a.data.orderId, 'approve');
  assert.equal(b.data.order.status, 'processing');
  const sent = s.calls.find((c) => c.key === 'POST /orders').body;
  assert.deepEqual([sent.kind, sent.product_key, sent.params], ['telegram-stars', 'telegram-stars', { telegram_username: 'mijoz_stars', quantity: 100 }]);
});

test('Xavfsizlik: tannarx yashirin, chiqish sessiyani o‘chiradi, PIN va narx chegaralari', async (t) => {
  const { call } = await setup(t);
  const open = (await call('GET', '/api/prices')).data.prices['pubg-60'];
  assert.deepEqual(Object.keys(open), ['price']);
  const token = (await call('POST', '/api/admin/session', { pin: '4821' })).data.token;
  const headers = { authorization: 'Bearer ' + token };
  assert.equal((await call('GET', '/api/prices', null, headers)).data.prices['pubg-60'].cost, 9600);
  assert.equal((await call('POST', '/api/prices', { prices: { 'pubg-60': { price: '1e999', cost: 1 } } }, headers)).status, 400);
  assert.equal((await call('POST', '/api/prices', { prices: { 'pubg-60': { price: 14000 } } }, headers)).data.prices['pubg-60'].cost, 9600);
  await call('POST', '/api/admin/logout', {}, headers);
  assert.equal((await call('GET', '/api/admin/orders', null, headers)).status, 401);
  let last;
  for (let i = 0; i < 31; i++) last = await call('POST', '/api/admin/session', { pin: '0000' }, { 'cf-connecting-ip': '10.0.0.' + i });
  assert.equal(last.status, 429);
});

test('/api/prices avvalgi formatda', async (t) => {
  const { call } = await setup(t);
  const a = (await call('GET', '/api/prices')).data;
  assert.equal(a.count, 30);
  assert.deepEqual(a.prices['pubg-60'], { price: 13000 }); // tannarx mijozga berilmaydi
  const b = await call('POST', '/api/prices', { pin: '4821', prices: { 'pubg-60': { price: 14000, cost: 9900 } } });
  assert.equal(b.data.prices['pubg-60'].price, 14000);
  assert.ok(b.data.updatedAt);
});
