import type { PublicPart } from '@impz/api/public';
import type { ImpQueries } from '../../../platform/db/open-database';
import type { Refused } from '../../tables/refused';

export interface StopNotice {
  readonly to: 'sleeping' | 'stopped';
  readonly how: 'asked' | 'forced' | 'ifUnused' | 'shutdown' | 'restart';
}

export interface StopTarget {
  readonly id: string;
  readonly name: string;
}

// A stored restart supplies the transaction of the step that stops the imp.
export type StopWrite = (trx?: ImpQueries) => Promise<void>;

export interface StopHooks {
  readonly requiredStopRows?: 'forced';
  readonly beforeStop: (
    imp: StopTarget,
    notice: StopNotice,
    signal: AbortSignal,
  ) => Promise<Error | Refused | StopWrite | null>;
}

export interface MoveOmission {
  readonly count: number;
  readonly what: string;
}

export interface StopPart {
  readonly name: string;
  readonly hooks?: StopHooks;
  readonly hookCodes?: PublicPart['hookCodes'];
  readonly readMoveOmission?: (id: string) => Promise<MoveOmission | null>;
}
