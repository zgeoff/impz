import type { Imp } from '@impz/api';
import type { OperationRunner } from '@impz/durable';
import type { Clock } from '@zgeoff/std';
import type { LiveCredential } from '../../api/types';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { Access } from '../../services/access/types';

export interface EventRouteDeps {
  readonly access: Pick<Access, 'isHostManager' | 'isImpVisible'>;
  readonly now: () => number;
  readonly imps: {
    readonly events: Pick<ImpEventLog, 'changes' | 'readHead' | 'readLogID' | 'readAfter'>;
    readonly toApi: (imp: ImpRecord) => Promise<Imp>;
    readonly readRecordApi: (imp: ImpRecord, atMs: number) => Imp;
  };
  readonly listCallerImps: (caller: LiveCredential) => Promise<Imp[]>;

  // the views an event shows, with the fields that other parts add
  readonly readEventViews: (listed: Imp[]) => Promise<Imp[]>;
}

// how work stands that a caller asked for, with a failure in the words of the API
export type WorkState =
  | { readonly state: 'running' }
  | { readonly state: 'succeeded'; readonly endedAtMs: number }
  | {
      readonly state: 'failed';
      readonly endedAtMs: number;
      readonly code: string;
      readonly message: string;
    };

export interface OperationRouteDeps {
  readonly access: Pick<Access, 'isOperationVisible' | 'requireAllowed' | 'requireLive'>;
  readonly clock: Pick<Clock, 'schedule'>;
  readonly db: ImpDatabase;
  readonly imps: { readonly listImpRecords: () => Promise<ImpRecord[]> };
  readonly operations: Pick<
    OperationRunner<ImpTransaction>,
    'cancel' | 'readParked' | 'listParked' | 'failParked'
  >;

  // the kinds of work that other features run for a caller, who may read and cancel it
  readonly askedKinds: readonly string[];

  // the kinds of work that starts and ends the VM of an imp, for a caller or for impd itself
  readonly lifeKinds: readonly string[];

  // How the work stands that stored this operation first. It can go on after the operation, and end
  // otherwise. Null for work that impd didn't begin since its start.
  readonly readWork: (operationID: string) => WorkState | null;

  // resolves once that work has ended
  readonly waitForWork: (operationID: string) => Promise<void>;
}

export type EventAndOperationDeps = EventRouteDeps & OperationRouteDeps;
