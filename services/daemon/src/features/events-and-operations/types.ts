import type {
  Imp,
  ImpAttributes,
  ImpChangeReason,
  ImpEvent,
  ImpEventDetail,
  Operation,
  PrincipalId,
} from '@impz/api';
import type { ChangeSignal, EventLogPage } from '@impz/durable';
import type { Clock } from '@zgeoff/std';
import type { PartCaller, Sight } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import type { Log, Trx } from '../../core/tables/types';
import type { HostCheck } from '../../core/write-imp/ask';

// the imp as an event left it
export interface LoggedImp extends ImpAttributes {
  readonly isHidden: boolean;

  // its live fields, such as RAM in use, are those of the read
  readonly readFull: () => Promise<Imp>;

  // as it was then, and nothing of how it is now
  readonly showThen: (atMs: number) => Imp;
}

type PartEvent = Exclude<
  ImpEvent,
  { readonly ev: 'ImpAdded' | 'ImpChanged' | 'ImpRemoved' | 'Position' | 'Reset' }
>;

type WithoutEnvelope<Event> = Event extends unknown
  ? Omit<Event, 'v' | 'at' | 'seq' | 'logID'>
  : never;

export interface EventPlace {
  readonly seq: number;
  readonly at: Date;
}

export interface LoggedChange extends EventPlace {
  readonly ev: 'ImpChanged';
  readonly imp: LoggedImp;
  readonly reason: ImpChangeReason;
  readonly detail: ImpEventDetail | null;

  // the imp before a change to a field that decides who may see it
  readonly was: LoggedImp | null;
}

// an event of another part, which goes out as its part wrote it
export interface LoggedPartEvent extends EventPlace {
  readonly ev: 'PartEvent';
  readonly body: WithoutEnvelope<PartEvent>;

  // null for an event of no imp, and for one that was logged without it
  readonly imp: LoggedImp | null;
}

export type LoggedEvent =
  | (EventPlace & { readonly ev: 'ImpAdded'; readonly imp: LoggedImp })
  | (EventPlace & { readonly ev: 'ImpRemoved'; readonly imp: LoggedImp })
  | LoggedChange
  | LoggedPartEvent;

export interface EventRouteDeps {
  readonly now: () => number;
  readonly log: Pick<Log, 'info' | 'warn'>;
  readonly events: {
    readonly changes: ChangeSignal;
    readonly readHead: () => Promise<number>;
    readonly readLogID: () => Promise<string>;
    readonly readAfter: (after: number, limit: number) => Promise<EventLogPage<LoggedEvent>>;
  };

  // The imps that the caller may see, with the fields that other parts add. Refuses while impd
  // stops.
  readonly listImps: (sight: Sight) => Promise<Imp[] | Refused>;
  readonly startTimerAt: (fire: () => void, atMs: number) => () => void;
}

// one operation, as its caller reads it
export interface Work {
  readonly id: string;
  readonly createdAtMs: number;
  readonly revision: number;

  // null once the imp is gone, and for work on no imp
  readonly imp: ImpAttributes | null;

  // null for the work that impd starts itself
  readonly startedBy: PrincipalId | null;

  // false once it has ended for its caller
  readonly isOpen: boolean;
  readonly isParked: boolean;

  // whether only a host manager may cancel the work when no imp decides it
  readonly probeHostWork: () => boolean;
  readonly show: () => Operation;
}

interface Works {
  readonly changes: ChangeSignal;

  // null for work that doesn't exist, or that impd keeps to itself
  readonly read: (id: string, trx?: Trx) => Promise<Work | null>;
  readonly list: () => Promise<Work[]>;

  // Runs the check in the transaction of the write, and gives the work as the cancel left it.
  readonly cancel: (id: string, by: HostCheck) => Promise<Operation | Refused>;

  // resolves once the work has ended that this operation began, which can outlive the operation
  readonly waitForEnd: (id: string) => Promise<void>;
}

export interface OperationRouteDeps {
  readonly access: {
    readonly checkHost: (caller: PartCaller, scope: 'manage') => HostCheck;
    readonly isWorkVisible: (sight: Sight, work: Pick<Work, 'imp' | 'startedBy'>) => boolean;

    // the caller as its credential stands in the transaction, or the refusal of one that has ended
    readonly readCaller: (caller: PartCaller, trx: Trx) => Promise<Sight | Refused>;
  };
  readonly clock: Pick<Clock, 'schedule'>;
  readonly works: Works;
}

export type EventAndOperationDeps = EventRouteDeps & OperationRouteDeps;
