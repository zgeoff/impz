import type { Duplex } from 'node:stream';
import type { JsonValue } from '@bufbuild/protobuf';
import type { PublicPart } from '@impz/api/public';
import type { JoinedTransaction } from '../../../platform/db/with-imp-transaction';
import type { Refused } from '../../tables/refused';

export interface StopNotice {
  readonly guest?: { readonly vmId: string; readonly dial: () => Promise<Duplex> } | null;
  readonly to: 'sleeping' | 'stopped' | 'gone';
  readonly how: 'asked' | 'forced' | 'ifUnused' | 'shutdown' | 'restart';
}

export type OptionalSleepHow = Extract<StopNotice['how'], 'asked' | 'shutdown' | 'ifUnused'>;

export interface StopTarget {
  readonly id: string;
  readonly name: string;
}

// What a feature that asked for a stored stop says when the stop runs, perhaps after a restart:
// none: no feature owns it. holds: its owner still holds the imp. gone: its owner has let the imp go.
export interface StoredStopOwner {
  readonly kind: 'none' | 'holds' | 'gone';
}

// A stored stop supplies the transaction of the step that stops the imp.
export type StopWrite = (trx?: JoinedTransaction) => Promise<void>;

export interface StopHooks {
  readonly requiredStopRows?: 'forced';
  readonly guestForSleep?: true;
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
  readonly requireMovable?: (id: string) => Promise<void>;
  readonly readSnapshotMetadata?: ReadSnapshotMetadata;
}

interface SnapshotAgentDial {
  readonly connect: (port: number, signal?: AbortSignal) => Promise<Duplex>;
}

export type ReadSnapshotMetadata = (
  dial: SnapshotAgentDial,
) => Promise<Readonly<Record<string, JsonValue>>>;
