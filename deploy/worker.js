/**
 * UC Shop worker: statik sayt + /api/prices + buyurtmalar (Bulk Epin).
 *
 * Secretlar:  BULKEPIN_KEY, PRICES_PIN
 * Telegram:   BOT_TOKEN (secret), ADMIN_IDS="111111:owner,222222:viewer" (Telegram ID lar)
 * Binding:    DB (D1), ASSETS (statik fayllar)
 * Ixtiyoriy:  AUTO_FULFILL="1"  — buyurtma admin tasdig'isiz darhol supplierga ketadi.
 *                                 Chek tekshirilmaguncha YOQMANG: balansni istalgan odam sarflay oladi.
 *             BULKEPIN_BASE     — faqat mock sinov uchun.
 */

const SUPPLIER_BASE = 'https://bulkepin.com/api/public/v1';
const TIMEOUT_MS = 8000;
const RETRY_DELAYS_MS = [500, 1500];
const CATALOG_TTL_MS = 10 * 60 * 1000;
const REFRESH_EVERY_MS = 5000;
const SESSION_MS = 8 * 60 * 60 * 1000;
const MAX_BODY = 4096;
const MAX_RECEIPT = 700000;
const LOW_BALANCE_USD = 20;
const DEFAULT_SETTINGS = { rate: 12500, margin: 18 };
const SAFE = /^[A-Za-z0-9_@.-]{1,64}$/;
const NUMERIC_ID = /^\d{5,14}$/;

/**
 * kind: supplierdagi mahsulot turi. null — hali qo'lda bajariladi.
 * regions[0] — standart region.
 */
const GAMES = {
  pubg: {
    kind: 'topups', regions: ['GLOBAL', 'KR', 'VN'], player: NUMERIC_ID,
    packages: { 'pubg-60': '60 UC', 'pubg-325': '325 UC', 'pubg-660': '660 UC', 'pubg-1800': '1800 UC', 'pubg-3850': '3850 UC', 'pubg-8100': '8100 UC' }
  },
  ff: {
    kind: 'topups', regions: ['CIS', 'GLOBAL', 'ID'], player: NUMERIC_ID,
    packages: { 'ff-115': '115 olmos', 'ff-310': '310 olmos', 'ff-620': '620 olmos', 'ff-1240': '1240 olmos' }
  },
  premium: {
    kind: 'telegram-premium', regions: [''],
    packages: { 'tg-3': '3 oy', 'tg-6': '6 oy', 'tg-12': '12 oy' }
  },
  stars: {
    kind: 'telegram-stars', regions: [''],
    packages: { 'st-50': '50 Stars', 'st-100': '100 Stars', 'st-250': '250 Stars', 'st-500': '500 Stars', 'st-1000': '1000 Stars', 'st-2500': '2500 Stars' }
  },
  steam: {
    kind: 'giftcards', regions: [''],
    packages: { 'steam-5': '$5', 'steam-10': '$10', 'steam-20': '$20', 'steam-50': '$50' }
  },
  ml: {
    kind: null, regions: [''], player: SAFE,
    packages: { 'ml-86': '86 olmos', 'ml-172': '172 olmos', 'ml-257': '257 olmos', 'ml-706': '706 olmos' }
  },
  roblox: {
    kind: null, regions: [''], player: SAFE,
    packages: { 'rbx-400': '400 Robux', 'rbx-800': '800 Robux', 'rbx-1700': '1700 Robux' }
  }
};

/** Bazada narx bo'lmagandagi boshlang'ich qiymat: saytdagi 2026-12-04 holati. */
const SEED_PRICES = {
  'pubg-60': [13000, 9600], 'pubg-325': [60000, 44000], 'pubg-660': [115000, 84000],
  'pubg-1800': [285000, 208000], 'pubg-3850': [590000, 432000], 'pubg-8100': [1190000, 872000],
  'tg-3': [175000, 123000], 'tg-6': [235000, 166000], 'tg-12': [425000, 300000],
  'ff-115': [15000, 11000], 'ff-310': [39000, 28400], 'ff-620': [76000, 55500], 'ff-1240': [149000, 109000],
  'st-50': [13000, 9500], 'st-100': [25000, 19000], 'st-250': [62000, 47000], 'st-500': [122000, 94000], 'st-1000': [240000, 187000], 'st-2500': [595000, 465000],
  'steam-5': [79000, 58000], 'steam-10': [152000, 111000], 'steam-20': [298000, 218000], 'steam-50': [735000, 538000],
  'ml-86': [22000, 16000], 'ml-172': [43000, 31400], 'ml-257': [64000, 46800], 'ml-706': [168000, 123000],
  'rbx-400': [59000, 43000], 'rbx-800': [115000, 84000], 'rbx-1700': [235000, 172000]
};

/* ============================================================
   Umumiy yordamchilar
   ============================================================ */

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || 'error';
  }
}

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isoNow = () => new Date().toISOString();
const clean = (v) => (v == null ? '' : String(v).trim());

async function readBody(request, max = MAX_BODY) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > max) throw new HttpError(413, 'So‘rov juda katta.', 'too_large');
  try {
    const body = JSON.parse(text || '{}');
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch (e) { /* pastda umumiy xato */ }
  throw new HttpError(400, 'So‘rov formati noto‘g‘ri.', 'bad_json');
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Taxmin qilib bo'lmaydigan raqam: buyurtmani (va Steam kodini) faqat egasi ko'radi. */
function randomId(length) {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 ta belgi
  return [...crypto.getRandomValues(new Uint8Array(length))].map((b) => alphabet[b & 31]).join('');
}

/* ============================================================
   D1
   ============================================================ */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, client_order_id TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    game TEXT NOT NULL, package_id TEXT NOT NULL, package_name TEXT NOT NULL,
    player_id TEXT, region TEXT, telegram_username TEXT, buyer_contact TEXT, tg_user_id TEXT,
    amount_som INTEGER NOT NULL, cost_usd REAL,
    supplier_order_id TEXT, supplier_status TEXT, status TEXT NOT NULL,
    error_code TEXT, error_message TEXT, attempts INTEGER NOT NULL DEFAULT 0, codes TEXT)`,
  `CREATE TABLE IF NOT EXISTS order_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, at TEXT NOT NULL,
    from_status TEXT, to_status TEXT, note TEXT)`,
  'CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)',
  'CREATE INDEX IF NOT EXISTS idx_orders_tg_user ON orders(tg_user_id)',
  'CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id)',
  'CREATE TABLE IF NOT EXISTS receipts (order_id TEXT PRIMARY KEY, image BLOB NOT NULL, at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS bot_users (tg_id TEXT PRIMARY KEY, active INTEGER NOT NULL DEFAULT 1, joined_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS shop_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS shop_limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS shop_sessions (token_hash TEXT PRIMARY KEY, role TEXT NOT NULL, expires_at INTEGER NOT NULL)'
];

const schemaReady = new WeakMap();
function ensureSchema(env) {
  if (!schemaReady.has(env.DB)) {
    const run = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
    run.catch(() => schemaReady.delete(env.DB));
    schemaReady.set(env.DB, run);
  }
  return schemaReady.get(env.DB);
}

async function kvGet(env, key, maxAgeMs) {
  const row = await env.DB.prepare('SELECT v, at FROM shop_kv WHERE k = ?').bind(key).first();
  if (!row || (maxAgeMs && Date.now() - row.at > maxAgeMs)) return null;
  return JSON.parse(row.v);
}

function kvSet(env, key, value) {
  return env.DB.prepare('INSERT INTO shop_kv (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at')
    .bind(key, JSON.stringify(value), Date.now()).run();
}

const clientIp = (request) => request.headers.get('cf-connecting-ip') || 'local';

/** Oynadagi urinishlar sonini oshiradi; limitdan oshsa 429. */
async function limit(env, key, max, windowMs, message) {
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO shop_limits (k, n, reset_at) VALUES (?1, 1, ?2)
     ON CONFLICT(k) DO UPDATE SET
       n = CASE WHEN reset_at <= ?3 THEN 1 ELSE n + 1 END,
       reset_at = CASE WHEN reset_at <= ?3 THEN ?2 ELSE reset_at END
     RETURNING n`
  ).bind(key, now + windowMs, now).first();
  if (row.n > max) throw new HttpError(429, message, 'rate_limited');
}

