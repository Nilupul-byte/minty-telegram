// Telegram vault commands (DM only; chipnet or mainnet). Plain code, never the
// LLM. None of these hold a key: create is math, balance is a read, withdraw is
// the keyless covenant path that can only pay the user's own address.
//
//   /vault <address>           create your vault (once; the address is permanent)
//   /vault                     show your vault
//   /deposit                   where to send BCH
//   /balance                   what's in the vault
//   /withdraw                  preview; /withdraw confirm sends everything home
//   /tier, /limits             the caps the vault enforces
//   /buy, /sell                handled by trade-commands.ts when the signer is configured
//
// New wallets are minted by the signer (it pays for the wallet's state NFT).
// The button UI (ui.ts) is the main interface; these text commands remain.
import { net } from '../network.js';
import type { VaultBalance, WithdrawPreview, AddressCheck } from '../vault/service.js';
import type { Wallet, WalletJson } from '../vault/wallet-record.js';
import type { TelegramVaultRow } from '../db/index.js';

export interface VaultOps {
  network: string;
  parseAddress(input: string): AddressCheck;
  /** Makes a new Smart Wallet for this withdrawal script (via the signer). */
  newVault(withdrawLockingBytecode: Uint8Array): Promise<Wallet>;
  addresses(v: Wallet): { address: string; tokenAddress: string };
  toJson(v: Wallet): WalletJson;
  fromJson(j: WalletJson): Wallet;
  balance(v: Wallet): Promise<VaultBalance>;
  previewWithdraw(v: Wallet): Promise<WithdrawPreview>;
  withdrawAll(v: Wallet): Promise<string[]>;
  /** Budget left in the current window. */
  budget?(v: Wallet): Promise<{ sats: bigint; trades: bigint; resetsAt: bigint | null } | null>;
}

export interface VaultStore {
  get(userId: number): TelegramVaultRow | null;
  create(row: Omit<TelegramVaultRow, 'created_at'>): boolean;
  /** Chipnet test only. */
  /** false = refused: orders still hold the wallet's funds. */
  remove?(userId: number): boolean;
}

export interface VaultReply {
  text: string;
  document?: { filename: string; content: string; caption: string };
}

export const VAULT_COMMANDS = new Set(['vault', 'deposit', 'balance', 'withdraw', 'tier', 'limits', 'buy', 'sell']);

const EXPLORER_TX = () => net().explorerTx;

export const VAULT_TEXT = {
  get needVault() {
    return `You don't have a vault yet. Create one with your own ${net().addrNoun} address (where withdrawals will always go):

/vault ${net().prefix}:your_address

${net().testCoins ? 'This is a chipnet test with test coins only.' : 'Early release: only deposit what you can afford to lose.'}`;
  },
  get badAddress() { return `That isn't a valid ${net().addrNoun} address. Send it like: /vault ${net().prefix}:qq...`; },
  /** A valid address of the other network. */
  get wrongNetworkAddress() {
    return net().testCoins
      ? `That's a mainnet address. The vault is in a chipnet test right now, so use a chipnet (bchtest:) address. Don't send real BCH.`
      : `That's a chipnet (test network) address. This vault is on Bitcoin Cash mainnet: use a bitcoincash: address.`;
  },
  get chainError() { return `I couldn't reach the ${net().network} node just now. Try again in a minute.`; },
  tradingNotLive: `Trading isn't switched on right now (the signing service isn't configured). You can still create a vault, deposit, check the balance and withdraw.`,
  withdrawEmpty: `Your vault is empty, nothing to withdraw.`,
  withdrawTooSmall: `One of the coins in your vault is too small to withdraw on its own after the network fee. Deposit a bit more and try again.`,
};

function bch(sats: bigint): string {
  const whole = sats / 100_000_000n;
  const frac = (sats % 100_000_000n).toString().padStart(8, '0');
  return `${whole}.${frac} ${net().unit} (${sats.toLocaleString('en-US')} sats)`;
}

function tokenLines(tokens: VaultBalance['tokens']): string {
  return tokens.map(t => `  ${t.amount.toLocaleString('en-US')} of token ${t.category.slice(0, 8)}…${t.nft ? ' (NFT)' : ''}`).join('\n');
}

function capsText(v: Wallet, budget: { sats: bigint; trades: bigint; resetsAt: bigint | null } | null): string {
  const p = v.params;
  const hours = Number(p.windowSeconds) / 3600;
  const lines = [
    `Guardrails your Smart Wallet enforces on-chain${net().testCoins ? ' (chipnet test values)' : ''}:`,
    `- Withdrawals: only to your address, anyone can trigger them, network fee at most ${p.maxWithdrawFee} sats per coin.`,
    `- Per trade: Minty's key can lose at most ${p.maxTradeLossSats.toLocaleString('en-US')} sats of BCH value (price impact + fees).`,
    `- Selling: at most ${Number(p.maxSellBps) / 100}% of a token holding per trade.`,
    `- Budget: at most ${p.maxLossPerWindowSats.toLocaleString('en-US')} sats lost to trading and ${p.maxTradesPerWindow} trades per ${hours === 24 ? 'day' : `${hours} hours`}. Trades are instant (no waiting between them).`,
  ];
  if (budget) {
    const reset = budget.resetsAt ? ` Resets ${new Date(Number(budget.resetsAt) * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC.` : '';
    lines.push(`  Left now: ${budget.sats.toLocaleString('en-US')} sats, ${budget.trades} trades.${reset}`);
  }
  lines.push(`- Buys: ${p.allowAnyToken ? 'any token' : 'only tokens on the allowlist'}. No NFTs.`);
  return lines.join('\n');
}

