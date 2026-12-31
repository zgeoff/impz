import type { Refused } from '../../core/tables/refused';
import type { ImpID, Trx } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { IdleSleepSettings } from './read-idle-sleep-config';

// what one look at a running guest found
export type Look =
  | { readonly kind: 'skipped' }
  | { readonly kind: 'silent'; readonly cpuMs: number | null; readonly atMs: number }
  | {
      readonly kind: 'answered';
      readonly cpuMs: number | null;
      readonly atMs: number;
      readonly reading: { readonly tcpConnections: number };
    };

interface SleepAttempt {
  readonly id: ImpID;
  readonly lastUseMs: number;
  readonly why: string;
}

export interface IdleSleepDeps {
  readonly settings: IdleSleepSettings;
  readonly imps: Pick<ImpWriter, 'writeImp'>;
  readonly transact: <T>(work: (trx: Trx) => Promise<T | Refused>) => Promise<T | Refused>;

  // Never waits. Refuses an imp that was used after `lastUseMs`, and when any part objects.
  readonly trySleep: (attempt: SleepAttempt) => Promise<Refused | null>;

  // the refusal that parked work gives everyone who wants the imp
  readonly readParked: (id: ImpID) => Refused | null;
}

export type SeenImp = Pick<
  Imp,
  'id' | 'vmID' | 'awakeUntilMs' | 'lastActiveAtMs' | 'lastRequestAtMs' | 'uses'
>;
