// Minty Telegram bot: the webhook, Smart Wallet UI, limit-order watcher and
// the public stats page. Trades are signed by the separate signer process
// (npm run signer); questions are answered by Minty's backend.
//
//   npm run bot          (reads .env)
//
// Serves GET /health, GET /stats (+ /stats.json, /stats/<image>) and POST /telegram/webhook.
import 'dotenv/config';
import { createServer } from 'node:http';
import { statsAsset } from './stats/assets.js';
import { BASE_SECURITY_HEADERS } from './stats/headers.js';
import { handleStatsRequest, handleTelegramWebhook, initTelegram, telegramEnabled, TELEGRAM_WEBHOOK_PATH } from './telegram/index.js';

const PORT = Number(process.env.PORT ?? 3000);

if (process.env.TELEGRAM_ENABLED !== 'true' || !telegramEnabled()) {
  console.error('[bot] Needs TELEGRAM_ENABLED=true, TELEGRAM_BOT_TOKEN and a valid TELEGRAM_WEBHOOK_SECRET. Exiting.');
  process.exit(1);
}

const server = createServer((req, res) => {
  const pathname = req.url?.split('?')[0];
  if (req.method === 'POST' && pathname === TELEGRAM_WEBHOOK_PATH) {
    void handleTelegramWebhook(req, res);
    return;
  }
  if (req.method === 'GET' && (pathname === '/stats' || pathname === '/stats.json')) {
    void handleStatsRequest(pathname, res);
    return;
  }
  if (req.method === 'GET' && pathname?.startsWith('/stats/')) {
    const img = statsAsset(pathname);
    res.writeHead(img ? 200 : 404, { ...BASE_SECURITY_HEADERS, ...(img ? { 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=604800' } : { 'Content-Type': 'text/plain' }) });
    res.end(img ?? 'not found');
    return;
  }
  if (req.method === 'GET' && pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'minty-telegram' }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, () => {
  console.log(`=== Minty Telegram bot on :${PORT} ===`);
  console.log(`[bot] DB: ${process.env.BOT_DB_PATH ?? 'db/minty-telegram.db (default)'}`);
});
await initTelegram();

const stop = (sig: string) => () => {
  console.log(`\n[telegram-only] ${sig}, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', stop('SIGINT'));
process.on('SIGTERM', stop('SIGTERM'));
process.on('unhandledRejection', (r) => console.error('[telegram-only] Unhandled rejection:', r));
