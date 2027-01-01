import type { ExecServerMessage, ImpRef } from '@impz/api';
import type { Call, Caller } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { OpenGuest, UseRequest } from '../../core/uses/types';
import type { Ask, Check, HostCheck } from '../../core/write-imp/ask';
import type { OpenProgram, ProgramStart, ProgramStream } from '../../services/programs/types';

export type NamedImp = Call['imp'];

interface OpenNeed {
  readonly scope: 'exec' | 'manage';
}

interface CommandAccess {
  readonly checkImp: (caller: Caller, need: OpenNeed) => Check;
  readonly checkHost: (caller: Caller, scope: 'manage') => HostCheck;
  readonly recordCall: (call: OpenedCall) => void;
}

interface OpenedCall {
  readonly procedure: string;
  readonly caller: Caller;

  // what the client called the imp, for a call that found none
  readonly reference: string;
  readonly imp: NamedImp | null;
  readonly startedAtMs: number;
  readonly refusedWith: string | null;
}

// The caller comes first, because a refusal names only the other imps that this caller may see.
export interface FileDeps {
  readonly openGuest: (
    caller: Caller,
    ask: Ask,
    how: UseRequest & { readonly countAs: 'exec'; readonly mode: 'wake' },
  ) => Promise<OpenGuest | Refused>;

  // the guest agent's protocol, from the drivers
  readonly writeFile: (guest: OpenGuest, path: string, content: string) => Promise<Refused | null>;
  readonly removeFile: (guest: OpenGuest, path: string) => Promise<boolean | Refused>;
}

interface AgentExec {
  readonly impID: ImpID;
  readonly name: string;
  readonly caller: Caller;
  readonly tty: boolean;

  // the program alone, because an argument can hold a secret
  readonly command: string;
}

export interface ProgramAccess {
  // also finds an imp that its claim hides
  readonly readImp: (ref: ImpRef) => Promise<NamedImp | null>;

  // runs a check on the imp as it is stored now
  readonly checkStoredImp: (id: ImpID, by: Check) => Promise<Refused | null>;
  readonly access: CommandAccess;
  readonly openProgram: (
    caller: Caller,
    ...opening: Parameters<OpenProgram>
  ) => ReturnType<OpenProgram>;

  // never awaited, and never fails the open
  readonly recordAgentExec: (exec: AgentExec) => void;
  readonly nowMs: () => number;
}

export interface TicketSecrets {
  readonly mint: () => { readonly id: string; readonly text: string; readonly hash: Uint8Array };
  readonly parse: (text: string) => { readonly id: string; readonly hash: Uint8Array } | null;
  readonly isSame: (left: Uint8Array, right: Uint8Array) => boolean;
}

export interface CommandChannels {
  readonly createAckSender: (
    isOpen: () => boolean,
    send: (bytes: number) => void,
  ) => {
    readonly countReceived: (bytes: number) => number;
    readonly sendAcks: (drained: () => Promise<void>) => void;
  };
  readonly createAckWindow: (
    bytes: number,
    isOpen: () => boolean,
  ) => {
    readonly countSent: (bytes: number) => void;
    readonly countAcked: (bytes: number) => void;
    readonly waitForRoom: () => Promise<void>;
    readonly stop: () => void;
  };
  readonly findSignalNumber: (name: string) => number | undefined;
  readonly getSignalName: (number: number) => string;

  // what a client reads of a stream that broke
  readonly buildGuestFailure: (
    error: unknown,
  ) => Omit<Extract<ExecServerMessage, { readonly type: 'error' }>, 'type'>;
}

export interface CommandDeps extends ProgramAccess, FileDeps {
  readonly tickets: TicketSecrets;
  readonly channels: CommandChannels;
}

// who opened the socket; impID is the one imp that a ticket opens, and null without a ticket
export interface ExecGrant {
  readonly caller: Caller;
  readonly impID: ImpID | null;
}

// SSH alone serves files over sftp
export type ClientStart = Exclude<ProgramStart, { readonly kind: 'sftp' }>;

export interface ClientOpening {
  readonly name: string;
  readonly start: ClientStart;
  readonly wakes: boolean;
  readonly needsSetUp: boolean;
  readonly signal: AbortSignal;
}

export type OpenForClient = (opening: ClientOpening) => Promise<ProgramStream | Refused>;
