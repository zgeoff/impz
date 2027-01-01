import type { PrincipalId } from '@impz/api';
import type {
  FinalStepOutput,
  JsonValue,
  OperationDefinition,
  StepContext,
  UndoContext,
} from '@impz/durable';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { DiskOperations } from '../drivers/disk/types';
import type { HeldRecord } from '../turns/types';

export type CreateParams = Record<string, JsonValue>;

// Throws when the caller, as its credential's rows hold it now, may not make this imp from its
// sources.
export type CheckCreate = (queries: ImpQueries) => Promise<void>;

export interface CreateSteps {
  readonly setUpDisk: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly removeUnfinished: (ctx: Readonly<UndoContext<CreateParams>>) => Promise<void>;
  readonly boot: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly finish: (
    ctx: Readonly<StepContext<CreateParams>>,
  ) => Promise<FinalStepOutput<ImpTransaction>>;
}

// How the boot of a create failed. The operation keeps it from the commit that puts the imp in
// `error`, so a restart ends the create with the same reason.
export interface BootFailure {
  readonly code: string;
  readonly message: string;

  // whether the imp stays in `error` for a person to look into
  readonly keepsImp: boolean;
}

// How a create had ended when its clean-up first failed. The operation keeps it while the clean-up
// is tried again, so its caller has one answer.
export interface StuckCreate {
  readonly code: string;
  readonly message: string;
  readonly atMs: number;
}

export type CreateOperation = OperationDefinition<CreateParams, ImpTransaction>;

export interface CreateRequest<TInput> {
  // the create as the caller asked for it, which a retry must match
  readonly params: CreateParams;

  // null when impd makes the imp for its own work
  readonly principal: PrincipalId | null;
  readonly retryKey: string | null;

  // reads what the create needs, such as its image; a retry skips it
  readonly readInput: () => Promise<TInput>;
}

export interface RunCreateRequest<TInput> extends Omit<CreateRequest<TInput>, 'retryKey'> {
  // ends with the imp stopped, without a boot; left out, the imp boots
  readonly start?: 'stopped';

  // cancels the create when it aborts, unless the create's last step has started
  readonly signal?: AbortSignal;

  // takes the operation once its transaction has committed
  readonly onStored?: (operationID: string) => void;
}

export interface StartedCreate {
  readonly operationId: string;

  // whether the retry key named an earlier create, which this call returns
  readonly isRetry: boolean;
}

export interface ImpCreation<TInput> {
  // Returns once the imp's row and the operation are stored, and goes on with the work
  readonly startCreate: (request: Readonly<CreateRequest<TInput>>) => Promise<StartedCreate>;

  // Returns the imp once it runs, and throws what stopped the create
  readonly runCreate: (request: Readonly<RunCreateRequest<TInput>>) => Promise<ImpRecord>;

  // goes on with a create that a restart cut, under its imp's turn
  readonly resumeCreate: (imp: HeldRecord, operationId: string) => Promise<void>;
  readonly steps: CreateSteps;
}

// A create that runs in this process, under its imp's lock
export interface HeldCreate {
  readonly imp: HeldRecord;
  readonly startedAtMs: number;

  // whether a restart cut an earlier run, which may have left part of a disk
  readonly isResumed: boolean;

  // whether this process copied the disk
  hasDisk: boolean;

  // the error that a step ended with, whole, for a caller that waits in this process
  failure: unknown;
  readonly timing: { recordMs?: number; cloneMs?: number };
}

export interface CreateDiskSizing {
  readonly db: ImpDatabase;
  readonly disk: Pick<DiskOperations, 'readDiskBytes' | 'growDisk'>;
  readonly fitFilesystem: (imp: HeldRecord) => Promise<boolean>;
}
