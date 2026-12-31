import type { Server } from 'bun';
import type { Imp } from '../../core/write-imp/imp';
import type { ImpRoute } from '../../platform/http/proxy/types';
import type { UpstreamSocket } from '../../platform/http/types';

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

  // wakes the imp, and counts the request as a use before any wait
  readonly openGuest: (
    route: Pick<ImpRoute, 'id' | 'label'>,
    signal: AbortSignal,
  ) => Promise<OpenedGuest>;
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
