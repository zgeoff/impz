import type { UpstreamSocket } from '@impz/shared/sockets/types';
import type { Server } from 'bun';
import type { Refused } from '../../core/tables/refused';
import type { Check } from '../../core/write-imp/ask';
import type { Imp } from '../../core/write-imp/imp';

// answers with the call that stops the timer
export type StartTimer = (fire: () => void, durationMs: number) => () => void;

// takes the dashboard's session out of a cookie header; null when nothing else is in it
export type StripSessionCookie = (header: string) => string | null;

interface SocketOptions {
  readonly timeoutMs: number;
  readonly startTimer: StartTimer;
  readonly signal: AbortSignal;
}

export type OpenUpstreamSocket = (
  target: string,
  protocols: readonly string[],
  headers: Readonly<Headers>,
  options: SocketOptions,
) => Promise<UpstreamSocket>;

interface RoutedImp {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
  readonly claim?: object | null | undefined;
}

export interface FoundLabel {
  // what the pages and the log lines of a request call the imp
  readonly label: string;
  readonly id: string;

  // null: the imp's own port
  readonly service: string | null;

  // asked of the imp that answers; no gives a 404
  readonly isStill: (imp: RoutedImp) => boolean;
}

export interface ImpRoute extends FoundLabel {
  readonly kind: 'imp';

  // Asked in the imp's turn, before the request wakes it, and again once it runs. A refusal with
  // the code NOT_FOUND gives a 404.
  readonly by?: Check;

  // a public one learns neither the name nor the port
  readonly visitor: 'tailnet' | 'public';
  readonly dropsAuthorization: boolean;

  // The forwarded host becomes the Host the imp sees. Only a listener that tailscaled alone
  // reaches says yes.
  readonly keepsForwardedHost: boolean;

  // ends the request, however long it has run
  readonly until?: AbortSignal;

  // called once, when the request has ended or was refused, also when a step throws
  readonly release?: () => void;
}

export type ProxyRoute =
  | ImpRoute
  | { readonly kind: 'api' }
  | { readonly kind: 'none'; readonly hint: string }
  | { readonly kind: 'unauthorized'; readonly challenge: string }
  | { readonly kind: 'limited'; readonly detail: string; readonly retryAfterS: number };

type PickRoute = (request: Request) => ProxyRoute | Promise<ProxyRoute>;

export interface ListenOnPort {
  readonly port: number;
  readonly hostname?: string;
  readonly tls?: { readonly key: string; readonly cert: string };
  readonly reusePort?: boolean;
  readonly route: PickRoute;
}

export interface ListenOnSocket {
  readonly unix: string;
  readonly route: PickRoute;
}

export interface ProxyListener {
  // null for a Unix socket
  readonly port: number | null;
  readonly close: (how: 'now' | 'after-requests') => Promise<void>;
}

export interface ProxyIngress {
  readonly listen: (options: ListenOnPort | ListenOnSocket) => ProxyListener;
  readonly findLabel: (label: string) => Promise<FoundLabel | null>;

  // the page that the proxy itself answers with, for a listener that isn't the proxy's
  readonly buildErrorPage: (status: number, detail: string) => Response;
}

export interface OpenedGuest {
  readonly imp: {
    readonly id: string;
    readonly name: string;
    readonly project: string | null;
    readonly claim?: object | null | undefined;
    readonly slot: number;
    readonly ip: string;
    readonly httpPort: number;
    readonly servicePorts: Readonly<Record<string, number>>;
  };
  readonly wokeMs: number | null;
  readonly end: () => void;
}

export interface ImpChange {
  readonly before: Imp | null;
  readonly after: Imp | null;
}

export interface ProxyImps {
  readonly listImps: (which: 'shown') => Promise<readonly Imp[]>;
  readonly followImps: (which: 'shown', listener: (change: ImpChange) => void) => () => void;
  readonly readImp: (id: string) => Promise<Imp | null>;

  // Wakes the imp, and counts the request as a use before any wait. It refuses with NOT_FOUND when
  // the imp is gone or the route's check says no, and with any other code while work holds the imp.
  readonly openGuest: (
    route: Pick<ImpRoute, 'id' | 'label' | 'by'>,
    signal: AbortSignal,
  ) => Promise<OpenedGuest | Refused>;
}

export interface ForwardOptions {
  // called once the connection to the target has ended, and maybe again after that
  readonly release: () => void;
  readonly signal: AbortSignal;

  // cuts a WebSocket that is open; the client's own signal can't, once it is upgraded
  readonly until?: AbortSignal;
  readonly wokeMs: number | null;
  readonly formatFailure: (reason: string) => string;

  // null: impd's own API
  readonly route: Pick<
    ImpRoute,
    'label' | 'visitor' | 'dropsAuthorization' | 'keepsForwardedHost'
  > | null;
}

export type Forward = (address: string, options: ForwardOptions) => Promise<Response | undefined>;

export interface SocketData {
  readonly upstream: UpstreamSocket;
  readonly release: () => void;

  readonly pending: (string | ArrayBuffer)[];
  readonly handleEarlyMessage: (event: MessageEvent<string | ArrayBuffer>) => void;
}

export type ProxyServer = Server<SocketData>;
