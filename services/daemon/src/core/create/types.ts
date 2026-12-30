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
