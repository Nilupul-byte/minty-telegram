# Security policy

Minty is an early release running on Bitcoin Cash mainnet. Only deposit what you can afford to lose.

## Reporting a vulnerability

Please report security issues **privately**, not in a public issue:

- Use GitHub's private vulnerability reporting: the **Security** tab of this repository → **Report a vulnerability**.

Include the file and function, what an attacker can do, and how to reproduce it (a failing test is ideal: see `src/**/__tests__/`). We'll acknowledge reports and credit reporters who want it.

## In scope

- **The signer** (`src/signer/`): anything that makes it sign a trade, withdrawal or order outside its policy, sign for a wallet it shouldn't, leak a key, or bypass the circuit breaker.
- **The bot** (`src/telegram/`, `src/db/`): acting on another user's wallet or order, forged webhook or callback data, anything that misleads a user about what a trade will do.
- **Public endpoints** (`/stats`, `/stats.json`, `/health`, the webhook): data leaks, crashes or resource exhaustion.

The contracts and transaction builders live in [minty-vault](https://github.com/Nilupul-byte/minty-vault) (copied into `src/vault/vendor/`); please report issues in them there.

## Design notes

- The signer is the only process holding keys. The bot sends intents; the signer re-reads the chain, plans, builds, checks and signs on its own.
- Every wallet has its own trading key (`HMAC-SHA256(master secret, wallet id)`).
- On-chain limits cap what a stolen trading key could do, and withdrawing everything never needs a key or Minty.

Known limits are described in [docs/telegram.md](docs/telegram.md#security) and in minty-vault's README ("Trust model and limits").