/* ============================================================
   PIN va owner sessiyasi
   ============================================================ */

/** Noto'g'ri PIN bir IP dan 15 daqiqada 5 martadan ko'p sinalmaydi. */
async function checkPin(request, env, pin) {
  const key = 'pin:' + clientIp(request);
  // ko‘p IP dan tanlab ko‘rishga qarshi. Egasi bunda ham Telegramdagi 🔐 orqali kiradi.
  await limit(env, 'pin:all', 30, 3600000, 'Juda ko‘p urinish. Bir soatdan keyin urinib ko‘ring.');
  await limit(env, key, 5, 15 * 60 * 1000, 'Juda ko‘p urinish. 15 daqiqadan keyin qayta urinib ko‘ring.');
  const ok = !!env.PRICES_PIN && (await sha256(clean(pin))) === (await sha256(clean(env.PRICES_PIN)));
  if (!ok) throw new HttpError(401, 'PIN noto‘g‘ri.', 'bad_pin');
  await env.DB.prepare('DELETE FROM shop_limits WHERE k = ?').bind(key).run();
}

async function createSession(request, env) {
  const { pin } = await readBody(request);
  await checkPin(request, env, pin);
  return json({ ok: true, token: await newSession(env, 'owner') });
}

async function endSession(request, env) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  await env.DB.prepare('DELETE FROM shop_sessions WHERE token_hash = ?').bind(await sha256(token)).run();
  return json({ ok: true });
}

async function newSession(env, role) {
  const token = randomId(40);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM shop_sessions WHERE expires_at < ?').bind(now),
    env.DB.prepare('INSERT INTO shop_sessions (token_hash, role, expires_at) VALUES (?, ?, ?)').bind(await sha256(token), role, now + SESSION_MS)
  ]);
  return token;
}

async function hmac(key, text) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(text)));
}

/** Telegram ID -> rol. Ro'yxat faqat serverda: ID ni bilish kirish uchun yetarli emas. */
const adminRoles = (env) => new Map(clean(env.ADMIN_IDS).split(',').map((x) => x.trim().split(':'))
  .filter(([id, role]) => /^\d+$/.test(id) && ['owner', 'viewer'].includes(role)));

/** Mini App ma'lumotini bot tokeni bilan tekshiradi (core.telegram.org/bots/webapps). */
async function telegramUser(env, initData, maxAgeSec) {
  const data = new URLSearchParams(clean(initData));
  const hash = data.get('hash');
  data.delete('hash');
  const token = clean(env.BOT_TOKEN);
  if (!token || !hash) return null;
  const text = [...data].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const sign = await hmac(await hmac(new TextEncoder().encode('WebAppData'), token), text);
  const hex = [...sign].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (hash !== hex || !(Date.now() / 1000 - Number(data.get('auth_date')) < maxAgeSec)) return null;
  const user = JSON.parse(data.get('user') || 'null');
  return user && user.id ? user : null;
}

async function telegramAuth(request, env) {
  const { initData } = await readBody(request);
  const user = await telegramUser(env, initData, 3600);
  if (!user) throw new HttpError(401, 'Telegram orqali qayta oching.', 'bad_telegram');
  const role = adminRoles(env).get(String(user.id)) || null;
  if (user.allows_write_to_pm) await addSubscriber(env, user.id);
  return json({ ok: true, role, token: role ? await newSession(env, role) : null });
}

/** Mijoz akkaunti: faqat o'z buyurtmalari. */
const customer = (request, env) => telegramUser(env, request.headers.get('x-telegram-init'), 86400);

async function myOrders(request, env) {
  const user = await customer(request, env);
  if (!user) throw new HttpError(401, 'Telegram orqali qayta oching.', 'bad_telegram');
  const { results } = await env.DB.prepare('SELECT * FROM orders WHERE tg_user_id = ? ORDER BY created_at DESC LIMIT 50')
    .bind(String(user.id)).all();
  return json({
    ok: true,
    orders: results.map((o) => ({
      ...publicView(o), game: o.game, packageId: o.package_id, packageName: o.package_name,
      account: o.player_id || o.telegram_username || '', createdAt: o.created_at
    }))
  });
}

/** Bot API. Xato bo'lsa null: Telegram ishlamasa ham buyurtma davom etadi. */
async function telegram(env, method, body) {
  const form = body instanceof FormData;
  try {
    const res = await fetch(`${env.TELEGRAM_BASE || 'https://api.telegram.org'}/bot${clean(env.BOT_TOKEN)}/${method}`, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: form ? {} : { 'content-type': 'application/json' },
      body: form ? body : JSON.stringify(body)
    });
    const data = await res.json();
    if (data.ok) return data;
    console.warn('telegram', method, data.description);
    if (data.error_code === 403 && !form && body.chat_id) await setSubscribed(env, body.chat_id, false);
  } catch (e) { console.warn('telegram', method, e.name); }
  return null;
}

const ownerIds = (env) => (env.BOT_TOKEN ? [...adminRoles(env)].filter(([, role]) => role === 'owner').map(([id]) => id) : []);

const webhookSecret = (env) => sha256('webhook:' + env.BOT_TOKEN);

