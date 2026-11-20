// One long-lived Electrum connection, instead of cashscript's default
// connect/disconnect around every request. That default races: when one
// request finishes it starts disconnecting, and a request that begins in that
// moment is sent on a closing socket ("Unable to send request to a
// disconnected server"). Seen live 2026-11-17 on /tokens (parallel price
// reads) and /buy. Here we connect once, and on a dropped connection
// reconnect and retry the request once. Every request also has a time limit:
// a connection can die silently (no close event), and then nothing returns.
import { ElectrumNetworkProvider } from 'cashscript';
import { createHash } from 'node:crypto';

const DROPPED = /disconnected|not connected|connection (closed|lost)|socket/i;
const TIMED_OUT = /electrum request timed out/;
const ALREADY = /already (known|in (the )?(mempool|block ?chain))|txn-already|transaction already/i;

/** txid of a raw transaction: double SHA-256, byte-reversed. */
export function txidOf(txHex: string): string {
  const once = createHash('sha256').update(Buffer.from(txHex, 'hex')).digest();
  return Buffer.from(createHash('sha256').update(once).digest()).reverse().toString('hex');
}

export class SteadyElectrumProvider extends ElectrumNetworkProvider {
  private connecting: Promise<void> | null = null;

  /** Per-request limit (ms). Seen live 2026-11-21: a long-lived mainnet connection went silent and a balance read never returned. */
  requestTimeoutMs = 20_000;

  constructor(network: 'chipnet' | 'mainnet', hostname?: string) {
    super(network as never, { ...(hostname ? { hostname } : {}), manualConnectionManagement: true } as never);
  }

  private ensureConnected(force = false): Promise<void> {
    if (force) this.connecting = null;
    this.connecting ??= this.connect().then(() => undefined).catch(err => {
      this.connecting = null;
      throw err;
    });
    return this.connecting;
  }

  /** One request with a time limit: a silently dead socket otherwise waits forever. */
  private timed<T>(p: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`electrum request timed out: ${what}`)), this.requestTimeoutMs); });
    return Promise.race([p, limit]).finally(() => clearTimeout(timer));
  }

  /**
   * Broadcast that never reports a sent transaction as failed. A timeout (or a
   * retry answered "already known") is ambiguous: the tx may be out. Then we
   * ask the server whether it knows the txid; if it does, that's a success.
   * Otherwise the signer would record a failure for a trade that happened, and
   * reuse coins that are already spent.
   */
  override async sendRawTransaction(txHex: string): Promise<string> {
    try {
      return await super.sendRawTransaction(txHex);
    } catch (err) {
      if (!(err instanceof Error) || !(TIMED_OUT.test(err.message) || ALREADY.test(err.message))) throw err;
      const txid = txidOf(txHex);
      const known = await this.performRequest('blockchain.transaction.get', txid).then(() => true, () => false);
      if (known) return txid;
      throw err;
    }
  }

  override async performRequest(name: string, ...parameters: (string | number | boolean)[]): ReturnType<ElectrumNetworkProvider['performRequest']> {
    try {
      await this.timed(this.ensureConnected(), 'connect');
      return await this.timed(super.performRequest(name, ...parameters), name);
    } catch (err) {
      if (!(err instanceof Error) || !(DROPPED.test(err.message) || TIMED_OUT.test(err.message))) throw err;
      // Dropped or silent connection: start a fresh one and retry once. A silent
      // socket still counts as connected (connect() would return at once), so
      // force-close it first.
      if (TIMED_OUT.test(err.message)) {
        const client = (this as unknown as { electrum?: { disconnect(force?: boolean): Promise<unknown> } }).electrum;
        await this.timed(Promise.resolve(client?.disconnect(true)), 'disconnect').catch(() => undefined);
      }
      await this.timed(this.ensureConnected(true), 'reconnect');
      return this.timed(super.performRequest(name, ...parameters), name);
    }
  }
}
