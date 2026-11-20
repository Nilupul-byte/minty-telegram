// Fresh secrets for a mainnet deployment, written to two git-ignored files:
//   .env.signer.mainnet   signer: operator key, master secret, shared + admin secrets
//   .env.mainnet          bot: webhook secret, shared secret (bot token left blank)
//
//   npx tsx scripts/mainnet-secrets.ts
//
// Never overwrites an existing file (a lost master secret = wallets that can
// no longer trade; funds stay safe through the keyless withdraw). Prints only
// public values (the operator address). Copy the values into the mainnet
// Railway project, then back the master secret up OFFLINE.
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { encodeCashAddress, encodePrivateKeyWif, generatePrivateKey, hash160, secp256k1, binToHex } from '@bitauth/libauth';
import { MAINNET_ACK } from '../src/network.js';

const SIGNER_FILE = '.env.signer.mainnet';
const BOT_FILE = '.env.mainnet';

for (const f of [SIGNER_FILE, BOT_FILE]) {
  if (existsSync(f)) { console.error(`${f} already exists: refusing to overwrite it.`); process.exit(1); }
}

const operatorPriv = generatePrivateKey(() => new Uint8Array(randomBytes(32)));
const operatorPub = secp256k1.derivePublicKeyCompressed(operatorPriv);
if (typeof operatorPub === 'string') throw new Error(operatorPub);
const operatorAddress = (encodeCashAddress({ prefix: 'bitcoincash', type: 'p2pkh', payload: hash160(operatorPub) }) as { address: string }).address;

const hex = (n: number) => binToHex(new Uint8Array(randomBytes(n)));
const shared = hex(32);

const signerEnv = `# Mainnet signer (generated ${new Date().toISOString().slice(0, 10)}). NEVER commit. Back up SIGNER_MASTER_SECRET offline.
SIGNER_NETWORK=mainnet
MINTY_MAINNET_ACK=${MAINNET_ACK}
SIGNER_TRADING_WIF=${encodePrivateKeyWif(operatorPriv, 'mainnet')}
SIGNER_MASTER_SECRET=${hex(32)}
SIGNER_SHARED_SECRET=${shared}
SIGNER_ADMIN_SECRET=${hex(32)}
# Operator (pays for wallet creation; fee address by default): ${operatorAddress}
SIGNER_FEE_ADDRESS=
SIGNER_ALLOWLIST=
`;

const botEnv = `# Mainnet bot (generated ${new Date().toISOString().slice(0, 10)}). NEVER commit.
VAULT_NETWORK=mainnet
MINTY_MAINNET_ACK=${MAINNET_ACK}
TELEGRAM_BOT_TOKEN=
TELEGRAM_WEBHOOK_SECRET=${hex(32)}
SIGNER_SHARED_SECRET=${shared}
VAULT_OPERATOR_ADDRESS=${operatorAddress}
VAULT_ALLOWLIST=
`;

writeFileSync(SIGNER_FILE, signerEnv, { mode: 0o600 });
writeFileSync(BOT_FILE, botEnv, { mode: 0o600 });
console.log(`Wrote ${SIGNER_FILE} and ${BOT_FILE} (mode 600).`);
console.log(`Mainnet operator address (fund it to create wallets): ${operatorAddress}`);
