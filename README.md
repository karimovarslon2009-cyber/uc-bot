# UC Shop

O'yin valyutasi do'koni: Cloudflare Worker, D1 baza va Telegram bot (webhook).

## Jonli havola

https://uc-shop.uzbecoder.workers.dev

## Tuzilishi

- `deploy/worker.js` — Worker kodi
- `deploy/public/` — sayt fayllari
- `files/` — rasmlar va sahifalar
- `tests/` — Worker testlari
- `backup/` — eski nusxalar

## Ishga tushirish

```bash
npx wrangler deploy
node --test tests/worker.test.mjs
```

Maxfiy sozlamalar (`BOT_TOKEN`, `ADMIN_IDS`) Cloudflare Worker secrets orqali beriladi.
