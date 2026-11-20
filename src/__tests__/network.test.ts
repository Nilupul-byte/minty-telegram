import { describe, it, expect } from 'vitest';
import { MAINNET_ACK, net, parseNetwork } from '../network.js';

describe('parseNetwork', () => {
  it('accepts chipnet', () => {
    expect(parseNetwork('chipnet', undefined)).toEqual({ ok: true, network: 'chipnet' });
  });
  it('refuses mainnet without the exact acknowledgement', () => {
    for (const ack of [undefined, '', 'yes', MAINNET_ACK.toUpperCase()]) expect(parseNetwork('mainnet', ack).ok).toBe(false);
  });
  it('accepts mainnet with the acknowledgement', () => {
    expect(parseNetwork('mainnet', MAINNET_ACK)).toEqual({ ok: true, network: 'mainnet' });
  });
  it('refuses anything else', () => {
    for (const v of [undefined, '', 'testnet', 'Mainnet', 'regtest']) expect(parseNetwork(v, MAINNET_ACK).ok).toBe(false);
  });
});

describe('net()', () => {
  it('defaults to chipnet labels', () => {
    expect(net({}).unit).toBe('tBCH');
    expect(net({ VAULT_NETWORK: 'mainnet' }).unit).toBe('tBCH'); // not acknowledged
  });
  it('mainnet labels only when acknowledged', () => {
    const n = net({ VAULT_NETWORK: 'mainnet', MINTY_MAINNET_ACK: MAINNET_ACK });
    expect(n).toMatchObject({ network: 'mainnet', prefix: 'bitcoincash', unit: 'BCH', testCoins: false });
    expect(net({ SIGNER_NETWORK: 'mainnet', MINTY_MAINNET_ACK: MAINNET_ACK }).network).toBe('mainnet');
  });
});
