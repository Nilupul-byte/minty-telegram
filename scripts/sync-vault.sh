#!/bin/sh
# Copy the Smart Wallet contracts + helpers from the minty-vault repo (the
# source of truth: contracts, tests, audit). Re-run whenever they change;
# src/vault/__tests__/vault.test.ts fails if the copies drift.
set -e
SRC="${MINTY_VAULT_DIR:-$(dirname "$0")/../../minty-vault}"
DST="$(dirname "$0")/../src/vault/vendor"
rm -rf "$DST"
mkdir -p "$DST"
cp "$SRC/contracts/MintyVault.json" "$DST/MintyVault.json"
cp "$SRC/contracts/MintyVaultState.json" "$DST/MintyVaultState.json"
cp "$SRC/contracts/MintyOrder.json" "$DST/MintyOrder.json"
cp "$SRC/src/pools.ts" "$DST/pools.ts"
cp "$SRC/src/router.ts" "$DST/router.ts"
cp "$SRC/src/discovery.ts" "$DST/discovery.ts"
cp "$SRC/src/allowlist.ts" "$DST/allowlist.ts"
# Contract artifacts sit next to the code in the vendor dir.
sed "s|'../contracts/|'./|g" "$SRC/src/wallet.ts" > "$DST/wallet.ts"
sed "s|'../contracts/|'./|g" "$SRC/src/rescue.ts" > "$DST/rescue.ts"
sed "s|'../contracts/|'./|g" "$SRC/src/order.ts" > "$DST/order.ts"
echo "Synced from $SRC"
