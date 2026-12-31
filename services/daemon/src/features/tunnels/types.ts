import type { ImpRef } from '@impz/api';
import type { Call, Caller } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { OpenGuest, UseRequest } from '../../core/uses/types';
import type { Ask, Check } from '../../core/write-imp/ask';
import type { TunnelChannels } from './tunnel-channels';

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
  readonly recordRefusal: (procedure: string, reference: string, code: string) => void;
  readonly readImpID: (reference: string) => Promise<ImpID | Refused>;
  readonly openDial: (
    impID: ImpID,
    target: TunnelDialTarget,
    reference: string,
  ) => Promise<TunnelStream | Refused>;
  readonly openListener: (
    impID: ImpID,
    spec: TunnelListenSpec,
    reference: string,
  ) => Promise<TunnelListener | Refused>;

  // without a reference, impd takes the client to close it, and asks nobody's rights
  readonly openAccept: (
    impID: ImpID,
    listener: string,
    connection: number,
    reference?: string,
  ) => Promise<TunnelStream | Refused>;
  readonly owner: string | null;
}

export type TunnelAccess = (caller: Caller, signal: AbortSignal) => Omit<TunnelBackend, 'owner'>;

export type NamedImp = Call['imp'];

interface OpenedCall {
  readonly procedure: string;
  readonly caller: Caller;

  // what the client called the imp, for a call that found none
  readonly reference: string;
  readonly imp: NamedImp | null;
  readonly startedAtMs: number;
  readonly refusedWith: string | null;
}

// the guest agent's protocol, from the drivers
interface GuestCalls {
  readonly dial: (guest: OpenGuest, target: TunnelDialTarget) => Promise<TunnelStream | Refused>;
  readonly listen: (guest: OpenGuest, spec: TunnelListenSpec) => Promise<TunnelListener | Refused>;
  readonly accept: (
    guest: OpenGuest,
    listener: string,
    connection: number,
  ) => Promise<TunnelStream | Refused>;
}

interface TunnelNeed {
  readonly scope: 'exec';
}

export interface TunnelDeps {
  // also finds an imp that its claim hides
  readonly readImp: (ref: ImpRef) => Promise<NamedImp | null>;

  // runs a check on the imp as it is stored now
  readonly checkStoredImp: (id: ImpID, by: Check) => Promise<Refused | null>;
  readonly access: {
    readonly checkImp: (caller: Caller, need: TunnelNeed) => Check;
    readonly recordCall: (call: OpenedCall) => void;
  };

  // The caller comes first, because a refusal names only the other imps that this caller may see.
  readonly openGuest: (
    caller: Caller,
    ask: Ask,
    how: UseRequest & { readonly countAs: 'tunnel' | null; readonly mode: 'wake' | 'wait' },
  ) => Promise<OpenGuest | Refused>;
  readonly guest: GuestCalls;
  readonly channels: TunnelChannels;
  readonly nowMs: () => number;
}