export async function handleVaultCommand(
  ops: VaultOps, store: VaultStore, ctx: { userId: number; command: string; args: string },
): Promise<VaultReply> {
  const row = store.get(ctx.userId);
  const params = row ? ops.fromJson(JSON.parse(row.params_json) as WalletJson) : null;

  switch (ctx.command) {
    case 'vault': {
      if (row && params && ctx.args.trim().toLowerCase() === 'reset') {
        if (!store.remove) return { text: 'Resetting a vault is not available.' };
        const b = await ops.balance(params);
        if (b.utxoCount > 0) return { text: `Your vault isn't empty. Withdraw first (/withdraw confirm), wait for it to go through, then /vault reset.` };
        if (!store.remove(ctx.userId)) return { text: 'Some of your funds are still in orders. Cancel them (/cancel all), wait a minute for the funds to come back, then withdraw and /vault reset.' };
        return { text: `Vault forgotten (it was empty). Create a new one with /vault ${net().prefix}:your_address` };
      }
      if (row && params) {
        const extra = ctx.args ? `\n\nYou already have a vault. Its withdrawal address is permanent (it's part of the vault's address), so I didn't change anything.` : '';
        return { text: `Your vault (${row.network}):\n${row.vault_address}\n\nWithdrawals always go to:\n${row.withdraw_address}${extra}` };
      }
      if (!ctx.args) return { text: VAULT_TEXT.needVault };
      const check = ops.parseAddress(ctx.args.split(/\s+/)[0]);
      if (!check.ok) return { text: check.reason === 'mainnet' || check.reason === 'chipnet' ? VAULT_TEXT.wrongNetworkAddress : VAULT_TEXT.badAddress };

      const p = await ops.newVault(check.lockingBytecode);
      const { address } = ops.addresses(p);
      const json = ops.toJson(p);
      const typed = ctx.args.split(/\s+/)[0].trim();
      const withdrawAddress = typed.includes(':') ? typed.toLowerCase() : `${net().prefix}:${typed.toLowerCase()}`;
      const created = store.create({
        user_id: ctx.userId, network: ops.network, withdraw_address: withdrawAddress,
        vault_address: address, params_json: JSON.stringify(json),
      });
      if (!created) return handleVaultCommand(ops, store, { ...ctx, args: '' }); // raced with another /vault

      return {
        text: `Your vault is ready (${ops.network} test):
${address}

Only two things can ever happen to funds in it:
1. Withdraw, to ${withdrawAddress} and nowhere else. Anyone can trigger it, even if I'm offline.
2. Trades signed by Minty's key, which must pay back into this same wallet, within the guardrails (/limits).

Trades are instant (0-conf). The wallet's on-chain budget caps what Minty's key could ever lose: ${p.params.maxLossPerWindowSats.toLocaleString('en-US')} sats and ${p.params.maxTradesPerWindow} trades per day.

I'm sending you vault.json. Keep it: with it, the open-source rescue script can withdraw your funds without me.

Next: /deposit`,
        document: {
          filename: 'vault.json',
          content: JSON.stringify({ network: ops.network, vaultAddress: address, withdrawAddress, ...json }, null, 2),
          caption: `Your MintyVault rescue file (${net().network}). Nothing secret in it, but keep it.`,
        },
      };
    }

    case 'buy':
    case 'sell':
      return { text: VAULT_TEXT.tradingNotLive };
  }

  if (!row || !params) return { text: VAULT_TEXT.needVault };

  switch (ctx.command) {
    case 'deposit':
      return {
        text: `Send ${net().testCoins ? 'chipnet tBCH (test coins only)' : 'BCH'} to your vault:
${row.vault_address}

Check it arrived with /balance.`,
      };

    case 'balance': {
      const b = await ops.balance(params);
      if (b.utxoCount === 0) return { text: `Your vault is empty.\n${row.vault_address}\n\nDeposit with /deposit.` };
      return {
        text: `Vault balance:
${bch(b.sats)} in ${b.utxoCount} coin(s)${b.tokens.length ? `\nTokens:\n${tokenLines(b.tokens)}` : ''}

(Includes unconfirmed deposits.)`,
      };
    }

    case 'withdraw': {
      const confirm = ctx.args.trim().toLowerCase() === 'confirm';
      if (!confirm) {
        const w = await ops.previewWithdraw(params);
        if (w.utxoCount === 0) return { text: VAULT_TEXT.withdrawEmpty };
        return {
          text: `This sends everything in your vault to ${row.withdraw_address}:
${bch(w.sats)}${w.tokens.length ? `\n${tokenLines(w.tokens)}` : ''}
minus a network fee (at most ${w.maxFee} sats, usually much less).

To go ahead: /withdraw confirm`,
        };
      }
      let txids: string[];
      try {
        txids = await ops.withdrawAll(params);
      } catch (err) {
        if (err instanceof Error && /too small to withdraw/.test(err.message)) return { text: VAULT_TEXT.withdrawTooSmall };
        throw err;
      }
      if (txids.length === 0) return { text: VAULT_TEXT.withdrawEmpty };
      return { text: `Sent to ${row.withdraw_address}.\n${txids.map(t => EXPLORER_TX() + t).join('\n')}` };
    }

    case 'tier':
    case 'limits':
      return { text: capsText(params, ops.budget ? await ops.budget(params).catch(() => null) : null) };
  }

  return { text: VAULT_TEXT.needVault };
}