/** Botni shu saytga ulaydi: xabarlar, pastdagi "Menyu" tugmasi, /start. */
async function setupBot(request, env) {
  if (!env.BOT_TOKEN) throw new HttpError(409, 'BOT_TOKEN serverda o‘rnatilmagan.', 'no_bot');
  const site = new URL('/', request.url).href;
  const steps = [
    await telegram(env, 'setWebhook', { url: site + 'api/telegram/webhook', secret_token: await webhookSecret(env), allowed_updates: ['message', 'callback_query'] }),
    await telegram(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Menyu', web_app: { url: site } } }),
    await telegram(env, 'setMyCommands', { commands: [{ command: 'start', description: 'Menyuni ochish' }, { command: 'id', description: 'Telegram ID raqamim' }, { command: 'stop', description: 'Eslatmalarni o‘chirish' }] })
  ];
  if (steps.includes(null)) throw new HttpError(502, 'Telegram qabul qilmadi. BOT_TOKEN’ni tekshiring.', 'telegram');
  return json({ ok: true });
}

function orderText(o) {
  return [
    `🧾 Buyurtma #${o.id}`,
    `${o.game.toUpperCase()} · ${o.package_name}`,
    `💰 ${o.amount_som.toLocaleString('ru-RU')} so‘m`,
    `Hisob: ${o.player_id || o.telegram_username || '—'}${o.region ? ' · ' + o.region : ''}`,
    `Aloqa: ${o.buyer_contact}`,
    o.error_code ? `🔴 ${o.error_message || o.error_code}` : ''
  ].filter(Boolean).join('\n');
}

/** Chat tugmalari: avtomatik paket supplierga ketadi, qolganini admin o'zi yetkazadi. */
async function orderButtons(env, o) {
  const manual = { text: '✅ To‘lov bor, yetkazdim', callback_data: 'manual:' + o.id };
  const auto = await findLink(env, o.game, o.package_id, o.region);
  return { inline_keyboard: [
    ...(auto ? [[{ text: '✅ Qabul qilish', callback_data: 'approve:' + o.id }]] : []),
    ...(!auto || o.error_code ? [[manual]] : []),
    [{ text: '✖ Rad etish', callback_data: 'reject:' + o.id }]
  ] };
}

/** Chek bazada saqlanadi (admin panel) va ownerning chatiga ham boradi. */
async function receiveReceipt(request, env, order) {
  if (order.status !== 'pending') throw new HttpError(409, 'Bu buyurtma allaqachon ko‘rib chiqilgan.', 'state');
  await limit(env, 'receipt:' + order.id, 3, 3600000, 'Chek allaqachon yuborilgan.');
  if (Number(request.headers.get('content-length')) > MAX_RECEIPT) throw new HttpError(413, 'Rasm juda katta.', 'too_large');
  const image = new Uint8Array(await request.arrayBuffer());
  if (image.length > MAX_RECEIPT || image[0] !== 0xff || image[1] !== 0xd8) throw new HttpError(422, 'Chek rasmi noto‘g‘ri.', 'bad_image');
  // faqat yaroqli rasm hisoblanadi: noto‘g‘ri so‘rovlar umumiy chegarani yeb qo‘ymaydi
  await limit(env, 'receipt-ip:' + clientIp(request), 20, 3600000, 'Juda ko‘p chek yuborildi. Keyinroq urinib ko‘ring.');
  await limit(env, 'receipt-all', 150, 86400000, 'Bugungi cheklar chegarasi tugadi. Operatorga yozing.');
  await env.DB.prepare('INSERT INTO receipts (order_id, image, at) VALUES (?, ?, ?) ON CONFLICT(order_id) DO UPDATE SET image = excluded.image, at = excluded.at')
    .bind(order.id, image, isoNow()).run();
  const owners = ownerIds(env);
  const markup = JSON.stringify(await orderButtons(env, order));
  const sent = await Promise.all(owners.map((id) => {
    const form = new FormData();
    form.set('chat_id', id);
    form.set('caption', orderText(order));
    form.set('reply_markup', markup);
    form.set('photo', new Blob([image], { type: 'image/jpeg' }), 'chek.jpg');
    return telegram(env, 'sendPhoto', form);
  }));
  if (owners.length && !sent.some(Boolean)) throw new HttpError(502, 'Chek yuborilmadi, qayta urinilmoqda.', 'telegram');
  return json({ ok: true });
}

/** Faqat owner: chek rasmi. */
async function showReceipt(request, env, order) {
  await requireOwner(request, env);
  const row = await env.DB.prepare('SELECT image FROM receipts WHERE order_id = ?').bind(order.id).first();
  if (!row) throw new HttpError(404, 'Chek topilmadi.', 'not_found');
  return new Response(new Uint8Array(row.image), {
    headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
  });
}

/** Mijozga bot orqali natija. U botni ochmagan bo'lsa Telegram rad etadi, buyurtmaga ta'sir qilmaydi. */
async function notifyBuyer(env, order) {
  if (!env.BOT_TOKEN || !order.tg_user_id) return;
  const head = {
    processing: '✅ To‘lovingiz tasdiqlandi, buyurtma yetkazilmoqda.',
    completed: '🎉 Buyurtmangiz yetkazildi!',
    failed: '🔴 Buyurtmani yetkazib bo‘lmadi. Operator siz bilan bog‘lanadi.',
    rejected: '✖ To‘lov tasdiqlanmadi. Savol bo‘lsa, qo‘llab-quvvatlashga yozing.'
  }[order.status];
  if (!head) return;
  const codes = order.status === 'completed' && order.codes ? JSON.parse(order.codes) : [];
  await telegram(env, 'sendMessage', {
    chat_id: order.tg_user_id,
    text: [head, `#${order.id} · ${order.package_name}`, ...codes.map((c) => '🔑 ' + c)].join('\n')
  });
}

async function webhook(request, env) {
  if (!env.BOT_TOKEN || request.headers.get('x-telegram-bot-api-secret-token') !== await webhookSecret(env)) {
    throw new HttpError(401, 'Ruxsat yo‘q.', 'bad_webhook');
  }
  const update = await request.json();
  const query = update.callback_query;
  if (query && query.data === 'unsub') {
    await setSubscribed(env, query.from.id, false);
    await telegram(env, 'answerCallbackQuery', { callback_query_id: query.id, text: '🔕 Eslatmalar o‘chirildi. Qayta yoqish: /start', show_alert: true });
  } else if (query) await chatDecision(env, query);
  const message = update.message;
  if (message && message.chat.type === 'private') {
    const stop = message.text === '/stop';
    // faqat /start obunani qayta yoqadi: boshqa xabar o‘chirilganini bekor qilmaydi
    if (stop) await setSubscribed(env, message.from.id, false);
    else if (String(message.text).startsWith('/start')) await setSubscribed(env, message.from.id, true);
    await telegram(env, 'sendMessage', stop
      ? { chat_id: message.chat.id, text: '🔕 Eslatmalar o‘chirildi. Qayta yoqish uchun /start yuboring.' }
      : message.text === '/id'
      ? { chat_id: message.chat.id, text: `Sizning Telegram ID: ${message.from.id}` }
      : {
        chat_id: message.chat.id,
        text: 'Assalomu alaykum! 👋\nNarxlarni ko‘rish va buyurtma berish uchun menyuni oching.',
        reply_markup: { inline_keyboard: [[{ text: '🛒 Menyu', web_app: { url: new URL('/', request.url).href } }]] }
      });
  }
  return json({ ok: true });
}

/** Owner chek ostidagi tugmani bosdi */
async function chatDecision(env, query) {
  const answer = (text) => telegram(env, 'answerCallbackQuery', { callback_query_id: query.id, text });
  if (adminRoles(env).get(String(query.from.id)) !== 'owner') { await answer('⛔ Ruxsat yo‘q'); return; }
  const [action, id] = clean(query.data).split(':');
  let order = ['approve', 'manual', 'reject'].includes(action) && query.message ? await getOrder(env, id || '') : null;
  if (!order) { await answer('Buyurtma topilmadi'); return; }
  await answer('⏳ Bajarilmoqda…');
  let note = '';
  try {
    order = await runAction(env, order, action === 'reject' ? 'reject' : 'approve', { manual: action === 'manual' });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    order = await getOrder(env, id);
    note = e.code === 'loss' ? `\n⚠️ ${e.message} Baribir yuborish uchun admin paneldan tasdiqlang.` : '';
  }
  const result = { pending: '⏳ Kutilmoqda', processing: '🚚 Qabul qilindi, yetkazilmoqda', completed: '✅ Yetkazildi', failed: '🔴 Yetkazilmadi', rejected: '✖ Rad etildi' }[order.status];
  await telegram(env, 'editMessageCaption', {
    chat_id: query.message.chat.id, message_id: query.message.message_id,
    caption: `${orderText(order)}\n\n${result}${note}`,
    ...(canDecide(order) ? { reply_markup: await orderButtons(env, order) } : {})
  });
}

/** 'owner' | 'viewer' | null */
async function sessionRole(request, env) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (!token) return null;
  const row = await env.DB.prepare('SELECT role FROM shop_sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(await sha256(token), Date.now()).first();
  return row ? row.role : null;
}

const isOwner = async (request, env) => (await sessionRole(request, env)) === 'owner';

async function requireOwner(request, env) {
  if (!(await isOwner(request, env))) throw new HttpError(401, 'Owner sessiyasi kerak — PIN kiriting.', 'no_session');
}

/* ============================================================
   Do'kon nomi, ikonkasi va narx eslatmasi
   ============================================================ */

const DEFAULT_BRAND = { name: 'UC Shop', icon: '' };
const getBrand = async (env) => ({ ...DEFAULT_BRAND, ...(await kvGet(env, 'brand')) });

async function saveBrand(request, env) {
  const body = await readBody(request, 90000);
  const brand = await getBrand(env);
  const name = clean(body.name);
  if (!name || name.length > 30) throw new HttpError(422, 'Nom 1–30 belgidan iborat bo‘lsin.', 'bad_name');
  brand.name = name;
  if (body.icon !== undefined) {
    const icon = clean(body.icon);
    if (icon && (icon.length > 80000 || !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(icon))) {
      throw new HttpError(422, 'Ikonka rasmi noto‘g‘ri yoki juda katta.', 'bad_icon');
    }
    brand.icon = icon;
  }
  await kvSet(env, 'brand', brand);
  return json({ ok: true, brand });
}

/** Birinchi marta ko‘rilgan foydalanuvchi qo‘shiladi; o‘chirib qo‘ygan bo‘lsa shundayligicha qoladi */
const addSubscriber = (env, id) => env.DB.prepare('INSERT INTO bot_users (tg_id, active, joined_at) VALUES (?, 1, ?) ON CONFLICT(tg_id) DO NOTHING')
  .bind(String(id), isoNow()).run();

const setSubscribed = (env, id, on) => env.DB.prepare('INSERT INTO bot_users (tg_id, active, joined_at) VALUES (?, ?, ?) ON CONFLICT(tg_id) DO UPDATE SET active = excluded.active')
  .bind(String(id), on ? 1 : 0, isoNow()).run();

const DEFAULT_REMINDER = { enabled: false, everyDays: 3, hour: 11, text: '🔥 Bugungi narxlarimiz. Kerakli paketni menyudan buyurtma qiling!', site: '', lastRunAt: 0, queue: null, last: null };
const getReminder = async (env) => ({ ...DEFAULT_REMINDER, ...(await kvGet(env, 'reminder')) });
const GAME_TITLES = { pubg: 'PUBG Mobile UC', ff: 'Free Fire', premium: 'Telegram Premium', stars: 'Telegram Stars', steam: 'Steam Wallet', ml: 'Mobile Legends', roblox: 'Roblox' };
/** Bir daqiqada shuncha xabar: Worker so‘rov limitidan va Telegram tezligidan oshmaydi */
const BATCH = 15;

async function reminderMessage(env, site, text) {
  const [{ prices }, brand] = [await getPrices(env), await getBrand(env)];
  const blocks = Object.entries(GAMES).map(([id, game]) => [
    '▫️ ' + GAME_TITLES[id],
    ...Object.entries(game.packages).filter(([p]) => prices[p]).map(([p, name]) => `${name} — ${prices[p].price.toLocaleString('ru-RU')} so‘m`)
  ].join('\n'));
  return {
    text: [brand.name, text, ...blocks].join('\n\n'),
    reply_markup: { inline_keyboard: [
      [{ text: '🛒 Sotib olish', web_app: { url: site } }],
      [{ text: '🔕 Eslatmani o‘chirish', callback_data: 'unsub' }]
    ] }
  };
}

const startQueue = () => ({ cursor: '', sent: 0, failed: 0 });

/** O‘zbekiston vaqti (UTC+5) bo‘yicha tanlangan soatdan boshlab 3 soatlik oyna */
function reminderDue(cfg, now) {
  const hour = new Date(now + 5 * 3600000).getUTCHours();
  return cfg.enabled && hour >= cfg.hour && hour < cfg.hour + 3 && now - cfg.lastRunAt >= cfg.everyDays * 86400000 - 4 * 3600000;
}

async function runReminder(env, now = Date.now()) {
  if (!env.BOT_TOKEN) return;
  const cfg = await getReminder(env);
  if (!cfg.site) return;
  if (!cfg.queue && reminderDue(cfg, now)) Object.assign(cfg, { queue: startQueue(), lastRunAt: now });
  if (!cfg.queue) return;
  const { results } = await env.DB.prepare('SELECT tg_id FROM bot_users WHERE active = 1 AND tg_id > ? ORDER BY tg_id LIMIT ?')
    .bind(cfg.queue.cursor, BATCH).all();
  const queue = cfg.queue;
  if (results.length) queue.cursor = results[results.length - 1].tg_id;
  // kursor yuborishdan oldin saqlanadi: uzilib qolsa ham bir odamga ikki marta bormaydi
  await kvSet(env, 'reminder', cfg);
  const message = results.length ? await reminderMessage(env, cfg.site, cfg.text) : null;
  for (const user of results) {
    if (await telegram(env, 'sendMessage', { chat_id: user.tg_id, ...message })) queue.sent++;
    else queue.failed++;
  }
  const latest = await getReminder(env); // egasi shu orada sozlamani o‘zgartirgan bo‘lishi mumkin
  if (!latest.queue) return;
  latest.queue = results.length < BATCH ? null : queue;
  latest.last = { at: new Date(now).toISOString(), sent: queue.sent, failed: queue.failed };
  await kvSet(env, 'reminder', latest);
}

async function reminderState(env, cfg) {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM bot_users WHERE active = 1').first();
  const { enabled, everyDays, hour, text, last, queue } = cfg;
  return json({ ok: true, reminder: { enabled, everyDays, hour, text, last, sending: !!queue }, subscribers: row.n });
}

/** action: yo‘q — holat, 'save', 'test' (faqat egalarga), 'now' (hammaga) */
async function adminReminder(request, env) {
  const body = await readBody(request);
  const cfg = await getReminder(env);
  if (!body.action) return reminderState(env, cfg);
  if (!env.BOT_TOKEN) throw new HttpError(409, 'BOT_TOKEN serverda o‘rnatilmagan.', 'no_bot');
  cfg.site = new URL('/', request.url).href;
  if (body.action === 'save') {
    const everyDays = Number(body.everyDays);
    const hour = Number(body.hour);
    const text = clean(body.text);
    if (!Number.isInteger(everyDays) || everyDays < 1 || everyDays > 30 || !Number.isInteger(hour) || hour < 8 || hour > 20) {
      throw new HttpError(422, 'Kun 1–30, soat 8–20 oralig‘ida bo‘lsin.', 'bad_schedule');
    }
    if (!text || text.length > 500) throw new HttpError(422, 'Xabar matni 1–500 belgi bo‘lsin.', 'bad_text');
    Object.assign(cfg, { enabled: body.enabled === true, everyDays, hour, text });
    if (!cfg.enabled) cfg.queue = null;
  } else if (body.action === 'test') {
    const message = await reminderMessage(env, cfg.site, clean(body.text).slice(0, 500) || cfg.text);
    const sent = await Promise.all(ownerIds(env).map((id) => telegram(env, 'sendMessage', { chat_id: id, ...message })));
    if (!sent.some(Boolean)) throw new HttpError(502, 'Sinov xabari bormadi. Botga /start yuborganingizni tekshiring.', 'telegram');
    return reminderState(env, cfg);
  } else if (body.action === 'now') {
    if (cfg.queue) throw new HttpError(409, 'Xabar hozir yuborilmoqda.', 'busy');
    await limit(env, 'reminder-now', 1, 3600000, 'Hammaga soatiga bir marta yuborish mumkin.');
    Object.assign(cfg, { queue: startQueue(), lastRunAt: Date.now() });
  } else {
    throw new HttpError(400, 'Noma’lum amal.', 'bad_action');
  }
  await kvSet(env, 'reminder', cfg);
  return reminderState(env, cfg);
}

/* ============================================================
   /api/prices
   ============================================================ */

async function getPrices(env) {
  const saved = await kvGet(env, 'prices');
  const prices = {};
  for (const [id, [price, cost]] of Object.entries(SEED_PRICES)) prices[id] = { price, cost };
  // keyin qo‘shilgan paketlar saqlangan narxlarda bo‘lmaydi: ular boshlang‘ich narx bilan chiqadi
  return { prices: { ...prices, ...(saved && saved.prices) }, updatedAt: saved ? saved.updatedAt : null };
}

async function handlePrices(request, env) {
  let admin = !!(await sessionRole(request, env));
  if (request.method === 'POST') {
    const body = await readBody(request);
    if (!(await isOwner(request, env))) await checkPin(request, env, body.pin);
    const { prices } = await getPrices(env);
    for (const [id, v] of Object.entries(body.prices || {})) {
      const price = Math.round(Number(v && v.price));
      const cost = v && v.cost === undefined && prices[id] ? prices[id].cost : Math.round(Number(v && v.cost));
      const ok = (n) => Number.isFinite(n) && n <= 1e9;
      if (!Object.hasOwn(SEED_PRICES, id) || !ok(price) || !(price > 0) || !ok(cost) || !(cost >= 0)) throw new HttpError(400, `Narx noto‘g‘ri: ${clean(id).slice(0, 40)}`, 'bad_price');
      prices[id] = { price, cost };
    }
    await kvSet(env, 'prices', { prices, updatedAt: isoNow() });
  } else if (request.method !== 'GET') {
    throw new HttpError(405, 'Bu amal qo‘llanmaydi.', 'method');
  }
  const current = await getPrices(env);
  if (!admin) for (const id of Object.keys(current.prices)) current.prices[id] = { price: current.prices[id].price };
  return json({ ...current, count: Object.keys(current.prices).length });
}

/* ============================================================
   Supplier mijozi
   ============================================================ */

class SupplierError extends Error {
  /** unsure=true: so'rov supplierga yetib borgan bo'lishi mumkin, natijasi noma'lum. */
  constructor(status, code, message, unsure) {
    super(message);
    this.status = status;
    this.code = code;
    this.unsure = !!unsure;
  }
}

async function supplier(env, method, path, body) {
  if (!env.BULKEPIN_KEY) throw new SupplierError(401, 'no_key', 'BULKEPIN_KEY o‘rnatilmagan');
  const pausedUntil = await kvGet(env, 'supplier-pause');
  if (pausedUntil > Date.now()) throw new SupplierError(429, 'rate_limited', 'Supplier limiti: kutilmoqda');

  let unsure = false;
  for (let attempt = 0; ; attempt++) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    let error;
    try {
      const res = await fetch((env.BULKEPIN_BASE || SUPPLIER_BASE) + path, {
        method,
        signal: abort.signal,
        headers: { authorization: `Bearer ${env.BULKEPIN_KEY}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch (e) { /* JSON emas */ }
      if (res.ok && data && data.ok !== false) return data;

      const message = String((data && data.error) || `HTTP ${res.status}`).slice(0, 300);
      if (res.status === 429) {
        const wait = Number(res.headers.get('retry-after')) || Number(data && data.retry_after_seconds) || 60;
        await kvSet(env, 'supplier-pause', Date.now() + wait * 1000);
      }
      const badSuccess = res.ok && !data; // 2xx, lekin javobni o'qib bo'lmadi
      unsure = unsure || res.status >= 500 || badSuccess;
      error = new SupplierError(badSuccess ? 502 : res.status, String((data && data.code) || `http_${res.status}`), message, unsure);
    } catch (e) {
      unsure = true;
      error = new SupplierError(0, abort.signal.aborted ? 'timeout' : 'network', 'Supplier javob bermadi', true);
    } finally {
      clearTimeout(timer);
    }
    const retryable = error.status === 0 || error.status >= 500;
    if (!retryable || attempt >= RETRY_DELAYS_MS.length) throw error;
    await sleep(RETRY_DELAYS_MS[attempt]);
  }
}

/** Keshlangan o'qish (katalog, balans). */
async function cached(env, path, ttl) {
  const key = 'cache:' + path;
  const hit = await kvGet(env, key, ttl);
  if (hit) return hit;
  const data = await supplier(env, 'GET', path);
  await kvSet(env, key, data);
  return data;
}

const offersPath = (kind, product) =>
  `/offers?kind=${kind}` + (product ? `&id=${encodeURIComponent(product)}` : '');

/** Hujjatda taklif ID maydoni nomi ko'rsatilmagan, shuning uchun mumkin bo'lganlari ko'riladi. */
function normalizeOffer(o) {
  const months = Number(o.months || o.duration_months || o.duration) || null;
  return {
    id: clean(o.offer_id ?? o.card_id ?? o.id ?? months),
    name: clean(o.name ?? o.title ?? o.label ?? (months ? `${months} oy` : '')),
    months,
    usd: Number.isFinite(o.price_usd) ? o.price_usd : null,
    fields: (o.ui && o.ui.fields) || o.fields || null
  };
}

/* ============================================================
   Paket <-> supplier bog'lanishi
   ============================================================ */

const mapKey = (packageId, region) => (region ? `${packageId}:${region}` : packageId);

/** { kind, product, offer } yoki null (qo'lda bajariladi). */
async function findLink(env, game, packageId, region, loaded) {
  const kind = GAMES[game].kind;
  if (!kind || !env.BULKEPIN_KEY) return null; // supplier ulanmagan: hammasi qo'lda
  if (isTelegram(kind)) return { kind, product: kind, offer: packageId.slice(3) };
  const map = loaded || (await kvGet(env, 'map')) || {};
  const link = map[mapKey(packageId, region)];
  return link ? { kind, ...link } : null;
}

/** Premium va Stars: katalog ID’si yo‘q, oluvchi username orqali aniqlanadi */
const isTelegram = (kind) => String(kind).startsWith('telegram-');

function matchOffer(link, data) {
  if (link.kind === 'telegram-stars') {
    // Stars uchun takliflar ro‘yxati emas, bitta yulduz narxi keladi
    const each = data.price_per_star_usd;
    return { id: link.offer, usd: Number.isFinite(each) ? Math.round(each * Number(link.offer) * 100) / 100 : null, fields: null };
  }
  return (data.offers || []).map(normalizeOffer).find((o) =>
    link.kind === 'telegram-premium' ? String(o.months) === link.offer : o.id === link.offer);
}

function buildRequest(link, order, fields) {
  const request = { kind: link.kind, product_key: link.product, quantity: 1 };
  if (link.kind === 'telegram-premium') {
    request.params = { telegram_username: order.telegram_username.replace(/^@/, ''), months: Number(link.offer) };
  } else if (link.kind === 'telegram-stars') {
    request.params = { telegram_username: order.telegram_username.replace(/^@/, ''), quantity: Number(link.offer) };
  } else if (link.kind === 'giftcards') {
    request.params = { category_id: link.product, card_id: link.offer };
  } else {
    const values = {};
    for (const f of fields) {
      if (/player|account|user|uid|^id$/i.test(f.key)) values[f.key] = order.player_id;
      else if (f.required) throw new SupplierError(422, 'unsupported_field', `Qo‘shimcha maydon kerak: ${f.key}`);
    }
    request.params = { category_id: link.product, offer_id: link.offer, fields: values };
  }
  return request;
}

/** Taklif hali bormi, maydonlar to'g'rimi va narxi qancha. Pul yechmaydi. */
async function quoteOrder(env, link, order) {
  const data = await supplier(env, 'GET', offersPath(link.kind, isTelegram(link.kind) ? '' : link.product));
  const offer = matchOffer(link, data);
  if (!offer) throw new SupplierError(404, 'not_found', 'Taklif katalogda topilmadi');
  const fields = offer.fields || (data.ui && data.ui.fields) || data.fields || [];
  const request = buildRequest(link, order, fields);
  const { quote } = await supplier(env, 'POST', '/quote', request);
  return { request, usd: quote.total_usd, canPay: quote.can_pay !== false };
}

/* ============================================================
   Buyurtma hayoti: pending -> processing -> completed | failed
                    pending -> rejected
   ============================================================ */

const WITH_RECEIPT = 'SELECT o.*, EXISTS(SELECT 1 FROM receipts r WHERE r.order_id = o.id) AS has_receipt FROM orders o';
const getOrder = async (env, id) => {
  const order = await env.DB.prepare(WITH_RECEIPT + ' WHERE o.id = ?').bind(id).first();
  return order && { ...order, auto: !!(await findLink(env, order.game, order.package_id, order.region)) };
};

/**
 * Holatni faqat u kutilgan qiymatda bo'lsa o'zgartiradi.
 * Parallel so'rovlardan faqat bittasi true oladi.
 */
async function transition(env, order, to, patch = {}, note = '') {
  const set = { ...patch, status: to, updated_at: isoNow() };
  const cols = Object.keys(set);
  const res = await env.DB.prepare(`UPDATE orders SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND status = ?`)
    .bind(...cols.map((c) => set[c]), order.id, order.status).run();
  if (!res.meta.changes) return false;
  if (order.status !== to || note) {
    await env.DB.prepare('INSERT INTO order_events (order_id, at, from_status, to_status, note) VALUES (?, ?, ?, ?, ?)')
      .bind(order.id, set.updated_at, order.status, to, note).run();
  }
  const moved = order.status !== to;
  Object.assign(order, set);
  if (moved) await notifyBuyer(env, order);
  return true;
}

async function applySupplierOrder(env, order, so) {
  const to = so.status === 'completed' ? 'completed'
    : ['failed', 'cancelled', 'refunded'].includes(so.status) ? 'failed' : 'processing';
  const codes = to === 'completed' && Array.isArray(so.codes) && so.codes.length ? JSON.stringify(so.codes) : order.codes;
  const changed = await transition(env, order, to, {
    supplier_order_id: String(so.id),
    supplier_status: so.status,
    cost_usd: Number.isFinite(so.total_usd) ? so.total_usd : order.cost_usd,
    error_code: to === 'failed' ? `supplier_${so.status}` : null,
    error_message: to === 'failed' ? clean(so.error).slice(0, 300) || null : null,
    codes: codes ?? null
  }, to === order.status ? '' : `supplier: ${so.status}`);
  if (changed && to === 'failed') {
    for (const id of ownerIds(env)) await telegram(env, 'sendMessage', { chat_id: id, text: `🔴 Yetkazilmadi, mijozga pulni qaytaring yoki qo‘lda yetkazing.\n\n${orderText(order)}` });
  }
}

/** processing holatidagi buyurtmani supplierga yuboradi. Kalit doim bir xil: pul ikki marta yechilmaydi. */
async function sendToSupplier(env, order, request) {
  const unsureBefore = order.error_code === 'unsure';
  await env.DB.prepare('UPDATE orders SET attempts = attempts + 1 WHERE id = ?').bind(order.id).run();
  try {
    const data = await supplier(env, 'POST', '/orders', {
      ...request,
      title: `${order.game} ${order.package_name}`,
      idempotency_key: `shop-${order.id}`
    });
    await applySupplierOrder(env, order, data.order);
  } catch (e) {
    if (!(e instanceof SupplierError)) throw e;
    const patch = { error_code: e.code, error_message: e.message };
    if (e.unsure || unsureBefore) {
      // Buyurtma supplierda yaratilgan bo'lishi mumkin: bekor qilmaymiz, shu kalit bilan qayta so'raymiz.
      await transition(env, order, 'processing', { ...patch, error_code: 'unsure' }, `noaniq javob: ${e.code}`);
    } else if (e.status === 429) {
      await transition(env, order, 'processing', patch, 'supplier limiti');
    } else {
      // Aniq rad javobi, pul yechilmagan: admin hal qiladi.
      await transition(env, order, 'pending', patch, `supplier rad etdi: ${e.code}`);
    }
  }
}

/** "unsure" belgisi supplierdan aniq javob kelmaguncha o'chmaydi. */
const keepUnsure = (order, code, message) =>
  (order.error_code === 'unsure' ? {} : { error_code: code, error_message: message });

/** Admin qaror qabul qila oladigan holatlar. */
const canDecide = (o) => o.status === 'pending' || (o.status === 'processing' && o.error_code === 'unsure');

/** Tasdiqlangan buyurtmani bajarish. Bog'lanmagan paket qo'lda yetkazilgan deb belgilanadi. */
async function fulfil(env, order, opts = {}) {
  const link = await findLink(env, order.game, order.package_id, order.region);
  if (!link || opts.manual) {
    await transition(env, order, 'completed', {
      supplier_status: 'manual', error_code: null, error_message: null,
      codes: opts.delivery ? JSON.stringify([opts.delivery]) : order.codes ?? null
    }, 'qo‘lda yetkazildi');
    return;
  }
  const quote = opts.quote || await quoteOrder(env, link, order);
  if (!quote.canPay) throw new SupplierError(402, 'insufficient_balance', 'Supplier balansi yetarli emas');
  const { rate } = await getSettings(env);
  if (!opts.force && quote.usd * rate > order.amount_som) {
    throw new HttpError(409, `Optom narx sotuv narxidan yuqori: ${Math.round(quote.usd * rate)} so‘m.`, 'loss');
  }
  if (await transition(env, order, 'processing', { cost_usd: quote.usd, ...keepUnsure(order, null, null) }, 'tasdiqlandi')) {
    await sendToSupplier(env, order, quote.request);
  }
}

async function refreshOrder(env, order, force) {
  if (order.status !== 'processing') return order;
  if (!force && Date.now() - Date.parse(order.updated_at) < REFRESH_EVERY_MS) return order;
  // Parallel so'rovlardan faqat bittasi supplierga boradi.
  const claim = await env.DB.prepare('UPDATE orders SET updated_at = ? WHERE id = ? AND updated_at = ?')
    .bind(isoNow(), order.id, order.updated_at).run();
  if (!claim.meta.changes) return getOrder(env, order.id);
  try {
    if (order.supplier_order_id) {
      const data = await supplier(env, 'GET', '/orders/' + encodeURIComponent(order.supplier_order_id));
      await applySupplierOrder(env, order, data.order);
    } else {
      const link = await findLink(env, order.game, order.package_id, order.region);
      if (link) {
        const data = await supplier(env, 'GET', offersPath(link.kind, isTelegram(link.kind) ? '' : link.product));
        const offer = matchOffer(link, data);
        const fields = (offer && offer.fields) || (data.ui && data.ui.fields) || data.fields || [];
        await sendToSupplier(env, order, buildRequest(link, order, fields));
      }
    }
  } catch (e) {
    if (!(e instanceof SupplierError)) throw e; // supplier vaqtincha ishlamasa oxirgi holat qoladi
    console.warn('refresh', order.id, e.code);
  }
  return getOrder(env, order.id);
}

/* ---------- Ko'rinishlar ---------- */

function publicMessage(o) {
  if (o.status === 'completed') return 'Buyurtmangiz yetkazildi. Xaridingiz uchun rahmat!';
  if (o.status === 'failed') return 'Buyurtmani yetkazib bo‘lmadi. Qo‘llab-quvvatlash xizmatiga buyurtma raqamini yuboring.';
  if (o.status === 'rejected') return 'To‘lov tasdiqlanmadi. Qo‘llab-quvvatlash xizmatiga murojaat qiling.';
  if (o.status === 'processing') return 'To‘lov tasdiqlandi, buyurtma yetkazilmoqda.';
  if (o.error_code === 'insufficient_balance') return 'Bu mahsulot hozircha mavjud emas. Buyurtmangiz saqlandi, operator siz bilan bog‘lanadi.';
  return 'Buyurtma qabul qilindi. To‘lovingiz tekshirilmoqda.';
}

const publicView = (o) => ({
  ok: true, orderId: o.id, status: o.status, publicMessage: publicMessage(o),
  updatedAt: o.updated_at, amount: o.amount_som,
  codes: o.status === 'completed' && o.codes ? JSON.parse(o.codes) : []
});

/* ---------- POST /api/order ---------- */

function validateOrder(body) {
  const v = {};
  for (const k of ['game', 'packageId', 'playerId', 'region', 'telegramUsername', 'buyerContact', 'clientOrderId']) {
    v[k] = clean(body[k]);
    if (v[k] && !SAFE.test(v[k])) throw new HttpError(422, 'Maydonda ruxsat etilmagan belgi bor.', 'bad_' + k);
  }
  const game = Object.hasOwn(GAMES, v.game) ? GAMES[v.game] : null;
  if (!game || !Object.hasOwn(game.packages, v.packageId)) throw new HttpError(422, 'Bunday paket topilmadi.', 'bad_package');
  if (v.clientOrderId.length < 8) throw new HttpError(422, 'Buyurtma identifikatori noto‘g‘ri.', 'bad_clientOrderId');
  if (!v.buyerContact) throw new HttpError(422, 'Aloqa uchun telefon yoki username kiriting.', 'bad_buyerContact');
  if (game.player && !game.player.test(v.playerId)) throw new HttpError(422, 'Player ID noto‘g‘ri.', 'bad_playerId');
  if (isTelegram(GAMES[v.game].kind) && !/^@?[A-Za-z][A-Za-z0-9_]{4,31}$/.test(v.telegramUsername)) {
    throw new HttpError(422, 'Telegram username noto‘g‘ri.', 'bad_telegramUsername');
  }
  v.region = v.region || game.regions[0];
  if (!game.regions.includes(v.region)) throw new HttpError(422, 'Bunday region yo‘q.', 'bad_region');
  return v;
}

async function createOrder(request, env) {
  const body = await readBody(request);
  const v = validateOrder(body);
  const dryRun = body.dryRun === true; // to'lovdan OLDIN tekshirish: hech narsa yozilmaydi
  await limit(env, (dryRun ? 'check:' : 'order:') + clientIp(request), 10, 60000, 'Juda ko‘p so‘rov. Bir daqiqadan keyin qayta urinib ko‘ring.');

  if (!dryRun) await limit(env, 'order-hour:' + clientIp(request), 60, 3600000, 'Juda ko‘p buyurtma. Keyinroq urinib ko‘ring.');

  const findExisting = () => env.DB.prepare('SELECT * FROM orders WHERE client_order_id = ?').bind(v.clientOrderId).first();
  const existing = await findExisting();
  if (existing) return json({ ...publicView(existing), duplicate: true });

  const order = {
    id: randomId(12), client_order_id: v.clientOrderId, created_at: isoNow(), updated_at: isoNow(),
    game: v.game, package_id: v.packageId, package_name: GAMES[v.game].packages[v.packageId],
    player_id: v.playerId || null, region: v.region || null, telegram_username: v.telegramUsername || null,
    buyer_contact: v.buyerContact,
    amount_som: (await getPrices(env)).prices[v.packageId].price,
    cost_usd: null, status: 'pending', error_code: null, error_message: null
  };

  const user = await customer(request, env);
  order.tg_user_id = user ? String(user.id) : null;

  const link = await findLink(env, v.game, v.packageId, v.region);
  if (!link && v.region && v.region !== GAMES[v.game].regions[0]) {
    throw new HttpError(422, 'Bu region uchun paket hozircha mavjud emas.', 'region_unavailable');
  }

  let quote = null;
  if (link) {
    try {
      quote = await quoteOrder(env, link, order);
      order.cost_usd = quote.usd;
      if (!quote.canPay) throw new SupplierError(402, 'insufficient_balance', 'Supplier balansi yetarli emas');
    } catch (e) {
      if (!(e instanceof SupplierError)) throw e;
      if (e.status === 422 && e.code !== 'unsupported_field') throw new HttpError(422, 'Hisob ma’lumotlari qabul qilinmadi. ID yoki username‘ni tekshiring.', 'bad_recipient');
      if (dryRun && (e.status === 402 || e.status === 404)) throw new HttpError(409, 'Bu mahsulot hozircha mavjud emas.', 'unavailable');
      // Mijoz to'lab bo'lgan: supplier ishlamasa ham buyurtma yo'qolmaydi, admin ko'radi.
      quote = null;
      order.error_code = e.code;
      order.error_message = e.message;
    }
  }
  if (dryRun) return json({ ok: true });

  const cols = Object.keys(order);
  const inserted = await env.DB.prepare(
    `INSERT INTO orders (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT(client_order_id) DO NOTHING`
  ).bind(...cols.map((c) => order[c])).run();
  if (!inserted.meta.changes) return json({ ...publicView(await findExisting()), duplicate: true });

  if (env.AUTO_FULFILL === '1' && quote) {
    try {
      await fulfil(env, order, { quote });
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      await transition(env, order, 'pending', { error_code: e.code, error_message: e.message }, e.code);
    }
  }
  return json(publicView(await getOrder(env, order.id)), 201);
}

/* ---------- Admin amallari ---------- */

async function runAction(env, order, action, opts = {}) {
  if (action === 'refresh') return refreshOrder(env, order, true);
  const taken = () => new HttpError(409, 'Bu buyurtma allaqachon ko‘rib chiqilgan.', 'state');
  if (!canDecide(order)) throw taken();
  if (action === 'reject') {
    if (!(await transition(env, order, 'rejected', {}, 'admin rad etdi'))) throw taken();
  } else {
    try {
      await fulfil(env, order, opts);
    } catch (e) {
      if (!(e instanceof SupplierError)) throw e;
      await transition(env, order, order.status, keepUnsure(order, e.code, e.message), e.code);
    }
  }
  return getOrder(env, order.id);
}

async function adminAction(request, env, order, action) {
  await requireOwner(request, env);
  const body = action === 'approve' ? await readBody(request) : {};
  return json({ ok: true, order: await runAction(env, order, action, {
    force: body.force === true, manual: body.manual === true, delivery: clean(body.delivery).slice(0, 300)
  }) });
}

/** To'lov kartasi: mijoz ko'radi, faqat owner o'zgartiradi. */
async function savePay(request, env) {
  const body = await readBody(request);
  const card = clean(body.card).replace(/\D/g, '');
  const name = clean(body.name).slice(0, 60);
  if (card.length !== 16 || !name) throw new HttpError(422, '16 xonali karta raqami va ism kiriting.', 'bad_card');
  await kvSet(env, 'pay', { card: card.replace(/(\d{4})(?=\d)/g, '$1 '), name });
  return json({ ok: true, pay: await kvGet(env, 'pay') });
}

const getSettings = async (env) => ({ ...DEFAULT_SETTINGS, ...(await kvGet(env, 'settings')) });

/** Viewer faqat o'qiydi va gift kodlarni ko'rmaydi. */
async function adminOrders(request, env) {
  const role = await sessionRole(request, env);
  if (!role) await requireOwner(request, env);
  const { results } = await env.DB.prepare(WITH_RECEIPT + ' ORDER BY o.created_at DESC LIMIT 500').all();
  const map = (await kvGet(env, 'map')) || {};
  for (const o of results) o.auto = !!(await findLink(env, o.game, o.package_id, o.region, map));
  if (role !== 'owner') results.forEach((o) => { o.codes = null; });
  let balance = null;
  let supplierError = null;
  try {
    balance = (await cached(env, '/balance', 60000)).balance;
  } catch (e) {
    if (!(e instanceof SupplierError)) throw e;
    supplierError = e.code;
  }
  return json({
    ok: true, orders: results, balance, supplierError,
    lowBalance: balance !== null && balance < LOW_BALANCE_USD,
    settings: await getSettings(env)
  });
}

async function saveWholesale(request, env) {
  const body = await readBody(request);
  if (body.settings) {
    const rate = Number(body.settings.rate);
    const margin = Number(body.settings.margin);
    if (!(rate > 0) || !(margin >= 0 && margin < 90)) throw new HttpError(422, 'Kurs yoki marja noto‘g‘ri.', 'bad_settings');
    await kvSet(env, 'settings', { rate, margin });
  }
  if (body.links) {
    const map = (await kvGet(env, 'map')) || {};
    for (const [key, link] of Object.entries(body.links)) {
      if (!SAFE.test(key.replace(':', '-'))) throw new HttpError(422, 'Paket kaliti noto‘g‘ri.', 'bad_link');
      if (link) map[key] = { product: clean(link.product).slice(0, 200), offer: clean(link.offer).slice(0, 200) };
      else delete map[key];
    }
    await kvSet(env, 'map', map);
  }
  return json({ ok: true });
}

/* ---------- GET /api/catalog ---------- */

async function catalog(request, env, url) {
  const owner = await isOwner(request, env);
  const kind = url.searchParams.get('kind');
  if (kind) { // supplier katalogini ko'rish: faqat owner
    if (!owner) await requireOwner(request, env);
    if (!['topups', 'giftcards'].includes(kind)) throw new HttpError(422, 'Tur noto‘g‘ri.', 'bad_kind');
    const product = url.searchParams.get('product');
    if (product) {
      const data = await cached(env, offersPath(kind, product), CATALOG_TTL_MS);
      return json({ ok: true, offers: (data.offers || []).map(normalizeOffer) });
    }
    const search = clean(url.searchParams.get('search')).slice(0, 60);
    const data = await cached(env, `/products?kind=${kind}&limit=50&search=${encodeURIComponent(search)}`, CATALOG_TTL_MS);
    return json({ ok: true, products: data.items.map((p) => ({ id: clean(p.category_id ?? p.id), name: clean(p.name ?? p.title) })) });
  }

  const map = (await kvGet(env, 'map')) || {};
  const games = [];
  for (const [id, game] of Object.entries(GAMES)) {
    const packages = [];
    for (const region of game.regions) {
      for (const [packageId, name] of Object.entries(game.packages)) {
        const link = isTelegram(game.kind)
          ? { product: '', offer: packageId.slice(3) } : map[mapKey(packageId, region)];
        const item = { id: packageId, name, region: region || null, auto: !!(game.kind && link) };
        if (owner && item.auto) {
          item.link = link;
          try {
            const offer = matchOffer({ kind: game.kind, ...link }, await cached(env, offersPath(game.kind, link.product), CATALOG_TTL_MS));
            item.usd = offer ? offer.usd : null;
          } catch (e) {
            if (!(e instanceof SupplierError)) throw e;
            item.usd = null;
            item.error = e.code;
          }
        }
        packages.push(item);
      }
    }
    games.push({ id, regions: game.regions.filter(Boolean), packages });
  }
  return json({ ok: true, games, ...(owner ? { settings: await getSettings(env) } : {}) });
}

/* ============================================================
   Marshrutlar
   ============================================================ */

async function api(request, env, url) {
  const route = `${request.method} ${url.pathname}`;
  await ensureSchema(env);
  if (url.pathname === '/api/prices') return handlePrices(request, env);
  if (route === 'POST /api/order') return createOrder(request, env);
  if (route === 'GET /api/me') return myOrders(request, env);
  if (route === 'GET /api/catalog') return catalog(request, env, url);
  if (route === 'POST /api/telegram/auth') return telegramAuth(request, env);
  if (route === 'POST /api/telegram/webhook') return webhook(request, env);
  if (route === 'GET /api/pay') return json({ ok: true, pay: await kvGet(env, 'pay') });
  if (route === 'POST /api/admin/pay') { await requireOwner(request, env); return savePay(request, env); }
  if (route === 'POST /api/admin/bot') { await requireOwner(request, env); return setupBot(request, env); }
  if (route === 'GET /api/brand') return json({ ok: true, brand: await getBrand(env) });
  if (route === 'POST /api/admin/brand') { await requireOwner(request, env); return saveBrand(request, env); }
  if (route === 'POST /api/admin/reminder') { await requireOwner(request, env); return adminReminder(request, env); }
  if (route === 'POST /api/admin/session') return createSession(request, env);
  if (route === 'POST /api/admin/logout') return endSession(request, env);
  if (route === 'GET /api/admin/orders') return adminOrders(request, env);
  if (route === 'POST /api/admin/wholesale') { await requireOwner(request, env); return saveWholesale(request, env); }

  const m = url.pathname.match(/^\/api\/order\/([A-Z0-9]{12})(?:\/(refresh|approve|reject|receipt))?$/);
  if (m && (m[2] === 'receipt' ? ['GET', 'POST'].includes(request.method) : request.method === (m[2] ? 'POST' : 'GET'))) {
    const order = await getOrder(env, m[1]);
    if (!order) throw new HttpError(404, 'Buyurtma topilmadi.', 'not_found');
    if (m[2] === 'receipt') return request.method === 'GET' ? showReceipt(request, env, order) : receiveReceipt(request, env, order);
    return m[2] ? adminAction(request, env, order, m[2]) : json(publicView(await refreshOrder(env, order, false)));
  }
  throw new HttpError(404, 'Topilmadi.', 'not_found');
}

export default {
  /** Har daqiqada: mijoz ilovani yopgan bo'lsa ham yetkazilayotgan buyurtmalar yangilanadi. */
  async scheduled(event, env) {
    await ensureSchema(env);
    const { results } = await env.DB.prepare("SELECT * FROM orders WHERE status = 'processing' ORDER BY updated_at LIMIT 5").all();
    for (const order of results) await refreshOrder(env, order, false);
    await runReminder(env);
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await api(request, env, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ ok: false, code: e.code, error: e.message }, e.status);
      if (e instanceof SupplierError) return json({ ok: false, code: e.code, error: 'Xizmat vaqtincha ishlamayapti. Keyinroq urinib ko‘ring.' }, 503);
      console.error(e);
      return json({ ok: false, code: 'internal', error: 'Serverda xatolik. Keyinroq urinib ko‘ring.' }, 500);
    }
  }
};
