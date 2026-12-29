import type { PublicImp } from '../../platform/db/read-public-imp';
import type { UpstreamSocket } from '../../platform/http/types';
import type { ResolvedRoute } from './read-routed-imp';
import type { ProxyListenOptions } from './wake-proxy';

export interface ProxyListener {
  readonly port: number | null;
  readonly close: (how: 'now' | 'after-requests') => Promise<void>;
}

export interface ProxyLabels {
  readonly tailnet: ResolvedRoute;
  readonly public: PublicImp;
}

export interface ProxyIngress {
  readonly listen: (options: ProxyListenOptions) => ProxyListener;
  readonly findLabel: <Scope extends keyof ProxyLabels>(
    label: string,
    scope: Scope,
  ) => Promise<ProxyLabels[Scope] | undefined>;
}

export interface SocketData {
  readonly upstream: UpstreamSocket;
  readonly release: () => void;

  readonly pending: (string | ArrayBuffer)[];
  readonly handleEarlyMessage: (event: MessageEvent<string | ArrayBuffer>) => void;
}
