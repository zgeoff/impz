import type { Server } from 'bun';
import type { ImpRecord } from '../../db/list-imps';
import type { PublicImp } from '../../db/read-public-imp';
import type { UpstreamSocket } from '../types';

type RoutedIdentity = Pick<ImpRecord, 'id' | 'name' | 'project'>;

export type RoutedAddress = RoutedIdentity & { readonly moveState: string | null };

export interface ResolvedRoute {
  readonly imp: RoutedIdentity;
  readonly service: Readonly<{ name: string; port: number }> | null;
  readonly isStill: (imp: RoutedAddress) => boolean;
}

interface PublicRequest {
  readonly dropAuthorization: boolean;
  readonly release: () => void;
}

export type ProxyRoute =
  | {
      readonly kind: 'imp';
      readonly label: string;
      readonly until?: AbortSignal;
      readonly findLabel?: () => Promise<ResolvedRoute | undefined>;

      // the imp a check already approved; the request goes to it, never to whichever imp holds the label by then
      readonly authorized?: Readonly<RoutedIdentity>;
      readonly public?: PublicRequest;

      // the imp that held the listener's slot when it started; a request gets 404 when the imp the label names has another ID
      readonly ownerId?: string;

      // a tailnet service's socket: the imp comes from its ID, and only while its socket path is this one.
      // The service's forwarded host becomes the Host the imp sees.
      readonly socket?: { readonly impId: string; readonly path: string };
    }
  | { readonly kind: 'api' }
  | { readonly kind: 'none'; readonly hint: string }
  | { readonly kind: 'unauthorized'; readonly challenge: string }
  | { readonly kind: 'limited'; readonly detail: string; readonly retryAfterS: number };

export type ProxyImpRoute = Extract<ProxyRoute, { kind: 'imp' }>;

export interface ProxyListenOptions {
  readonly port: number;
  readonly hostname?: string;
  readonly tls?: { readonly key: string; readonly cert: string };
  readonly reusePort?: boolean;
  readonly route: (request: Request) => ProxyRoute | Promise<ProxyRoute>;
}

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

export type ProxyServer = Server<SocketData>;

export interface ForwardOptions {
  readonly release: () => void;
  readonly signal?: AbortSignal;
  readonly until?: AbortSignal;
  readonly wokeMs: number | null;
  readonly formatFailure: (reason: string) => string;
  readonly toApi: boolean;
  readonly public: Pick<PublicRequest, 'dropAuthorization'> | null;
  readonly forwardsHost: boolean;
  readonly imp: string | null;
}

export type ProxyRequestHandler = (
  request: Request,
  route: ProxyRoute,
  forward: (address: string, options: ForwardOptions) => Promise<Response | undefined>,
  readRoute: (route: ProxyImpRoute) => Promise<ResolvedRoute | undefined>,
) => Promise<Response | undefined>;
