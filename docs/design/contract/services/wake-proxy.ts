import type { Check } from '@impz/daemon/host/core/ask';
import type { Imp } from '@impz/daemon/host/core/imp';
import type { ImpID, Log } from '@impz/daemon/host/core/types';
import type { ApiPart } from '../api/api-part';
import type { Feature } from '../core/feature';
import type { Imps } from '../core/imps';

export interface ImpRoute {
  readonly kind: 'imp';
  readonly id: ImpID;

  // null: the imp's own port
  readonly service: string | null;

  // 'impd' costs a running imp no transaction
  readonly by: Check | 'impd';

  // asked of the imp that answers; no gives a 404
  readonly isStill: (imp: Imp) => boolean;

  // a public one learns neither the name nor the port
  readonly visitor: 'tailnet' | 'public';
  readonly dropsAuthorization: boolean;

  // only a way in that Tailscale alone reaches says yes
  readonly keepsForwardedHost: boolean;

  // ends the request, however long it has run
  readonly until?: AbortSignal;

  // called once, when the request has ended or was refused, also when a step throws
  readonly release?: () => void;
}

// impd's own API, on loopback
interface ApiRoute {
  readonly kind: 'api';
}

interface ReadyAnswer {
  readonly kind: 'answer';
  readonly response: Response;
}

export type ProxyRoute = ImpRoute | ApiRoute | ReadyAnswer;

export interface ProxyListener {
  // null for a Unix socket
  readonly port: number | null;
  readonly close: (how: 'now' | 'after-requests') => Promise<void>;
}

export interface Certificate {
  readonly key: string;
  readonly cert: string;
}

interface ListenOnPort {
  readonly hostname: string;
  readonly port: number;
  readonly tls?: Certificate;
}

interface ListenOnSocket {
  readonly unix: string;
}

export type ListenAt = ListenOnPort | ListenOnSocket;

export type PickRoute = (request: Request) => Promise<ProxyRoute>;

export type FoundLabel = Pick<ImpRoute, 'id' | 'service' | 'isStill'>;

export interface WakeProxy extends Feature, ApiPart {
  readonly listen: (at: ListenAt, pick: PickRoute) => ProxyListener;
  readonly findLabel: (label: string) => Promise<FoundLabel | null>;

  // the address of a caller that came through the proxy to the API; each handle works once
  readonly redeemPeer: (handle: string) => string | null;
}

export interface ForwardTo {
  readonly address: string;
  readonly port: number;
  readonly route: ImpRoute | ApiRoute;

  // of the socket that the request came in on; null for a Unix socket
  readonly peerAddress: string | null;

  // for the API alone, which redeems it; null for an imp
  readonly peerHandle: string | null;
  readonly wokeMs: number | null;
}

export interface Forwarded {
  readonly response: Promise<Response>;
  readonly ended: Promise<void>;
  readonly cut: () => void;
}

export interface ProxyAdapters {
  // opens a port or a socket, plain or with a certificate
  readonly serve: (
    at: ListenAt,
    answer: (request: Request, peerAddress: string | null) => Promise<Response>,
  ) => ProxyListener;

  // HTTP and WebSockets to an address
  readonly forward: (request: Request, to: ForwardTo) => Forwarded;
  readonly waitForPort: (address: string, port: number, signal: AbortSignal) => Promise<boolean>;
}

export interface ProxySettings {
  readonly main: ListenAt;

  // each imp has a port of its own: this one plus its slot
  readonly portBase: number;

  // where impd's own API listens on loopback
  readonly apiOrigin: string;

  // the cookies of impd's own pages, which never reach an imp
  readonly privateCookies: readonly string[];
}

export interface WakeProxyDeps {
  readonly imps: Pick<Imps, 'readImp' | 'listImps' | 'openGuest' | 'followImps'>;
  readonly adapters: ProxyAdapters;
  readonly settings: ProxySettings;

  // null when the host has no tailnet name
  readonly readTailnetHostname: () => Promise<string | null>;
  readonly nowMs: () => number;
  readonly log: Log;
}
