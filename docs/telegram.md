# How Minty on Telegram works

Features, security rules and operations for the bot and the signer. The contracts themselves are documented in [minty-vault](https://github.com/Nilupul-byte/minty-vault) (`README.md`, `DESIGN.md`).

## Processes

| Process | Holds | Does |
|---|---|---|
| Bot (`npm run bot`) | no key | Telegram webhook, button UI and text commands, quotes from the chain, the orders table, the order watcher, `/stats`. Sends trade *intents* to the signer |
| Signer (`npm run signer`) | every wallet's trading key, the operator key | Private network + shared secret. Re-reads wallet and pools from the chain, checks its policy, plans, builds, VM-checks, signs and broadcasts. Appends every action to its ledger |
| MintyVault covenant (on-chain) | the funds | Per-trade loss cap, daily budget, max sell %, token allowlist, fixed withdrawal address, keyless withdraw-all |
| Minty answer service (separate repo) | no wallet key | Answers questions with Minty's persona (`POST /api/telegram/answer`) |

The signer never signs a transaction the bot built. A compromised bot can only ask for trades the signer's policy and the contract both allow.

## Networks

One process runs one network. `src/network.ts` holds the gate and every network label:

- The signer (`SIGNER_NETWORK`) and the bot (`VAULT_NETWORK`) default to chipnet. Mainnet needs `mainnet` **and** the acknowledgement variable `MINTY_MAINNET_ACK` (see `.env.example`). Anything else: the signer exits and the bot turns Smart Wallets off.
- `net()` gives the coin label (tBCH/BCH), address prefix, explorer and the welcome-screen risk note. Withdrawal addresses must be on the bot's network; the signer refuses a fee address of the wrong network.
- Mainnet and chipnet run as separate deployments with separate keys.

## Smart Wallets

A Smart Wallet is a MintyVault covenant plus a state NFT that carries its daily budget. Users can have several; one is active.

- **Creating one:** the user gives a withdrawal address (it becomes part of the wallet's address, so it can never change) and picks ⚡ Default or 🛠 Custom guardrails. Default (`DEFAULT_GUARDRAILS`, `src/vault/presets.ts`): any token, sells up to 100%, 0.5 BCH per trade, 5 BCH and 200 trades per day. The signer creates the wallet (`POST /new-vault`), paying the small genesis cost from its operator wallet, and checks the guardrails against its own bounds.
- **Trading key:** `HMAC-SHA256(SIGNER_MASTER_SECRET, "minty-wallet-key/v1/" + stateCategory)`. The state category is the genesis coin's txid, so the key exists before the wallet does and nothing per wallet is stored. One leaked wallet key exposes only that wallet.
- **Withdraw:** ✅ *Withdraw all* is the covenant's keyless path: it works even with Minty offline. *Some BCH* / *Some tokens* go through the signer (`POST /withdraw`), and the covenant still only pays the fixed withdrawal address or the wallet itself.
- **Rescue file:** a self-contained JSON (`minty-rescue-1`: parameters, redeem script, unlock recipe) sent at creation and on request. With it, or with just the withdrawal address and minty-vault's `rescue --find`, anyone can rebuild the keyless withdrawal from the chain alone.
- **Archive:** only for an empty wallet with no funds left in orders (open, or cancelled with coins still on the way back).
- **One contract version at a time:** records carry their contract version. At startup the bot retires (archives) wallets from an older version and closes their open orders; their funds stay withdrawable with the keyless rescue.

## Trading

- **Venues:** Cauldron and every Guanaco version. Pools come from Cauldron's indexer, on mainnet also from an on-chain scan (`vendor/discovery.ts`), plus `VAULT_EXTRA_POOLS`. Pool coins are always read from Electrum: discovery can only point at a pool, never invent one.
- **Routing:** each order goes to the best single pool, or is split across up to 10 pools when the better price beats the extra miner fee. All pools of a trade fill in one atomic transaction.
- **Minty's fee:** `PLATFORM_FEE_BPS` (default 100 = 1%, max 500) of the BCH side of each trade, paid as one more output of the same transaction to `SIGNER_FEE_ADDRESS`. Waived below dust. It counts toward the wallet's per-trade cap and budget. The bot reads the same variable so quotes show it; the signer is the source of truth.
- **Selling a %:** every buy leaves its tokens in a new coin, and one transaction spends one wallet coin. A % sell is that share of *all* coins of the token, filled largest coin first (`sellSizes`), one transaction per coin. Every sell quote uses `sellQuote`, the same plan the signer checks its minimum against.
- **Slippage:** 2% by default (Settings). Buys that move the price by more than 15% need a second tap.
- **Chain clock:** trades use locktime = median time past - 1, and the daily budget runs on that clock. Trades chain at 0-conf; a short-lived overlay in `Market` remembers coins just created so back-to-back trades don't read stale coins.

## Limit orders

Limit buys (`/limit buy`, `/dip`, 🟢 Dip) and take-profits (`/limit sell`, `/tp`, 💰 TP) are **MintyOrder coins** (minty-vault `contracts/MintyOrder.cash`).

- **Placing** moves the funds from the wallet into the order coin. It is a budgeted wallet trade (same per-trade cap and daily budget as a spot trade). The bot writes the order row, with its coins and its wallet, only after the signer placed it.
- **Filling:** the watcher (every 20 s) fires an order only after its trigger holds on 2 consecutive checks, then asks the signer to fill it through the pools. The contract only lets a fill pay the wallet at least the order's price. Anyone else may fill it too.
- **Cancel / expiry:** the watcher asks the signer to return the coin to the wallet. If Minty is gone, the owner's keyless `refund()` opens 144 blocks after placement.
- **Fee:** Minty's 1% is charged at the fill, never at placement. Placing, cancelling and refunding cost only network fees.
- Orders are numbered per user (#1, #2, ...), never reused. They expire after 7 days; 20 may be open at once. Price alerts never trade.
- Stop-losses are not offered: an order that sells below the market can't be a safe on-chain offer.

## Interfaces

- **Buttons (DMs):** `/start` or `/menu` opens the home panel: wallets and balances, Buy, Sell, Positions, Limit Orders, Wallets, Deposit, Withdraw, Settings, PnL. Pasting a token id or name opens its panel with one-tap buys and sells, a price chart and the order builder.
- **Text commands (DMs):** `/tokens`, `/price`, `/buy <token> <BCH>` and `/sell <token> <pct>%` (quote, then `/confirm` within 2 minutes), `/limit buy|sell`, `/dip`, `/tp`, `/orders`, `/cancel <n|all>`. Orders placed by text are tied to the wallet that was active.
- **Groups:** Minty answers only an @mention or a reply to her. Wallet commands answer "DM me". Only `/minty_on` / `/minty_off` (group admins) work bare; other commands need `/cmd@BotName`. Privacy mode must be off in BotFather for @mentions to arrive.
- **Display:** amounts are in raw token units internally; screens show whole tokens using each token's published decimals. Prices can be shown in BCH or one of 9 fiat currencies (display only: triggers and the signer stay in sats). Token icons are Telegram custom emoji when the bot owner has Telegram Premium, else 🪙.

## Stats and PnL

- **Source:** the signer's append-only ledger (`SIGNER_LEDGER_FILE`): every wallet created, trade, order action and partial withdrawal, written right after broadcast. The bot reads it at `GET /ledger` with its secret, so it can't inflate the numbers.
- **Public page:** `GET /stats` and `/stats.json`, cached 60 s. Volume, trades, traders, new wallets, top tokens, where trades fill, and a live tape with shortened (public on-chain) wallet addresses. Minty's fee revenue only with `STATS_SHOW_REVENUE=true`. Icons are served from `assets/` (made by `scripts/token-icons.ts`); the page never fetches remote URLs and loads no external scripts or fonts.
- **PnL is private:** only in the bot, per wallet per token at average cost, fees included. Open positions are valued at what selling them now would return.

## Security

- **Webhook:** every request must carry `X-Telegram-Bot-Api-Secret-Token` (constant-time compare), else 401. Body capped at 1 MB. `update_id` dedupe covers Telegram retries.
- **Identity:** users and chats are keyed by numeric id, never username. Every wallet and order lookup is scoped to the requesting user. Button callback data is untrusted: size-capped, validated, and taps are rate-limited (15 per 10 s).
- **One request per user at a time:** a user's actions queue (a double-tapped withdraw can't race), with a 2-minute watchdog so one stuck read can't freeze a chat. Every Electrum request has a 20 s limit with reconnect.
- **Signer policy:** its key must own the wallet, the allowlist root must match, the token must be allowed, the amount within `SIGNER_MAX_BUY_SATS` and trades per wallet per day. The token allowlist (`SIGNER_ALLOWLIST`) must equal the bot's `VAULT_ALLOWLIST`; when it changes, the old list moves to `SIGNER_ALLOWLIST_PREVIOUS` so wallets made with it keep trading.
- **Circuit breaker** (`src/signer/breaker.ts`): a rolling hour of total BCH traded and trades across all wallets, plus BCH per wallet per hour (never below the wallet's own daily budget). Over the total, all trading pauses, a Telegram alert goes out and the pause survives restarts; over a wallet's limit, that wallet is held for the hour. Withdrawals keep working during a pause. Resume: `POST /admin/resume` with `X-Admin-Secret` (separate from the bot's secret).
- **Prompt injection:** the Q&A model has no tools and never touches wallet code.
- **Known limits:** the breaker can't stop a stolen key used outside the signer; only the wallets' on-chain caps cover that. Losing `SIGNER_MASTER_SECRET` freezes trading (funds stay withdrawable without any key), so back it up offline.

## Deploying

Run the bot and the signer as two services from this repo; `npm start` (`scripts/start.sh`) picks one from `RAILWAY_SERVICE_NAME` or `MINTY_ROLE` (`signer` / `bot`).

- **Signer:** no public address, reachable only by the bot on a private network (`SIGNER_HOST=::` to listen there). Give it persistent storage for `SIGNER_LEDGER_FILE` and `SIGNER_BREAKER_FILE`.
- **Bot:** a public HTTPS address for the webhook and `/stats`, persistent storage for `BOT_DB_PATH`, and `SIGNER_URL` pointing at the signer's private address.
- Set the variables from `.env.signer.example` / `.env.example`, then run `npm run telegram:setup` with the bot's public URL.
- Run one deployment per network, each with its own keys. Never run two signers with the same keys.

## Operations

- **Go live:** create the bot in BotFather (`/setprivacy` → Disable), set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (`openssl rand -hex 32`) and `MINTY_PUBLIC_BASE_URL`, then `npm run telegram:setup` (`--info` shows the pending count and last error). `DRY_RUN_TELEGRAM=true` logs replies instead of sending.
- **Vendor sync:** contract or builder changes happen in minty-vault; `npm run sync-vault` copies them into `src/vault/vendor/`, and a test fails if the copy drifts.
- **Token icons:** `scripts/token-emoji.ts` (custom emoji set, ids in `src/telegram/token-emoji.json`) and `scripts/token-icons.ts` (the `assets/` files for `/stats`). Both need `sharp`, installed with `--no-save` so it never ships in the deploy.
- **Speed:** pool reads are shared for 15 s, lists use prices cached up to 10 min and refreshed in the background, and anything that becomes a trade or an order reads the chain fresh. The signer never caches.
