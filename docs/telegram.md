# Minty on Telegram (Phase 1: Q&A)

Started 2026-11-13 on branch `feat/telegram`. Plan: `Minty on Telegram + Non-Custodial Vault — Plan.md`.
Phase 2 (MintyVault, chat trading) lives in its own repo, `~/CASH-MINT/minty-vault`.

## What it does

People tag Minty in a Telegram group (or DM her) and get an answer from the same brain as on X:
`data/character.md`, `aboutOwnFeatures`, `replyStyle`, `data/bch-context.md`, live stats.
The X system prompt (`buildSystemPrompt()`) isn't reused because it is X-specific (280 chars,
cashtag limits, example tweets); `src/ai/telegram-reply.ts` builds a Telegram one from the same parts.

## Files

| File | Role |
| --- | --- |
| `src/telegram/routing.ts` | Pure rules: what is a question / command / ignore, secret compare, rate limits |
| `src/telegram/handler.ts` | One update → reply. Questions go to the LLM; commands are plain code |
| `src/telegram/index.ts` | Config, bot identity (`getMe`), the `POST /telegram/webhook` handler |
| `src/telegram/api.ts` | Bot API client (fetch). Errors never include the URL (it contains the token) |
| `src/ai/telegram-reply.ts` | `generateTelegramReply()`, Haiku 5.5, no tools |
| `src/db/index.ts` | `telegram_updates`, `telegram_messages`, `telegram_chats` |
| `scripts/telegram-setup.ts` | Registers the webhook + command menu |
| `src/telegram/__tests__/telegram.test.ts` | Routing + handler tests (no network, no DB) |

## Rules it enforces

- **Webhook auth:** every request must carry `X-Telegram-Bot-Api-Secret-Token` equal to
  `TELEGRAM_WEBHOOK_SECRET` (constant-time compare), else 401. Body capped at 1 MB.
  The request is acknowledged with 200 before the LLM runs; `update_id` dedupe covers Telegram retries.
