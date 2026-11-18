// One-off Telegram setup: registers the webhook (with secret_token) and the
// command menu, then prints getWebhookInfo. Safe to re-run.
//
//   npx tsx scripts/telegram-setup.ts            # set webhook + commands
//   npx tsx scripts/telegram-setup.ts --info     # only print current webhook info
//   npx tsx scripts/telegram-setup.ts --delete   # remove the webhook
//
// Needs TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and MINTY_PUBLIC_BASE_URL.
// Privacy mode is NOT settable via the API: it must be OFF in BotFather
// (/setprivacy → Disable), or Telegram never delivers plain @mentions.
// The handler drops everything that doesn't tag or reply to Minty.
import 'dotenv/config';
import { tgCall } from '../src/telegram/api.js';
import { isValidSecretToken } from '../src/telegram/routing.js';
import { TELEGRAM_WEBHOOK_PATH } from '../src/telegram/index.js';

const args = new Set(process.argv.slice(2));

async function info() {
  const i = await tgCall<Record<string, unknown>>('getWebhookInfo');
  console.log(JSON.stringify(i, null, 2));
}

if (args.has('--info')) {
  await info();
} else if (args.has('--delete')) {
  await tgCall('deleteWebhook', { drop_pending_updates: false });
  console.log('Webhook deleted.');
} else {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const base = process.env.MINTY_PUBLIC_BASE_URL?.replace(/\/+$/, '');
  if (!isValidSecretToken(secret)) throw new Error('TELEGRAM_WEBHOOK_SECRET must be 1-256 chars of A-Z a-z 0-9 _ -');
  if (!base?.startsWith('https://')) throw new Error('MINTY_PUBLIC_BASE_URL must be an https:// URL');

  await tgCall('setWebhook', {
    url: `${base}${TELEGRAM_WEBHOOK_PATH}`,
    secret_token: secret,
    allowed_updates: ['message', 'callback_query'],
    max_connections: 10,
  });
  // DMs and groups get different menus. Groups don't list /start or wallet
  // commands: bare ones are ignored there (they may belong to another bot).
  await tgCall('setMyCommands', {
    scope: { type: 'all_private_chats' },
    commands: [
      { command: 'start', description: 'What Minty can do' },
      { command: 'help', description: 'How to ask Minty a question' },
      // Smart Wallet screens only when the vault test is on (VAULT_ENABLED, chipnet).
      ...(process.env.VAULT_ENABLED === 'true' ? [
        { command: 'menu', description: 'Home: wallets, buy, sell, orders' },
        { command: 'buy', description: 'Buy a token' },
        { command: 'sell', description: 'Sell a token' },
        { command: 'positions', description: 'Your tokens and their value' },
        { command: 'orders', description: 'Limit / take-profit / stop orders' },
        { command: 'wallets', description: 'Your Smart Wallets (+ new)' },
        { command: 'deposit', description: 'Deposit address' },
        { command: 'withdraw', description: 'Withdraw to your address' },
        { command: 'settings', description: 'Slippage and defaults' },
      ] : []),
    ],
  });
  await tgCall('setMyCommands', {
    scope: { type: 'all_group_chats' },
    commands: [
      { command: 'minty_off', description: 'Admins: turn Minty off in this group' },
      { command: 'minty_on', description: 'Admins: turn Minty back on' },
    ],
  });
  console.log(`Webhook set to ${base}${TELEGRAM_WEBHOOK_PATH}`);
  await info();
}
