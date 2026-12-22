/** Supplier API ning soxta nusxasi: haqiqiy pul ishlatilmaydi. */
import http from 'node:http';

export function startSupplier(port = 0) {
  const s = { mode: {}, balance: 100, usd: 0.9, orders: new Map(), charges: 0, calls: [] };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    let body = raw || null;
    try { body = JSON.parse(raw); } catch (e) { /* multipart (chek rasmi) */ }
    const key = `${req.method} ${url.pathname.replace(/^(\/orders)\/.+/, '$1/:id')}`;
    s.calls.push({ key, body });
    const send = (code, data, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };

    if (url.pathname.startsWith('/bot')) return send(200, { ok: true, result: true }); // soxta Telegram
    const mode = s.mode[key];
    if (mode === 'hang') return; // timeout
    if (mode === 'charge-then-hang') { create(body); s.mode[key] = null; return; }
    if (mode) return send(mode, { ok: false, code: `e${mode}`, error: 'mock xato' }, mode === 429 ? { 'retry-after': '60' } : {});

    function create(b) {
      const old = s.orders.get(b.idempotency_key);
      if (old) return [200, { ok: true, duplicate: true, order: old }];
      const order = { id: 'S' + (s.orders.size + 1), kind: b.kind, title: b.title, quantity: 1, status: 'processing', total_usd: s.usd, codes: [], error: null, created_at: new Date().toISOString() };
      s.orders.set(b.idempotency_key, order);
      s.charges++; s.balance -= s.usd;
      return [201, { ok: true, duplicate: false, order }];
    }

    if (key === 'GET /balance') return send(200, { ok: true, balance: s.balance, currency: 'USD' });
    if (key === 'GET /products') return send(200, { ok: true, total: 1, items: [{ category_id: url.searchParams.get('kind') === 'giftcards' ? 'steam_usd' : 'pubg_global', name: 'Mock mahsulot' }] });
    if (key === 'GET /offers') {
      const kind = url.searchParams.get('kind');
      if (kind === 'telegram-premium') return send(200, { ok: true, kind, offers: [3, 6, 12].map((months) => ({ months, price_usd: months * 3.5 })) });
      if (kind === 'telegram-stars') return send(200, { ok: true, kind, required_params: [], price_per_star_usd: 0.015 });
      if (kind === 'giftcards') return send(200, { ok: true, kind, offers: [5, 10, 20, 50].map((n) => ({ card_id: 'C' + n, name: `Steam $${n}`, price_usd: n })) });
      return send(200, { ok: true, kind, ui: { fields: [{ key: 'player_id', label: 'ID', type: 'text', required: true }] }, offers: [60, 325, 660].map((n) => ({ offer_id: 'O' + n, name: `${n} UC`, price_usd: n === 60 ? s.usd : n * 0.014 })) });
    }
    if (key === 'POST /quote') return send(200, { ok: true, quote: { total_usd: s.usd, unit_price_usd: s.usd, balance: s.balance, can_pay: s.balance >= s.usd } });
    if (key === 'POST /orders') return send(...create(body));
    if (key === 'GET /orders/:id') {
      const order = [...s.orders.values()].find((o) => url.pathname.endsWith('/' + o.id));
      if (order && s.next) Object.assign(order, s.next);
      return order ? send(200, { ok: true, order }) : send(404, { ok: false, error: 'yo‘q' });
    }
    send(404, { ok: false, error: 'yo‘q' });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => {
    s.url = `http://127.0.0.1:${server.address().port}`;
    s.close = () => { server.closeAllConnections(); server.close(); };
    resolve(s);
  }));
}

// `node tests/mock-supplier.mjs 8799`: brauzer sinovi uchun. 2-so'rovda yetkazadi.
if (process.argv[2]) {
  const s = await startSupplier(Number(process.argv[2]));
  s.next = { status: 'completed', codes: ['MOCK-CODE-1234'] };
  console.log('mock supplier', s.url);
}