- **Identity:** users and chats keyed by numeric `from.id` / `chat.id`, never username.
- **Groups:** answers only an @mention of the bot or a reply to one of her messages. Privacy mode
  must be OFF in BotFather (`/setprivacy` → Disable; it can't be set via the API). With privacy ON,
  Telegram delivers only /commands and replies to the bot, never plain @mentions (confirmed in the
  2026-11-14 test: tagged messages produced no update at all). Everything that isn't a mention, a
  reply to Minty or a command is dropped in `handleUpdate` before any DB write or LLM call.
  After changing privacy mode, remove and re-add the bot to each group, or the old setting sticks.
  Tagging Minty on someone else's message makes that message the question.
- **Bare commands in groups:** only `/minty_on` and `/minty_off` work bare. Anything else (`/buy`,
  `/start`, `/help`...) must be `/cmd@MintyBot` in a group, since trading and buy-alert bots use the
  same names. The group command menu lists only `/minty_off`, `/minty_on`.
- **Wallet commands** (`/deposit /balance /buy /sell /withdraw /tier /limits`): never reach the LLM.
  Group → "DM me". DM → "not live yet". Phase 2 replaces the DM branch with real handlers.
- **Admin controls:** `/minty_off` / `/minty_on`, group creator/admins only (checked via `getChatMember`).
- **Rate limits** (counted as LLM calls attempted, from `telegram_messages`): 8/user/hour,
  30/chat/hour, 150/chat/day, 2000/day overall, all env-overridable. Silent in groups, a short notice in DMs.
- **Context:** last 15 messages Minty saw or sent in that chat (only mentions, replies to her and her own answers are stored).
- **Formatting:** replies are sent as plain text (no `parse_mode`), so there is nothing to escape
  and no silent send failures. `sanitizeOutput()` still strips URLs, Markdown and bot-command text.
- **Prompt injection:** the model has no tools; its only output is text. System prompt is server-side.

## Mainnet (branch feat/mainnet)

One process = one network. `src/network.ts` holds the gate and the labels:
- The signer (`SIGNER_NETWORK`) and the bot (`VAULT_NETWORK`) run on mainnet only when the variable is `mainnet` AND `MINTY_MAINNET_ACK=unaudited-contracts-real-money`. Anything else: the signer exits, the bot turns Smart Wallets off.
- `net()` gives the coin label (tBCH/BCH), address prefix (bchtest/bitcoincash), explorer and the welcome-screen risk note. Withdrawal addresses must be on the bot's network (`parseWithdrawAddress(addr, network)`); the signer refuses a fee address of the wrong network.
- Mainnet pool discovery scans the chain (every Cauldron + Guanaco script) on top of Cauldron's mainnet indexer; `VAULT_EXTRA_POOLS` isn't needed there.
- Secrets: `npx tsx scripts/mainnet-secrets.ts` writes `.env.signer.mainnet` + `.env.mainnet` (git-ignored, mode 600, never overwritten) and prints the operator address to fund. Back up `SIGNER_MASTER_SECRET` offline.
- Token list: `SIGNER_ALLOWLIST` (current, given to new wallets) must equal the bot's `VAULT_ALLOWLIST`, same order. Each wallet stores the list's root on-chain for life, so when the list changes, move the old one into `SIGNER_ALLOWLIST_PREVIOUS` (`;` between lists) or its Top-list wallets stop trading (`allowlist_mismatch`; withdraw still works). Default (any-token) wallets aren't affected.
- Deploy: a separate Railway project (own signer, bot, volumes, answer service) so chipnet keeps running. New bot token from @BotFather.

## On-chain limit orders (limit buys, take-profits)

- Limit buys (`/limit buy`, `/dip`, 🟢 Dip) and take-profits (`/limit sell` above the price, `/tp`, 💰 TP) are **MintyOrder coins** (minty-vault `contracts/MintyOrder.cash`). Placing one moves the funds out of the wallet into the order coin (a budgeted wallet trade: same per-trade cap and daily budget as a spot trade); they stay locked there until it fills or is cancelled.
- Fill: the watcher sees the trigger (twice, ~20 s apart) and asks the signer (`POST /order/fill`) to fill through the pools; the contract only lets a fill pay the wallet at least the order's price, and anyone else may fill it too (then the coin is `gone` and the order closes as filled). Cancel / expiry: the closing pass asks the signer (`POST /order/cancel`) to return the coin to the wallet. The keyless `refund()` to the owner's own address opens 144 blocks after placement (rescue path).
- The order row keeps its coins in `telegram_orders.onchain` (JSON `OrderCoin[]`); it is written only after the signer placed them.
- **Minty's 1% is charged when an order fills** (2026-11-22, minty-vault 1.4.1), in the fill tx: a limit buy pays 1% of the BCH routed into the pools, a take-profit 1% of the proceeds. Placing, cancelling or refunding costs only network fees. Buy orders placed earlier paid at placement; the signer reads their `place` ledger entry and never charges them twice.
- The minimum is computed from the trigger with the fill's fee accounting (`orderMinOutFor`); the signer refuses a price under half the market (`bad_price`). Take-profits on several coins make one order coin per wallet coin.
- **Stop-losses are retired** (2026-11-21): an order selling below market can't be an on-chain offer. Open stops and pre-on-chain trading orders are closed with a message (nothing traded). Price alerts stay (they never trade).

## Token decimals and icons

- Everything internal is in raw token units (pool math, orders, triggers, the signer). Screens show whole tokens and prices per whole token using the token's published decimals (`market.meta()`: Cauldron indexer BCMR, cached 24 h, 0 when unknown). Typed inputs that are absolute (`/limit … @price`, "withdraw some tokens") are converted back to raw.
- Token icons are **Telegram custom emoji** (inline, icon-sized, `<tg-emoji>`; bots may send them since Bot API 9.4, **only if the bot's owner account has Telegram Premium**: without it Telegram shows the 🪙 fallback, as on @BCHMintyBot as of 2026-11-22). `scripts/token-emoji.ts` turns the reviewed tokens' BCMR icons (https or ipfs:// via public gateways, raster only, max 4 MB) into 100x100 PNGs in the set `minty_tokens_by_<bot>` owned by the operator's Telegram account, and writes the ids to `src/telegram/token-emoji.json` (per network, committed). Tokens without one show 🪙. Re-run it when the list changes: `npm i --no-save sharp@0.35.5 && DOTENV_CONFIG_PATH=.env.mainnet npx tsx scripts/token-emoji.ts --owner <telegram id>` (sharp is deliberately not a project dependency, so it never ships in the deploy).
- The 12 reviewed tokens' pool lists, pool reads and metadata are refreshed every 2 min in the background (see Speed below).
- Prices print with 4 significant digits and never in e-notation: up to 3 zeros after the point are written out (`0.0002462`), more become a subscript count (`0.0₆1234` = 0.0000001234). One helper, `fmtSmall` (`trade-parse.ts`), for sats and fiat.
- Panels are Telegram HTML: any text with `<` must be escaped. Fiat amounts under a cent read `<$0.01`, so `Money.approx` escapes it (unescaped, Telegram rejected every screen holding a sub-cent amount, e.g. the MINTY panel, 2026-11-26).

- Panel DEX / pool fee / cost lines come from the real pools (`poolFee`, read from each pool's script): DEX = every venue the token has pools on; fee = the pools the 0.005 BCH sample buy routes through (a range like `0.01-0.3%` when they differ). Before 2026-11-26 they were fixed text ("Cauldron V2", 0.3%) and contradicted the Route line for Guanaco-routed tokens like PUSD.

## 📊 Price charts

- `📊 Chart` on the token panel sends a picture message with `24h / 7d / 30d` (redraw in place via `editMessageMedia`) and `✕ Close`. The panel keeps its auto-refresh.
- History: Cauldron's indexer `/price/<id>/history` (average sats per raw unit per step: 15 min / 1 h / 4 h), cached 5 min per token and range; steps without trades carry the last price. The live pool price closes the line. Chipnet's indexer has no history for TEST, so chipnet says "No price history".
- Drawn as SVG (`src/telegram/chart.ts`), no text in the image (no fonts needed on the server); the caption has price, change, high, low in the user's currency. PNG via `@resvg/resvg-js` (bot only, loaded on first chart). Display only: nothing feeds a trade.

## Speed (shared pool reads)

Prices come from every pool of a token, one Electrum read per pool (~0.2 s per round trip from Railway EU). The 12-token Buy list was ~340 reads: 15-40 s on mainnet, and because a user's taps run one after another, later taps waited minutes. Now:

- The bot's `Market` reuses a pool read for 15 s and shares in-flight reads (Buy list, panels, auto-refresh, order watcher). Pool coins are read 24 at a time.
- Lists (Buy list, holdings, `/tokens`) take a cached read up to 10 min old and refresh it in the background; the warm loop re-reads the reviewed tokens every 2 min.
- Anything that becomes a trade or an order (`marketTrade`, `createOrder`, `/buy`, `/sell`, `/limit`, `/dip`, `/tp`) reads the chain fresh. The signer's `Market` never caches and re-reads before signing, as before.
- Navigation taps are acknowledged as soon as they arrive (`ackTapEarly`), so the button spinner stops before the screen is built. The token panel's auto-refresh skips a tick while the previous one is still running.

## Going live

1. BotFather: create the bot, `/setprivacy` → Disable (needed for @mentions, see above), `/setjoingroups` as wanted.
2. Railway env: `TELEGRAM_ENABLED=true`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`
   (`openssl rand -hex 32`), optionally `DRY_RUN_TELEGRAM=true` first. `MINTY_PUBLIC_BASE_URL` must be set.
3. `npx tsx scripts/telegram-setup.ts`, then `--info` to confirm `pending_update_count` and no `last_error_message`.
4. Add the bot to one test group, tag it, check the logs.

## Not built yet

- Group admin settings for language / topics (plan table): only on/off exists.
- Read-only tools (live stats lookups, token info): the knowledge base in the prompt covers Q&A for now.
- Sharing the reply core with X: X replies still go through `generateReply()`; both read the same persona and
  knowledge files, so content stays in sync, but the prompt-building code is separate.

## bot (npm run bot) (testing without X)

`npm run start` / `npm run dev` start every X loop too. To run only the Telegram bot:

```bash
npm run bot
```

- Starts only `GET /health` and `POST /telegram/webhook`. No poster, mentions, quotes, metrics, campaigns or chart loops; X credentials are never read.
- `MINTY_DB_PATH` keeps test data out of the tracked `db/minty.db` (`db/telegram-test.db*` is gitignored).
- Local test: expose the port with `cloudflared tunnel --url http://localhost:3000`, set `MINTY_PUBLIC_BASE_URL` to the tunnel URL, run `npm run telegram:setup`. Start with `DRY_RUN_TELEGRAM=true`.
- On Railway, run the bot and the signer as two services from this repo (`npm run bot`, `npm run signer`); the Minty X service only hosts `/api/telegram/answer`.

## Vault commands (chipnet test, 2026-11-14)

DM only (groups get "DM me"). Plain code, never the LLM, and no private key anywhere in Minty:

| Command | What it does |
| --- | --- |
| `/vault <bchtest:addr>` | Creates the user's MintyVault once (address permanent), stores params in `telegram_vaults`, sends `vault.json` (rescue file) |
| `/vault` | Shows the vault and its withdrawal address |
| `/deposit` | Vault address to send tBCH to |
| `/balance` | Reads vault UTXOs (incl. unconfirmed) |
| `/withdraw` → `/withdraw confirm` | Preview, then the keyless covenant sweep to the user's address |
| `/limits`, `/tier` | The on-chain caps |
| `/buy`, `/sell` | "Not built yet" (need the signer service) |

- Code: `src/telegram/vault-commands.ts` (flow, testable), `src/vault/service.ts` (Electrum + contract), `src/vault/vendor/` (copied from `~/CASH-MINT/minty-vault` by `scripts/sync-vault.sh`; a test fails if the copies drift).
- Env: `VAULT_ENABLED=true`, `VAULT_NETWORK=chipnet` (anything else is refused: draft, unaudited contract), `VAULT_TRADING_PUBKEY`, `VAULT_ALLOWLIST` (comma-separated categories), `VAULT_TIER` (default `top10`), optional `VAULT_ELECTRUM_HOST`.
- One request per user at a time (a double-tapped `/withdraw confirm` can't race). Chain errors show a clean message; the real error is logged.

## Trading + limit orders (chipnet test, 2026-11-17)

Three processes, keys only in one:

| Process | Holds | Does |
| --- | --- | --- |
| Telegram bot (`npm run bot`) | no key | quotes from the chain, `/confirm` flow, orders table, limit-order watcher, sends trade *intents* |
| Signer (`npm run signer`, reads `.env.signer` only) | the vault trading key | localhost + shared secret; re-reads vault and pool from the chain, checks policy (its key owns the vault, allowlist root matches, token allowed, buy ≤ `SIGNER_MAX_BUY_SATS`, trades/vault/day), builds, signs, broadcasts, one trade at a time |
| MintyVault covenant (on-chain) | the funds | proceeds back to the vault, BCH loss cap per trade, max sell %, 1-block cooldown per coin, allowlist |

- DEX: Cauldron V2 and Guanaco pools (`src/vault/vendor/pools.ts`, from minty-vault). A trade's pools come first (inputs/outputs 0..k-1), then the wallet coin and the state NFT. Guanaco's protocol-fee outputs go at the end. Pools come from Cauldron's indexer plus `VAULT_EXTRA_POOLS` (`cat:ownerPkh` = Cauldron, `cat:ownerPkh:g<0-6>` = Guanaco fee level). On mainnet, every pool coin is also found on-chain via Chaingraph (`vendor/discovery.ts`). Pool coins are always read from Electrum; discovery can only point, not invent.
- Routing (`vendor/router.ts`): every order is routed like an aggregator: the best single pool, or a split across up to 3 pools when that beats it by 0.3% after the extra tx fee. Quotes show the route ("Cauldron 72% + Guanaco 0.05% 27%"). With MintyVault v1.2, all pools of a trade fill in ONE atomic transaction (`[pools…, wallet, state, change, Guanaco fees]`). The signer re-plans from fresh chain reads, checks the slippage floor once, and sends one tx per wallet coin: a buy is always one tx, and a % sell is one tx per token coin held. A later coin's tx failing is reported as a partial fill.
- Commands (DM): `/tokens`, `/price`, `/buy <tok> <tBCH>` → `/confirm`, `/sell <tok> <pct>%` → `/confirm`, `/limit buy|sell`, `/dip <tok> <tBCH each> 10,25,50`, `/tp <tok> <pct each>% 25,50,100`, `/stop <tok> <pct>% <drop>`, `/orders`, `/cancel <n|all>`. Orders are numbered per user (#1, #2, ...; `telegram_orders.num`), never reused or renumbered, so #n always means the same order of that user; `id` is internal only. Triggers are the pool price in sats per token (BCH, not USD). `/vault reset` (empty vault only) re-creates a vault with the current allowlist.
- Orders (`telegram_orders`): buy triggers at price ≤ trigger; sell above = take profit, below = stop. Watcher every 20 s (`ORDER_WATCH_INTERVAL_MS`): one price read per token, one fill per user per tick, min-out = never worse than trigger ± slippage (2%; stops 10%). Cooldown/slippage/signer-offline keep the order open with a note; other refusals fail it and DM the user. Orders expire after 7 days, max 20 open.
- Vault constraints users will feel: each coin holds one token (buying a second token needs a second deposited coin); a coin trades at most once per block; sells max 50% of a holding per trade (top10 tier); buys max ~0.0097 tBCH per trade (loss cap incl. fees).

## Vault v1: instant trades (2026-11-17)

New vaults are MintyVault v1 (see minty-vault `DESIGN.md`): no cooldown, trades chain at 0-conf, and an on-chain budget (top10: 5,000,000 sats lost + 100 trades per 24 h; placeholder) caps what the trading key could ever do. The signer creates them (`POST /new-vault`; it pays ~2,000 sats per vault from its operator wallet = the trading key's P2PKH address, printed at startup) and uses locktime = MTP - 1. `/limits` shows the budget left. Old v0 vaults keep working (balance, withdraw, cooldown trades); `/vault reset` when empty moves a user to v1. A 0-conf overlay in `Market` remembers the coins each trade spent/created for 10 minutes so back-to-back trades don't read stale coins from Electrum.

## Button UI + Smart Wallets (2026-11-17)

`src/telegram/ui.ts`: Unibot-style panels (inline buttons, edited in place, HTML so addresses copy on tap). DMs only; the UI sees commands, ForceReply answers and pasted tokens before the LLM does. User-facing name for a MintyVault is "Smart Wallet" (`WALLET_NOUN` in `src/vault/presets.ts`).

- Home (`/start`, `/menu`): wallets + balances, Buy / Sell / Positions / Limit Orders / Wallets / Deposit / Withdraw / Settings.
- Token panel (paste a 64-hex token id or a name): wallet picker, buy presets (0.001/0.005/0.01/0.05 + custom), Buy, Sell 25/50/100% + custom, Limit/TP/SL builder.
- Many wallets per user (`telegram_wallets`, migrated from `telegram_vaults`; active wallet + slippage + saved withdrawal address in `telegram_user_settings`). New wallet: ⚡ Default (`DEFAULT_GUARDRAILS`: any token, 100% sells, 0.05/trade, 0.25 + 200 trades/day) or 🛠 Custom (buttons). The signer validates guardrails against `SIGNER_MAX_WINDOW_SATS` / `SIGNER_MAX_TRADES_PER_WINDOW`.
- Orders carry `wallet_id`; the watcher trades from that wallet. Text commands with arguments (`/buy TEST 0.001`, `/withdraw confirm`) still work.
- Webhook needs `allowed_updates: ['message', 'callback_query']` (re-run `scripts/telegram-setup.ts`).

## Security review (2026-11-17)

Full report: minty-vault `docs/INTERNAL-REVIEW.md` (threat model, 15 findings, fixes, residual risks). Bot-side tests: `src/telegram/__tests__/security.test.ts` (IDOR + untrusted callback data on the real DB layer). Order triggers need 2 consecutive checks (anti stop-hunt, `confirmTicks`); > 15% price-impact buys need a second tap; button taps are rate-limited (15 / 10 s). Rescue files are self-contained (`minty-rescue-1`: params + redeem script + unlock recipe); `VAULT_OPERATOR_ADDRESS` (the signer's operator wallet) is written into them for `rescue --find`.

## Only one wallet version (2026-11-17)

v0 (per-coin cooldown) and v1 (no change coin) were removed during development; every Smart Wallet is MintyVault v1.1 (records carry `"contract": "MintyVault v1.1"`). Code: vendored `src/vault/vendor/wallet.ts` (+ `allowlist.ts`, `cauldron.ts`, `rescue.ts`), `src/vault/wallet-record.ts`. The old W1/W2 test wallets were withdrawn to their owner and archived first. Removed env: `VAULT_TRADING_PUBKEY`, `VAULT_TIER`, `VAULT_CONFS_PER_LOCK_BLOCK`. Wallet creation requires the signer.

## Withdraw an amount (Smart Wallet v1.3)

📤 Withdraw offers ✅ **Withdraw all** (keyless; works even if Minty is offline), plus 💸 **Some tBCH…** (an amount like `0.005`, or `50%` of the free BCH) and 🪙 **Some <token>…** (a token count, or a %). Partial withdrawals go through the signer's `POST /withdraw` (the covenant's `withdrawSome` needs the trading key). The covenant only lets the money go to the wallet's fixed withdrawal address or back into the wallet, so the endpoint can't be abused to move funds elsewhere.

Limit-order watcher: a trading order fires after its trigger holds on 2 consecutive checks (anti stop-hunt). Once confirmed, it stays armed while the trigger holds. An order too big for the pool waits with the note "price impact too high at this size, waiting" and fills as soon as liquidity allows.

## Minty platform fee (1%)

The fee is `PLATFORM_FEE_BPS` (default 100 = 1%, max 500) of the BCH side of every trade, matching Trojan, BonkBot, Maestro, Unibot and BasedBot, which all charge ~1% per trade.
- **Buys:** the fee comes out of the amount typed (0.02 → ~0.0198 into the pools + 0.0002 fee).
- **Sells:** the fee comes out of the proceeds.

It's paid as one more output of the same atomic trade transaction, to `SIGNER_FEE_ADDRESS` (default: the operator address), placed after the change slot and before any Guanaco fee outputs. Below dust (trades under ~0.000546 BCH) it is waived. It counts toward the wallet's per-trade cap and daily budget like any BCH leaving the wallet. The bot reads the same env var so quotes show it. The signer is the source of truth. Chipnet: buy `1d4e4087…`, sell `48639fe3…`.

## Display currency (Settings → 💱)

Each user picks how prices and values are shown: BCH (default, sats per token), USD, EUR, ARS, BRL, PHP, VES, GBP, JPY or AUD (`telegram_user_settings.currency`, list in `src/telegram/fiat.ts`). It is **display only**: orders, triggers, quotes and the signer stay in BCH/sats, so a trigger never moves when BCH/fiat moves; fiat shows next to the sats (`$0.00002435 (11.9148 sats)`, `0.47 tBCH (≈ $96.79)`).
- Rates: BitPay public rates (all ten, incl. VES), CoinGecko as fallback (no VES); cached 5 min, a last-good rate is kept up to 1 h, after that the screen falls back to BCH and says so. No user data is sent.
- Chipnet: fiat uses the **mainnet** BCH rate and every screen that shows it adds a footer saying so (test coins have no real value).
- Shown on: home, buy picker, token panel (price, liquidity, holding), positions, PnL total, wallets, wallet detail, limit/TP/SL screen, ⏰ orders list, trade results, order confirmations. Text commands (`/orders`, `/limit`, ...) and order notices stay in sats.

## Routing: up to 10 pools per trade

Buys and sells are routed across up to 10 pools (Cauldron + every Guanaco version) in one atomic transaction (`MAX_POOLS_PER_TRADE` in minty-vault, vendored). A pool is only added when the better price beats its extra miner fee (~200-280 bytes each, charged as 300 sats), so small orders stay in one pool. Mainnet study (2026-11-20, minty-vault `docs/history/design-log.md`): vs the old 3-pool cap, +~1-3% at 1 BCH and +5-14% at 5 BCH on tokens with fragmented liquidity. Chipnet: 0.05 tBCH buy through 7 pools in one tx `ed36a501…`, sold back through 7 pools `e1a12b98…`.

## Selling a % (wallets with several coins of a token)

Every buy leaves its tokens in a new coin, so a wallet often holds one token in several coins, and one transaction can trade only one wallet coin. A % sell is `bps` of ALL coins of the token, filled from the largest coin first (`sellSizes` in `src/vault/market.ts`), so most sells are one transaction; a 100% sell uses every coin (one tx each). If finishing the order would need one more coin for under 1% of it, that sliver is skipped (one more tx costs ~1,600 sats of miner fee): the user sells up to 1% less. 100% sells always take every coin. Each coin stays within the wallet's on-chain per-trade cap (`maxSellBps` of that coin).

The signer plans the order with `planOrder` (simulated pool states, Minty's fee and a ~1,600-sat miner fee per tx) and refuses it if the plan is under the request's `minOut`. Every bot sell quote (`/sell`, the sell buttons, limit/stop/take-profit orders) uses `sellQuote`, which runs that same plan, so the slippage floor is always one the signer can meet. A sell too small to cover the network fee is refused in the bot. (Before 2026-11-19 the bot charged one miner fee while the signer charged one per coin, so small sells failed with "price moved".)

## Per-wallet trading keys + circuit breaker (signer)

- **Per-wallet keys** (`src/signer/keys.ts`): each new wallet's trading key is `HMAC-SHA256(SIGNER_MASTER_SECRET, "minty-wallet-key/v1/" + stateCategory)`.
  - The state category is the genesis seed coin's txid, so the key is known before the wallet exists, and nothing per wallet is stored.
  - One leaked wallet key exposes that wallet only, and wallets no longer share a public key on-chain.
  - Every wallet uses a derived key. `SIGNER_TRADING_WIF` is only the operator key that pays for wallet creation. Wallets on the old shared key are no longer supported (development: current version only).
  - **Back up `SIGNER_MASTER_SECRET` offline.** Losing it freezes trading for those wallets; their funds stay withdrawable without any key.
- **Circuit breaker** (`src/signer/breaker.ts`):
  - **Limits:** a rolling hour of total BCH traded (`SIGNER_BREAKER_SATS_PER_HOUR`, default 20 BCH) and trades (`SIGNER_BREAKER_TRADES_PER_HOUR`, 600) across all wallets, plus BCH per wallet per hour. That last limit is the wallet's own daily budget (set by the user at creation), or `SIGNER_BREAKER_WALLET_SATS_PER_HOUR` (3 BCH) if that is higher, so the breaker never blocks what the user allowed.
  - **Tripping overall:** going over the total pauses ALL trading, sends a Telegram alert (`SIGNER_ALERT_BOT_TOKEN` + `SIGNER_ALERT_CHAT_ID`), and saves the pause to `.signer-breaker.json`, so a restart does not unpause.
  - **Tripping one wallet:** that wallet is held for the hour and an alert is sent.
  - **During a pause:** withdrawals keep working.
  - **Resume:** `curl -X POST -H "X-Admin-Secret: $SIGNER_ADMIN_SECRET" http://127.0.0.1:3100/admin/resume`. The admin secret is separate from the bot's secret.
  - **Limit of the breaker:** it can't stop a raw stolen key used outside the signer. Only the wallets' on-chain caps cover that.
- **Chipnet test 2026-11-18:**
  - A new wallet got its own key and traded (`8b50756d…`), W3 kept its old key and traded (`1a8e4023…`), and a forged record was refused.
  - The breaker held one wallet, then paused everything at the limit, and a partial withdrawal still worked while paused (`836e1bc6…`).
  - The bot's secret could not resume, the pause survived a restart, and admin resume restored trading (`d3b93e84…`).

## Stats (public page + per-wallet PnL)

- **Source of truth:** the signer appends every wallet it creates, every trade and every partial withdrawal to `.signer-ledger.jsonl` (`SIGNER_LEDGER_FILE`), right after the broadcast. It's served read-only at `GET /ledger` with the bot's secret, so the bot can't inflate the numbers.
- **Computation** (`src/stats/compute.ts`, pure, tested): wallets created/traded, trades, volume (all time + 24 h, the BCH side of each trade), most-traded tokens by volume, and PnL.
  - PnL is per wallet per token at average cost, with network, DEX and Minty fees included.
  - Open positions are valued at what selling them now would really return (a routed sell quote), not spot × tokens, which overstates big positions.
  - Tokens withdrawn without a sale leave at cost, with no fake loss.
- **Public page:** `GET /stats` (HTML) and `GET /stats.json` on the bot's web server (both runners), cached 60 s. "Minty's ledger", styled after Minty's own art (navy dot-grid backdrop, mint + cyan, thin "piping" seams like her jacket, monospace numbers); redesigned 2026-11-26 because the earlier version looked generic:
  - hero: Minty's portrait and a Telegram-style message from her summing up the last 24 h, plus 24H/7D/30D/All toggles; a four-cell readout (volume + average trade, trades buys/sells, traders + returning, new Smart Wallets) with % change vs the previous period;
  - a daily bar chart (days since launch, 7 to 30) with Volume (buys mint / sells coral, stacked), Trades, New wallets and, if enabled, Fees tabs;
  - a "Live tape" of the latest trades (one line each: time, BUY/SELL, token icon, short wallet, amount; the row links to the explorer), top tokens (volume, trades, traders, buys/sells), and "Where trades fill" (share of volume per DEX pool, from the router's per-venue split recorded by the signer);
  - a live ticker (24 h volume, trades, block height).

  **Images:** Minty's logo (the MINTY token's icon) and token icons come from `assets/` (committed), made once by `scripts/token-icons.ts` from each allowlisted token's BCMR icon. The bot loads them at startup (`src/stats/assets.ts`) and serves `/stats/minty.webp` and `/stats/t/<category>.webp` by exact lookup; it never fetches icon URLs. Tokens without a file show initials. Re-run the script when the allowlist changes. Feed rows in the JSON carry the token `category` for the icon lookup.

  No external scripts or fonts; light and dark mode and phone width work; numbers refresh every minute. Minty fee revenue appears only with `STATS_SHOW_REVENUE=true`. The tape shows shortened wallet addresses, which are public on-chain anyway. Pointing `mintybot.cash` at the bot service gives `mintybot.cash/stats`.
- **PnL is private, in the bot only** (not on the public page or JSON):
  - **📈 PnL** on the home menu (active wallet) or on any wallet's screen shows that wallet's total (realized + open), then per token: holding, cost, worth now, and realized.
  - Owner-only: wallets are looked up by the requesting user, and a forged id falls back to the user's own wallet.
- **History:** stats start from when the ledger was added (2026-11-18). Earlier chipnet test wallets and trades aren't in it.
