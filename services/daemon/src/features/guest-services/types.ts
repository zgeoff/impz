import type { LogCursor, ServiceStatus, ServicesList } from '@impz/agent-protocol';
import type { ServiceDef, ServiceList } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type { Caller } from '../../api/types';
import type { StopWrite } from '../../core/life/stop/types';
import type { Refused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { ImpID, Trx } from '../../core/tables/types';
import type { OpenGuest, UseRequest } from '../../core/uses/types';
import type { Ask } from '../../core/write-imp/ask';
import type { Imp, WritableImp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { Rows } from './generated-tables';

// Which imp, on whose word, and who reads the answer. impd's own work has no caller.
export interface ServiceAsk {
  readonly caller: Caller | null;
  readonly ask: Ask;
}

interface ImpChange {
  readonly before: Imp | null;
  readonly after: Imp | null;
}

type Transact = <T>(
  work: (trx: Trx) => Promise<T | Refused>,
  joined?: Parameters<StopWrite>[0],
) => Promise<T | Refused>;

export interface ImpReads {
  readonly transact: Transact;
  readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
}

export interface GuestDeps extends ImpReads {
  // the caller comes first, because a refusal names only the other imps that it may see
  readonly openGuest: (
    caller: Caller | null,
    ask: Ask,
    how: UseRequest,
  ) => Promise<OpenGuest | Refused>;
  readonly followImps: (which: 'all', listener: (change: ImpChange) => void) => () => void;
  readonly guest: ServiceCalls;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
}

export interface AddressDeps extends ImpReads {
  readonly now: () => number;
  readonly reportReconcileFailure: (row: PendingAddress, error: unknown) => void;
  readonly openTables: OpenTables<Rows['perImp']>;
  readonly writeImp: ImpWriter['writeImp'];
  readonly writeServicePorts: (
    trx: Trx,
    imp: WritableImp,
    ports: Imp['servicePorts'],
  ) => Promise<WritableImp | Refused>;

  // says who holds an address that the core refused, when the caller may see it
  readonly checkAddress: (
    caller: Caller | null,
    trx: Trx,
    imp: Imp,
    wanted: Imp['servicePorts'],
  ) => Promise<Refused | null>;
  readonly inOrder: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  readonly guest: Pick<ServiceCalls, 'isUnchanged'>;
}

export type PendingAddress = Rows['perImp']['unsettled_addresses'];

export interface AddressWork {
  readonly send: (options: AddressSend) => Promise<Refused | null>;
  readonly readGuest: (row: PendingAddress) => Promise<GuestObservation | Refused>;
}

export interface AddressSend {
  readonly attempt: string | undefined;
  readonly beforeSend: (vmID: string) => Promise<Refused | null>;
}

interface GuestObservation {
  readonly vmID: string;
  readonly service: ServiceStatus | undefined;
}

export interface ServiceAddresses {
  readonly runAdd: (
    from: ServiceAsk,
    name: string,
    port: number | undefined,
    work: AddressWork,
  ) => Promise<Refused | null>;
  readonly runRemove: (
    from: ServiceAsk,
    name: string,
    work: AddressWork,
  ) => Promise<Refused | null>;
  readonly settleReservations: (id: ImpID) => Promise<readonly PendingAddress[]>;
  readonly settleObserved: (
    open: readonly PendingAddress[],
    readService: (row: PendingAddress) => Promise<ServiceStatus | undefined>,
    vmID: string,
  ) => Promise<void>;
  readonly readListing: (
    id: ImpID,
    readList: () => Promise<ServiceList | Refused>,
    signal: AbortSignal,
  ) => Promise<ServiceList | Refused>;
}

export type ServiceLogChunk =
  | { readonly kind: 'data'; readonly data: Uint8Array }
  | { readonly kind: 'cursor'; readonly cursor: LogCursor };

export interface ServiceLogStream {
  readonly chunks: () => AsyncGenerator<ServiceLogChunk, void, undefined>;
  readonly close: () => void;
}

// what a caller asks to read: one service's log, or the log of each
export interface ServiceLogsRequest {
  readonly service: string | undefined;
  readonly lines: number;
  readonly follow: boolean;
}

interface LogRequest extends ServiceLogsRequest {
  readonly service: string;
  readonly cursor?: LogCursor | undefined;
}

// The guest agent's protocol, from the drivers. A call throws when the guest gives no answer.
export interface ServiceCalls {
  readonly list: (opened: Pick<OpenGuest, 'dial'>, timeoutMs?: number) => Promise<ServicesList>;

  // the list on which a change of the named service is decided; refused when the guest's agent is
  // too old to change one
  readonly listForChange: (opened: OpenGuest, name: string) => Promise<ServicesList | Refused>;
  readonly prepare: (opened: OpenGuest, name: string, attempt: string) => Promise<Refused | null>;
  readonly readAttempt: (
    opened: OpenGuest,
    name: string,
    attempt: string,
  ) => Promise<ServiceStatus | undefined>;
  readonly add: (
    opened: OpenGuest,
    definition: Readonly<ServiceDef>,
    replace: boolean,
    guard?: ServiceMutationGuard,
  ) => Promise<Refused | null>;
  readonly remove: (
    opened: OpenGuest,
    name: string,
    guard?: ServiceMutationGuard,
  ) => Promise<Refused | null>;
  readonly restart: (opened: OpenGuest, name: string, nonRoot: boolean) => Promise<Refused | null>;
  readonly logs: (
    opened: OpenGuest,
    request: Readonly<LogRequest>,
  ) => Promise<ServiceLogStream | Refused>;

  // true for a thrown error with which the guest says that it changed nothing
  readonly isUnchanged: (error: unknown) => boolean;
  readonly formatSignal: (signal: number) => string | null;
}

interface ServiceMutationGuard {
  readonly attempt: string | undefined;
  readonly nonRoot: boolean;
}
