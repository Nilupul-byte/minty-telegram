# minty-telegram

Minty's Telegram bot. People get non-custodial **Smart Wallets** they trade with buttons (chipnet test network for now), plus limit orders, PnL and a public stats page.

**Minty's personality is not here.** Questions to Minty in groups and DMs are answered by the Minty X agent's backend (`POST /api/telegram/answer` in the Minty repo), so her persona, BCH knowledge and live stats live in one place.

```
Telegram ──▶ bot (this repo, npm run bot)
               ├─ buttons, wallets, trades, orders, PnL ──▶ signer (this repo, npm run signer, holds the keys)
               ├─ questions ──▶ Minty backend /api/telegram/answer (Minty repo)
               └─ GET /stats, /stats.json (public activity page)
Contracts, tx builders, router, rescue: ../minty-vault (copied into src/vault/vendor by npm run sync-vault)
```

## Run

```sh
npm install
cp .env.example .env               # bot
cp .env.signer.example .env.signer # signer (keys: back up SIGNER_MASTER_SECRET offline)
npm run signer                     # terminal 1 (localhost only)
npm run bot                        # terminal 2 (port 3000)
npm run telegram:setup             # registers the webhook at MINTY_PUBLIC_BASE_URL
```

In the Minty repo, run the answer service with `TELEGRAM_ANSWER_KEY` set to this repo's `MINTY_ANSWER_KEY`. Without it, questions get a short "can't answer right now" reply and trading keeps working.

### Deploy (Railway)

Three services in one project: `signer` (private network only, volume `/data` for its ledger and breaker), `bot` (public domain for the webhook and `/stats`, volume `/data` for its database) and `minty-answer` (Minty repo, start command `npx tsx src/telegram-answer-only.ts`). `npm start` runs `scripts/start.sh`, which starts the signer or the bot from `RAILWAY_SERVICE_NAME` (`MINTY_ROLE` overrides). Set each service's env from `.env.signer.example` / `.env.example` with `SIGNER_HOST=::`, `SIGNER_LEDGER_FILE` / `SIGNER_BREAKER_FILE` / `BOT_DB_PATH` under `/data`, `SIGNER_URL=http://signer.railway.internal:3100`, `MINTY_ANSWER_URL=http://minty-answer.railway.internal:3002`, then `npm run telegram:setup` with the bot's public URL. Never run a second signer with the same keys.

## Layout

| Path | What |
|---|---|
| `src/bot.ts` | HTTP server: Telegram webhook, `/health`, `/stats` |
| `src/telegram/` | Message routing, button UI, trade commands, the limit-order watcher |
| `src/signer/` | The signer: policy, routed atomic trades, partial withdrawals, wallet creation, per-wallet keys, circuit breaker, ledger |
| `src/vault/` | Market reads (pools, routing, the 0-conf overlay), wallet service, presets. `vendor/` is copied from minty-vault (`npm run sync-vault`; a test fails if it drifts). |
| `src/stats/` | Stats from the signer's ledger: the public page, and per-wallet PnL (bot only) |
| `src/minty/` | Client for Minty's answer endpoint |
| `src/db/` | This bot's SQLite database (`db/minty-telegram.db`) |
| `docs/telegram.md` | Full feature and security notes |

## Test

```sh
npm test          # vitest
npm run typecheck
# Before a commit: /audit in Claude Code; after a deploy: /audit live (see .claude/skills/audit)
```
