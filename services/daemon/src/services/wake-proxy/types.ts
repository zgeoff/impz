import type { ImpRecord } from '../../platform/db/list-imps';
import type { ProxyListenOptions } from '../../platform/http/proxy/types';

export type StartSocket = (
  path: string,
  route: ProxyListenOptions['route'],
) => { readonly stop: (closeActive: boolean) => Promise<void> };

export interface ProxySockets {
  readonly syncSockets: (imps: readonly ImpRecord[]) => Promise<void>;
  readonly readSocketPath: (impId: string) => string | null;

  // closes the imp's socket and its open connections; the next sync may serve a new one
  readonly closeSocket: (impId: string) => Promise<void>;
  readonly stopSockets: () => Promise<void>;
}

export interface ImpIdentity {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
}

export interface GuestAddress extends ImpIdentity {
  readonly ip: string;
  readonly httpPort: number;
  readonly servicePorts: Readonly<Record<string, number>>;
  readonly claim?: object | undefined;
}

export interface ResolvedProxyImp {
  readonly imp: ImpIdentity;
  readonly service: { readonly name: string; readonly port: number } | null;
  readonly isStill: (imp: GuestAddress) => boolean;
}

export interface PublicRequest {
  readonly dropAuthorization: boolean;
  readonly release: () => void;
}

export interface ImpRoute {
  readonly label: string;
  readonly public: PublicRequest | null;
  readonly forwardsHost: boolean;
  readonly until?: AbortSignal;
  readonly resolve: () => ResolvedProxyImp | undefined | Promise<ResolvedProxyImp | undefined>;
}

export type BuildErrorPage = (status: number, detail: string, title?: string) => Response;
