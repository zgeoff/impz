import type { ImpDatabase } from '../platform/db/open-database';
import type { StorageBackend } from '../vm/storage/storage-backend';
import type { createCaptureOperation } from './capture/create-capture-operation';
import type { HeldCaptureRequest } from './capture/create-held-capture';
import type { MemoryCapture } from './capture/create-memory-capture';
import type { createPausedCapture } from './capture/create-paused-capture';
import type { createSyncedDiskCapture } from './capture/create-synced-disk-capture';
import type { NewImpEgress } from './create/types';
import type { AgentDial } from './drivers/vm/types';
import type { LifeContextDeps } from './life/create-life-context';
import type { StartHookCalls, StartPart } from './life/hooks/types';
import type { StopPart } from './life/stop/types';
import type { Turns } from './turns/create-turns';
import type { HeldImp } from './turns/types';
import type { UseTracker } from './uses/create-use-tracker';
import type { Activity } from './write-imp/read-core-imp';
import type { StoredImp } from './write-imp/stored-imp';

export interface ImpActivity {
  readonly turns: Turns;
  readonly tracker: UseTracker;

  // what a read of an imp shows of both
  readonly activity: Activity;
}

type OperationDeps = Parameters<typeof createCaptureOperation>[0];

export interface CaptureDeps extends Pick<
  OperationDeps,
  'files' | 'transactions' | 'onPublished' | 'findRunner'
> {
  readonly db: ImpDatabase;
  readonly storage: StorageBackend;

  // the guest agent's own freeze, unless a test replaces it
  readonly freezer:
    | {
        readonly freeze: (dial: AgentDial, timeoutMs: number) => Promise<void>;
        readonly thaw: (dial: AgentDial) => Promise<void>;
      }
    | undefined;
  readonly findMemory: () => Pick<MemoryCapture, 'write'> & ReturnType<OperationDeps['findMemory']>;
}

type CaptureDisk = ReturnType<typeof createSyncedDiskCapture>;

type CapturePaused = ReturnType<typeof createPausedCapture>;

export interface Captures {
  readonly captureDisk: (
    imp: HeldImp,
    request: Parameters<CaptureDisk>[1],
  ) => ReturnType<CaptureDisk>;
  readonly capturePaused: (
    imp: HeldImp,
    request: Parameters<CapturePaused>[1],
  ) => ReturnType<CapturePaused>;

  // For memory that a person looks into, of a guest that may hang. Returns the ID of the memory.
  readonly captureDiagnosis: (imp: HeldImp, request: HeldCaptureRequest) => Promise<string>;
}

export interface LifeShares extends Pick<LifeContextDeps, 'readLegacySessions'> {
  // each start asks these one after another, in this order
  readonly startParts: readonly StartPart[];
  readonly stopParts: readonly StopPart[];
  readonly egress: NewImpEgress;
  readonly countSessions: (imp: StoredImp) => Promise<number | undefined>;

  // hears of each imp that is gone
  readonly forget: (id: string) => void;
}

export interface LifeParts extends Pick<
  LifeContextDeps,
  'egress' | 'inners' | 'readLegacySessions'
> {
  readonly startHooks: StartHookCalls;
  readonly readStopParts: () => readonly StopPart[];
  readonly countSessions: LifeShares['countSessions'];

  // takes what the parts do in an imp's life, once, before any imp starts or stops
  readonly join: (shares: LifeShares) => void;
}

export interface CoreReconcilers {
  // Seals the files that wait for it now. Files that nobody runs for are sealed at the next start.
  readonly triggerSeal: () => void;

  // Runs the work with the seals alone: an operation that a restart resumes can wait for a seal, and
  // the other reconcilers start only after recovery has ended.
  readonly withSeals: (work: () => Promise<void>) => Promise<void>;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
}
