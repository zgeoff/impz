import type { Caller } from '../../api/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';

export interface TunnelStream {
  readonly write: (data: Uint8Array) => void;
  readonly drained: () => Promise<void>;
  readonly end: () => void;
  readonly events: () => AsyncGenerator<
    { readonly type: 'data'; readonly data: Uint8Array } | { readonly type: 'eof' },
    void,
    undefined
  >;
  readonly close: () => void;
}

export interface TunnelListener {
  readonly path: string | null;
  readonly port: number | null;
  readonly id: string;
  readonly connections: () => AsyncGenerator<number, void, undefined>;
  readonly close: () => void;
}

export type TunnelListenSpec =
  | { readonly network: 'tcp'; readonly port: number }
  | { readonly network: 'unix'; readonly path: string | null };

export interface TunnelDialTarget {
  readonly network: 'tcp';
  readonly address: string;
}

export interface TunnelBackend {
  readonly recordRefusal: (procedure: string, reference: string, error: unknown) => void;
  readonly readImpId: (reference: string) => Promise<string>;
  readonly openDial: (
    impId: string,
    target: TunnelDialTarget,
    reference: string,
  ) => Promise<TunnelStream>;
  readonly openListener: (
    impId: string,
    spec: TunnelListenSpec,
    reference: string,
  ) => Promise<TunnelListener>;
  readonly openAccept: (
    impId: string,
    listener: string,
    connection: number,
    reference?: string,
  ) => Promise<TunnelStream>;
  readonly owner: string | null;
}

export type TunnelAccess = (caller: Caller, signal: AbortSignal) => Omit<TunnelBackend, 'owner'>;

export interface TunnelImps {
  readonly readImpRecord: (reference: string) => Promise<ImpRecord | undefined>;
  readonly readImp: (target: Readonly<ImpTarget>) => Promise<{ readonly id: string }>;
  readonly openDial: (
    impId: string,
    target: TunnelDialTarget,
    kind: 'tunnel',
    imp: Readonly<ImpTarget>,
  ) => Promise<TunnelStream>;
  readonly openListener: (
    impId: string,
    spec: TunnelListenSpec,
    kind: null,
    imp: Readonly<ImpTarget>,
  ) => Promise<TunnelListener>;
  readonly openAccept: (
    imp: Readonly<ImpTarget>,
    listener: string,
    connection: number,
    kind: 'tunnel',
  ) => Promise<TunnelStream>;
}
