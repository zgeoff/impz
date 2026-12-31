import type { ImpRef } from '@impz/api';
import type { BackgroundWork, Clock } from '@zgeoff/std';
import type { Caller } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import type { ImpID, Log } from '../../core/tables/types';
import type { Ask, Check } from '../../core/write-imp/ask';
import type { Imp } from '../../core/write-imp/imp';
import type { OpenProgram, ProgramStart, ProgramStream } from '../../services/programs/types';
import type { AgentForwarding } from './agent-forwarding';

type SshLog = Pick<Log, 'info' | 'warn'>;

export interface HostKeys {
  // makes the folder when it isn't there, for impd alone to read
  readonly prepareFolder: (dataDir: string) => string;
  readonly generateKey: () => string;
  readonly formatFingerprint: (publicKey: Buffer) => string;
}

interface LoginKey {
  readonly caller: Caller;

  // whether the key signed these bytes
  readonly verify: (data: Buffer, signature: Buffer, hash?: string) => boolean;
}

interface ExecNeed {
  readonly scope: 'exec';
}

interface OpenedCall {
  readonly procedure: 'ssh';
  readonly caller: Caller;
  readonly reference: string;
  readonly imp: Pick<Imp, 'id' | 'name' | 'project'> | null;
  readonly startedAtMs: number;
  readonly refusedWith: string | null;
}

interface SshAccess {
  // a listed key is no proof: only its signature is
  readonly readKeyCaller: (publicKey: Buffer) => LoginKey | null;

  // decides on the name alone, before the imp is read
  readonly couldReach: (caller: Caller, reference: string, ref: ImpRef) => boolean;
  readonly decideImp: (caller: Caller, imp: Imp, need: ExecNeed) => Refused | null;
  readonly checkImp: (caller: Caller, need: ExecNeed) => Check;
  readonly recordCall: (call: OpenedCall) => void;
}

export interface GuestTarget {
  readonly network: 'tcp' | 'unix';
  readonly address: string;
}

export type ListenSpec =
  | { readonly network: 'ssh-agent' }
  | { readonly network: 'unix'; readonly path: string }
  | { readonly network: 'tcp'; readonly port: number };

export interface GuestStream {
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

export interface GuestListener {
  readonly path: string | null;
  readonly port: number | null;
  readonly id: string;

  // the number of each client that waits in the guest
  readonly connections: () => AsyncGenerator<number, void, undefined>;
  readonly close: () => void;
}

interface ListenerHandlers {
  readonly deliver: (id: number) => Promise<void>;
  readonly refuse: (id: number) => Promise<void>;
  readonly isFull: () => boolean;
}

export interface GuestChannels {
  readonly runGuestListener: (listener: GuestListener, handlers: ListenerHandlers) => Promise<void>;

  // how many clients one listener relays at once
  readonly maxRelays: number;

  // holds impd's own sockets in the guest, which no forward may reach
  readonly runDir: string;

  // what a client reads of a stream that broke
  readonly formatFailure: (error: unknown) => string;
  readonly findSignalNumber: (name: string) => number | undefined;
  readonly getSignalName: (number: number) => string;
}

interface AwakeGuest {
  // the VM that a listener belongs to
  readonly vmID: string | null;

  // null for an imp that ran already
  readonly wokeMs: number | null;
}

interface GuestUse {
  // null keeps no imp awake
  readonly countAs: 'ssh' | null;
}

// Each call wakes the imp but openAccept, whose listener a sleep ends. The caller comes first,
// because a refusal names only the other imps that this caller may see.
interface GuestCalls {
  // the use ends when the ask's signal aborts, also during the wake
  readonly openGuest: (caller: Caller, ask: Ask, use: GuestUse) => Promise<AwakeGuest | Refused>;
  readonly openProgram: (
    caller: Caller,
    ...opening: Parameters<OpenProgram>
  ) => ReturnType<OpenProgram>;
  readonly openDial: (
    caller: Caller,
    ask: Ask,
    target: GuestTarget,
  ) => Promise<GuestStream | Refused>;
  readonly openListener: (
    caller: Caller,
    ask: Ask,
    spec: ListenSpec,
  ) => Promise<GuestListener | Refused>;

  // takes a waiting client of a listener that this VM still has
  readonly openAccept: (
    caller: Caller,
    ask: Ask,
    client: GuestClient,
  ) => Promise<GuestStream | Refused>;
}

export interface GuestClient {
  readonly listenerID: string;
  readonly id: number;
}

export interface LoginDeps extends GuestCalls {
  // also finds an imp that its claim hides
  readonly readImp: (ref: ImpRef) => Promise<Imp | null>;

  // runs a check on the imp as it is stored now
  readonly checkStoredImp: (id: ImpID, by: Check) => Promise<Refused | null>;
  readonly access: SshAccess;
  readonly channels: GuestChannels;
  readonly nowMs: () => number;
  readonly log: SshLog;
}

export interface SshDeps extends LoginDeps {
  readonly hostKeys: HostKeys;
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly schedule: Clock['schedule'];
}

export interface OpenFailure {
  readonly kind: 'failed';
  readonly code: string;

  // what the client's terminal shows
  readonly reason: string;
}

export interface Login {
  readonly caller: Caller;
  readonly imp: Pick<Imp, 'id' | 'name' | 'project'>;
}

// What one login may open. Each call but closeGuestClient first runs the login's check on the imp
// as it is stored now.
export interface LoginCalls {
  // the imp as the login named it
  readonly name: string;
  readonly checkAccess: () => Promise<OpenFailure | null>;

  // Takes the login's one use of the imp, also for a client that opens no channel. The channels
  // report a failure.
  readonly wakeForLogin: () => Promise<void>;

  // the guest under that use; a call after a reported failure wakes the imp again
  readonly waitForGuest: () => Promise<AwakeGuest | OpenFailure>;

  // the same for a program, whose refusal leaves an audit row
  readonly waitForProgramGuest: () => Promise<AwakeGuest | OpenFailure>;
  readonly readVM: () => Promise<AwakeGuest | OpenFailure>;
  readonly openProgram: (
    start: ProgramStart,
    closed: AbortSignal,
  ) => Promise<ProgramStream | OpenFailure>;
  readonly openDial: (target: GuestTarget) => Promise<GuestStream | OpenFailure>;
  readonly openListener: (spec: ListenSpec) => Promise<GuestListener | OpenFailure>;
  readonly openAccept: (client: GuestClient) => Promise<GuestStream | OpenFailure>;

  // Hangs up on a client that waits in the guest, as impd itself, so it works for a login that has
  // lost its rights.
  readonly closeGuestClient: (client: GuestClient) => Promise<void>;
}

export interface ConnectionContext {
  readonly calls: LoginCalls;
  readonly channels: GuestChannels;
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly log: SshLog;
}

export interface SessionContext extends ConnectionContext {
  readonly sshEnv: readonly string[];
  readonly agent: AgentForwarding;
}
