// Guards against a stuck request freezing the bot (seen live on mainnet 2026-11-21).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ElectrumNetworkProvider } from 'cashscript';
import { SteadyElectrumProvider, txidOf } from '../vault/electrum.js';
import { enqueueForUser } from '../telegram/handler.js';

afterEach(() => vi.restoreAllMocks());

describe('SteadyElectrumProvider', () => {
  it('times out a request on a silent connection, force-closes it, reconnects and retries once', async () => {
    const p = new SteadyElectrumProvider('mainnet');
    p.requestTimeoutMs = 50;
    const connect = vi.spyOn(ElectrumNetworkProvider.prototype, 'connect').mockResolvedValue(undefined as never);
    const disconnect = vi.fn().mockResolvedValue(true);
    (p as unknown as { electrum: unknown }).electrum = { disconnect };
    let calls = 0;
    vi.spyOn(ElectrumNetworkProvider.prototype, 'performRequest').mockImplementation(() => (++calls === 1 ? new Promise(() => {}) : Promise.resolve('ok')) as never);
    await expect(p.performRequest('server.ping')).resolves.toBe('ok');
    expect(calls).toBe(2);
    expect(disconnect).toHaveBeenCalledWith(true);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('gives up with an error (never hangs) when the retry is silent too', async () => {
    const p = new SteadyElectrumProvider('mainnet');
    p.requestTimeoutMs = 30;
    vi.spyOn(ElectrumNetworkProvider.prototype, 'connect').mockResolvedValue(undefined as never);
    (p as unknown as { electrum: unknown }).electrum = { disconnect: vi.fn().mockResolvedValue(true) };
    vi.spyOn(ElectrumNetworkProvider.prototype, 'performRequest').mockImplementation(() => new Promise(() => {}) as never);
    await expect(p.performRequest('server.ping')).rejects.toThrow(/timed out/);
  });
});

describe('broadcast after a timeout', () => {
  const RAW_PREFIX = '0200000001';
  const setup = (known: boolean) => {
    const p = new SteadyElectrumProvider('mainnet');
    p.requestTimeoutMs = 30;
    vi.spyOn(ElectrumNetworkProvider.prototype, 'connect').mockResolvedValue(undefined as never);
    (p as unknown as { electrum: unknown }).electrum = { disconnect: vi.fn().mockResolvedValue(true) };
    const seen: string[] = [];
    vi.spyOn(ElectrumNetworkProvider.prototype, 'performRequest').mockImplementation(((name: string, arg: string) => {
      seen.push(name);
      if (name === 'blockchain.transaction.broadcast') return new Promise(() => {}); // the server never answers
      if (name === 'blockchain.transaction.get') return known ? Promise.resolve(arg) : Promise.reject(new Error('No such mempool or blockchain transaction'));
      return Promise.reject(new Error('unexpected ' + name));
    }) as never);
    return { p, seen };
  };
  const hex = RAW_PREFIX + 'ab'.repeat(40);

  it('reports success when the server knows the tx (it went out)', async () => {
    const { p, seen } = setup(true);
    await expect(p.sendRawTransaction(hex)).resolves.toBe(txidOf(hex));
    expect(seen).toContain('blockchain.transaction.get');
  });
  it('reports the failure when the server does not know it', async () => {
    const { p } = setup(false);
    await expect(p.sendRawTransaction(hex)).rejects.toThrow(/timed out/);
  });
  it('txidOf matches the double-SHA256 reversed convention', () => {
    // Bitcoin genesis coinbase tx
    const genesis = '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff4d04ffff001d0104455468652054696d65732030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b206f66207365636f6e64206261696c6f757420666f722062616e6b73ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000';
    expect(txidOf(genesis)).toBe('4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b');
  });
});

describe('per-user queue watchdog', () => {
  it('runs the next job after the wait limit when the previous one never settles', async () => {
    const order: string[] = [];
    void enqueueForUser(991, () => new Promise(() => { order.push('stuck'); }), 40);
    await enqueueForUser(991, async () => { order.push('next'); }, 40);
    expect(order).toEqual(['stuck', 'next']);
  });

  it('still runs jobs strictly one after another when they finish', async () => {
    const order: string[] = [];
    const a = enqueueForUser(992, async () => { await new Promise(r => setTimeout(r, 20)); order.push('a'); });
    const b = enqueueForUser(992, async () => { order.push('b'); });
    await Promise.all([a, b]);
    expect(order).toEqual(['a', 'b']);
  });
});
