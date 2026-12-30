import type { Duplex } from 'node:stream';
import type { LogCursor, ServiceStatus, ServicesList } from '@impz/agent-protocol';
import type { ImpState, ServiceDef, ServiceList } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type { Call } from '../../api/types';
import type { StopWrite } from '../../core/life/stop/types';
import type { Refused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { ImpID, Json, Trx } from '../../core/tables/types';
import type { Ask } from '../../core/write-imp/ask';
import type { Imp, WritableImp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { Rows } from './generated-tables';

export interface ServiceRuntime {
  readonly sendToAgent: <T>(
    target: ImpTarget,
    send: (dial: AgentDial, imp: GuestRecord) => Promise<T>,
    feature?: 'services',
  ) => Promise<T>;
  readonly openAgentStream: <T extends { readonly close: () => void }>(
    target: ImpTarget,
    open: (dial: AgentDial) => Promise<T>,
    feature?: 'services',
  ) => Promise<T>;
  readonly readAgent: (
    target: ImpTarget,
    feature?: 'services',
  ) => Promise<{ readonly imp: GuestRecord; readonly dial: AgentDial | null }>;
}

export interface AddressDeps {
  readonly now: () => number;
  readonly reportReconcileFailure: (row: PendingAddress, error: unknown) => void;
  readonly openTables: OpenTables<Rows['perImp']>;
  readonly transact: <T>(
    work: (trx: Trx) => Promise<T | Refused>,
    joined?: Parameters<StopWrite>[0],
  ) => Promise<T | Refused>;
  readonly writeImp: ImpWriter['writeImp'];
  readonly writeServicePorts: (
    trx: Trx,
    imp: WritableImp,
    ports: Imp['servicePorts'],
  ) => Promise<WritableImp | Refused>;
  readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
  readonly checkAddress: (trx: Trx, wanted: Imp['servicePorts'], imp: Imp) => Promise<void>;
  readonly inOrder: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  readonly guest: Pick<ServiceCalls, 'findFailure' | 'buildFailure'>;
}

export type PendingAddress = Rows['perImp']['unsettled_addresses'];

export interface AddressWork {
  readonly send: (options: AddressSend) => Promise<void>;
  readonly readGuest: (row: PendingAddress) => Promise<GuestObservation>;
}

export interface AddressSend {
  readonly attempt: string | undefined;
  readonly beforeSend: (vmId: string | null) => Promise<void>;
}

interface GuestObservation {
  readonly vmId: string | null;
  readonly service: ServiceStatus | undefined;
}

export interface ServiceAddresses {
  readonly runAdd: (
    ask: Ask,
    name: string,
    port: number | undefined,
    work: AddressWork,
  ) => Promise<void>;
  readonly runRemove: (ask: Ask, name: string, work: AddressWork) => Promise<void>;
  readonly settleReservations: (id: ImpID) => Promise<readonly PendingAddress[]>;
  readonly settleObserved: (
    open: readonly PendingAddress[],
    readService: (row: PendingAddress) => Promise<ServiceStatus | undefined>,
    vmId: string | null,
  ) => Promise<void>;
  readonly readListing: (
    id: ImpID,
    readList: () => Promise<ServiceList>,
    signal: AbortSignal,
  ) => Promise<ServiceList>;
}

export type Principal = Call['caller']['principal'];

export type StartTimer = Clock['schedule'];

interface ImpName {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
}

export interface GuestRecord extends ImpName {
  readonly state: ImpState;
  readonly vmId: string | null;
}

export type ImpTarget = (
  | { readonly kind: 'name' | 'none'; readonly name: string }
  | { readonly kind: 'resolved'; readonly imp: ImpName }
) & {
  readonly caller?: Principal;
  readonly scope?: 'read' | 'exec';
  readonly signal?: AbortSignal | undefined;
};

/* @internal */
export interface GuestEvent {
  readonly id: string;
  readonly name: string;
}

export interface GuestEvents {
  readonly subscribe: (listener: (event: GuestEvent) => void) => () => void;
}

export interface AgentDial {
  readonly connect: (port: number, signal?: AbortSignal) => Promise<Duplex>;
}

export type ServiceLogChunk =
  | { readonly kind: 'data'; readonly data: Uint8Array }
  | { readonly kind: 'cursor'; readonly cursor: LogCursor };

export interface ServiceLogStream {
  readonly chunks: () => AsyncGenerator<ServiceLogChunk, void, undefined>;
  readonly close: () => void;
}

interface LogRequest {
  readonly service: string;
  readonly lines: number;
  readonly follow: boolean;
  readonly cursor?: LogCursor | undefined;
}

interface AgentFailure {
  readonly code: string;
  readonly detail: string;
  readonly message: string;
}

export interface ServiceCalls {
  readonly list: (dial: AgentDial, timeoutMs?: number) => Promise<ServicesList>;
  readonly prepare: (dial: AgentDial, name: string, attempt: string) => Promise<void>;
  readonly readAttempt: (
    dial: AgentDial,
    name: string,
    attempt: string,
  ) => Promise<ServiceStatus | undefined>;
  readonly add: (
    dial: AgentDial,
    definition: Readonly<ServiceDef>,
    replace: boolean,
    guard?: ServiceMutationGuard,
  ) => Promise<void>;
  readonly remove: (dial: AgentDial, name: string, guard?: ServiceMutationGuard) => Promise<void>;
  readonly restart: (dial: AgentDial, name: string, nonRoot?: boolean) => Promise<void>;
  readonly logs: (dial: AgentDial, request: Readonly<LogRequest>) => Promise<ServiceLogStream>;
  readonly findFailure: (error: unknown) => AgentFailure | undefined;
  readonly formatSignal: (signal: number) => string | null;
  readonly buildFailure: (code: string, message: string, data?: Json) => Error;
}

interface ServiceMutationGuard {
  readonly attempt: string | undefined;
  readonly nonRoot: boolean;
}
