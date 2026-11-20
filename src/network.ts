// Which BCH network this process runs on, and the labels that follow from it.
//
// Chipnet is the default. Mainnet needs BOTH the network variable set to
// "mainnet" AND MINTY_MAINNET_ACK set to the exact phrase below: the MintyVault
// contracts are a draft and have not had an external audit, so real money is
// a deliberate, spelled-out choice, never a typo or a copied .env.
//
// One process = one network. The bot reads VAULT_NETWORK, the signer
// SIGNER_NETWORK. Everything is read lazily (the signer loads its env file
// after its imports).

export type Network = 'chipnet' | 'mainnet';

export const MAINNET_ACK = 'unaudited-contracts-real-money';

export interface NetInfo {
  network: Network;
  /** cashaddr prefix */
  prefix: 'bchtest' | 'bitcoincash';
  /** Coin label in the UI */
  unit: 'tBCH' | 'BCH';
  /** Explorer link prefix for a txid */
  explorerTx: string;
  /** "chipnet" / "BCH" for prose: "your chipnet address", "your BCH address" */
  addrNoun: string;
  /** True on chipnet: coins have no value */
  testCoins: boolean;
}

const NETS: Record<Network, NetInfo> = {
  chipnet: { network: 'chipnet', prefix: 'bchtest', unit: 'tBCH', explorerTx: 'https://chipnet.chaingraph.cash/tx/', addrNoun: 'chipnet', testCoins: true },
  mainnet: { network: 'mainnet', prefix: 'bitcoincash', unit: 'BCH', explorerTx: 'https://explorer.bitcoinunlimited.info/tx/', addrNoun: 'BCH', testCoins: false },
};

export function netInfo(n: Network): NetInfo { return NETS[n]; }

/**
 * Validates a network setting. `value` is VAULT_NETWORK / SIGNER_NETWORK.
 * Returns the network, or an error to log before refusing to start.
 */
export function parseNetwork(value: string | undefined, ack: string | undefined): { ok: true; network: Network } | { ok: false; error: string } {
  if (value === 'chipnet') return { ok: true, network: 'chipnet' };
  if (value === 'mainnet') {
    if (ack !== MAINNET_ACK) return { ok: false, error: `mainnet needs MINTY_MAINNET_ACK=${MAINNET_ACK} (the vault contracts are an unaudited draft)` };
    return { ok: true, network: 'mainnet' };
  }
  return { ok: false, error: `network must be "chipnet" or "mainnet", got ${JSON.stringify(value ?? '')}` };
}

/**
 * This process's network, for UI labels. Falls back to chipnet whenever the
 * setting is missing or not acknowledged, so a misconfigured process can only
 * ever under-claim (label real coins "tBCH"), and the guards in
 * src/vault/service.ts and src/signer/server.ts refuse to run it anyway.
 */
export function net(env: NodeJS.ProcessEnv = process.env): NetInfo {
  const r = parseNetwork(env.VAULT_NETWORK ?? env.SIGNER_NETWORK, env.MINTY_MAINNET_ACK);
  return NETS[r.ok ? r.network : 'chipnet'];
}
