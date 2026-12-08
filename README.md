# minty-telegram

[![CI](https://github.com/Nilupul-byte/-minty-telegram/actions/workflows/ci.yml/badge.svg)](https://github.com/Nilupul-byte/-minty-telegram/actions/workflows/ci.yml)

Minty's Telegram bot for Bitcoin Cash, live on mainnet as [@BCHMintyBot](https://t.me/BCHMintyBot).

- **Smart Wallets you trade with buttons.** Each wallet is a non-custodial [MintyVault](https://github.com/Nilupul-byte/minty-vault) covenant. Minty can trade inside limits the blockchain enforces, but it can never move the money anywhere except back to you, into a DEX pool for tokens, or into one of your own orders. You can always withdraw everything without Minty and without any key.
- **On-chain limit orders.** Limit buys and take-profits lock their funds in a MintyOrder coin that only pays out at your price, or back to you on cancel.
- **Routed trades** across Cauldron and Guanaco pools, up to 10 pools in one atomic transaction.
- **Private PnL** per wallet in the bot, and a **public stats page** (`/stats`).
- **Q&A:** questions to Minty in groups and DMs are answered by the Minty agent's backend, so her persona lives in one place.

> Early release: only deposit what you can afford to lose.

## How it fits together

```
Telegram ──▶ bot (npm run bot, no keys)
               ├─ buttons, wallets, quotes, orders, PnL ──▶ signer (npm run signer, private network, the only key holder)
               ├─ questions ──▶ Minty answer service (POST /api/telegram/answer, separate repo)
               └─ GET /stats, /stats.json (public activity page)

Contracts, transaction builders, router, rescue: minty-vault (copied into src/vault/vendor)
```

- The **bot** holds no keys. It reads the chain, shows quotes and sends the signer trade *intents* ("buy 0.01 BCH of X, at least N tokens").
- The **signer** re-reads the chain itself, plans the trade, checks its own policy, builds the transaction, runs it through the BCH VM, signs and broadcasts. It never signs a transaction the bot built. Each wallet has its own trading key, derived from one master secret.
- The **contracts** cap the rest: per-trade loss, daily budget, max sell %, token allowlist, and a withdrawal address fixed at creation.

More detail: [docs/telegram.md](docs/telegram.md). Contract design and trust model: the [minty-vault](https://github.com/Nilupul-byte/minty-vault) README and `DESIGN.md`.

## Run locally

Requires Node 22.

```sh
npm install
cp .env.example .env               # bot
cp .env.signer.example .env.signer # signer: back up SIGNER_MASTER_SECRET offline
npm run signer                     # terminal 1 (127.0.0.1:3100)
npm run bot                        # terminal 2 (port 3000)
npm run telegram:setup             # registers the webhook at MINTY_PUBLIC_BASE_URL
```

Both default to **chipnet** (the BCH test network). Mainnet needs `SIGNER_NETWORK` / `VAULT_NETWORK=mainnet` plus an explicit acknowledgement variable (see `.env.example` and `src/network.ts`); otherwise the signer exits and the bot turns wallets off. `npx tsx scripts/mainnet-secrets.ts` generates fresh mainnet secrets into git-ignored files.

For a local webhook, expose port 3000 (for example `cloudflared tunnel --url http://localhost:3000`), set `MINTY_PUBLIC_BASE_URL` to that URL, then run `npm run telegram:setup`. Without the answer service, questions get a short "can't answer right now" reply and trading keeps working.

Never run two signers with the same keys.

### Deploy (Railway)

One project per network, three services each:

| Service | Start | Notes |
|---|---|---|
| `signer` | `npm start` | Private network only. Volume `/data` for `SIGNER_LEDGER_FILE` and `SIGNER_BREAKER_FILE`. `SIGNER_HOST=::` |
| `bot` | `npm start` | Public domain (webhook, `/stats`). Volume `/data` for `BOT_DB_PATH`. `SIGNER_URL=http://signer.railway.internal:3100` |
| `minty-answer` | from the Minty repo | `MINTY_ANSWER_URL=http://minty-answer.railway.internal:3002` |

`npm start` runs `scripts/start.sh`, which picks the signer or the bot from `RAILWAY_SERVICE_NAME` (`MINTY_ROLE` overrides). Set each service's variables from `.env.signer.example` / `.env.example`, then run `npm run telegram:setup` with the bot's public URL.

## Layout

| Path | What |
|---|---|
| `src/bot.ts` | HTTP server: Telegram webhook, `/health`, `/stats` |
| `src/telegram/` | Message routing, button UI, text trade commands, the limit-order watcher |
| `src/signer/` | The signer: policy, routed atomic trades, withdrawals, wallet creation, per-wallet keys, circuit breaker, ledger |
| `src/vault/` | Market reads (pools, routing, the 0-conf overlay), wallet service, presets. `vendor/` is copied from minty-vault by `npm run sync-vault` (never edited here; a test fails if it drifts) |
| `src/stats/` | Stats from the signer's ledger: the public page and per-wallet PnL |
| `src/minty/` | Client for Minty's answer endpoint |
| `src/db/` | The bot's SQLite database |
| `scripts/` | Webhook setup, mainnet secrets, vendor sync, token icon tools |
| `docs/telegram.md` | Features, security rules and operations |

## Test

```sh
npm test            # vitest: unit, integration and security tests (no network)
npm run typecheck
```

With [minty-vault](https://github.com/Nilupul-byte/minty-vault) checked out next to this repo, the tests also check that `src/vault/vendor/` matches it. CI does the same.

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

[MIT](LICENSE)
