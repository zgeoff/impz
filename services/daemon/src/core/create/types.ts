import type { PrincipalId } from '@impz/api';
import type { JsonValue, OperationDefinition, StepContext, UndoContext } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { HeldRecord } from '../turns/types';

export type CreateParams = Record<string, JsonValue>;

export interface CreateSteps {
  readonly setupNetwork: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly copyDisk: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly boot: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly removeUnfinished: (ctx: Readonly<UndoContext<CreateParams>>) => Promise<void>;
}

export type CreateOperation = OperationDefinition<CreateParams, ImpTransaction>;

export interface CreateRequest<TInput> {
  // the create as the caller asked for it, which a retry must match
  readonly params: CreateParams;
  readonly principal: PrincipalId;
  readonly retryKey: string | null;

  // reads what the create needs, such as its image; a retry skips it
  readonly readInput: () => Promise<TInput>;
}

export interface StartedCreate {
  readonly operationId: string;

  // whether the retry key named an earlier create, which this call returns
  readonly isRetry: boolean;
}

export interface ImpCreation<TInput> {
  // Returns once the imp's row and the operation are stored, and goes on with the work
  readonly startCreate: (request: Readonly<CreateRequest<TInput>>) => Promise<StartedCreate>;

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

  // whether the disk could not be grown to its size, so the imp has none that a person could use
  isDiskBroken: boolean;
  readonly timing: { recordMs?: number; cloneMs?: number };
}

export interface CreateDiskSizing {
  readonly db: ImpDatabase;
  readonly readCloneBytes: (id: string) => number;
  readonly growDiskFile: (id: string, bytes: number) => Promise<number>;
  readonly fitFilesystem: (imp: HeldRecord) => Promise<boolean>;
}
