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
}
