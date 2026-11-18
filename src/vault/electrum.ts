// One long-lived Electrum connection, instead of cashscript's default
// connect/disconnect around every request. That default races: when one
// request finishes it starts disconnecting, and a request that begins in that
// moment is sent on a closing socket ("Unable to send request to a
// disconnected server"). Seen live 2026-11-17 on /tokens (parallel price
// reads) and /buy. Here we connect once, and on a dropped connection
// reconnect and retry the request once.
import { ElectrumNetworkProvider } from 'cashscript';

const DROPPED = /disconnected|not connected|connection (closed|lost)|socket/i;

export class SteadyElectrumProvider extends ElectrumNetworkProvider {
  private connecting: Promise<void> | null = null;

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

  override async performRequest(name: string, ...parameters: (string | number | boolean)[]): ReturnType<ElectrumNetworkProvider['performRequest']> {
    await this.ensureConnected();
    try {
      return await super.performRequest(name, ...parameters);
    } catch (err) {
      if (!(err instanceof Error) || !DROPPED.test(err.message)) throw err;
      await this.ensureConnected(true);
      return super.performRequest(name, ...parameters);
    }
  }
}
