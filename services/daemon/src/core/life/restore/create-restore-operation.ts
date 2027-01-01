import { defineOperation, readOperation } from '@impz/durable';
import type { OperationRunner, OperationStep, UndoContext } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { readImpById } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { RESTORE_KIND } from '../../../platform/db/operations/constants';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { DiskOperations, StageMark, WorkID } from '../../drivers/disk/types';
import type { ObservedImpFact } from '../../state/types';
import { writeImpFact } from '../../state/write-imp-fact';
import type { FilesID, ImpID } from '../../tables/types';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import { requireUncutBoot } from '../boot/require-uncut-boot';
import { runAfterBoot } from '../hooks/run-after-boot';
import type { StartHookCalls } from '../hooks/types';

export { RESTORE_KIND } from '../../../platform/db/operations/constants';

const Params = z.object({
  checkpointId: z.string().min(1),
  storageKey: z.string().min(1),
  needsNewIdentity: z.boolean(),
  before: z.enum(['running', 'sleeping', 'stopped', 'error']),
});

type RestoreContext = UndoContext<z.infer<typeof Params>>;

interface RestoreBootOptions {
  readonly signal?: AbortSignal;
}

type RestoreTarget = Pick<RestoreContext, 'operationId' | 'targetId'>;

interface RestoreParent {
  readonly operationId: string;
  readonly step: 'boot' | 'halt';
}

export interface RestoreCalls {
  readonly db: ImpDatabase;
  readonly startHooks: Pick<StartHookCalls, 'runAfterStart'>;
  readonly disk: Pick<
    DiskOperations,
    'stageDisk' | 'swapDisk' | 'dropStage' | 'markMemoryUsed' | 'clearMemoryMark'
  >;
  readonly now: () => number;
  readonly prepareRestart: (imp: HeldRecord) => Promise<(trx: ImpTransaction) => Promise<void>>;
  readonly halt: (imp: HeldRecord) => Promise<ObservedImpFact | null>;
  readonly boot: (
    imp: HeldRecord,
    parent: RestoreParent,
    record: unknown,
    options?: RestoreBootOptions,
  ) => Promise<ObservedImpFact | null>;
  readonly settleRestoredGuest: (imp: HeldRecord) => Promise<ObservedImpFact | null>;
  readonly readUnusedMemory: (id: string) => Promise<FilesID | null>;
  readonly writeHolds: (trx: ImpTransaction, id: string, needs: string | null) => Promise<void>;
  readonly clearMemory: (id: string) => Promise<void>;
}

export function createRestoreOperation() {
  const held = new Map<string, { imp: HeldRecord; calls: RestoreCalls }>();

  const findHeld = (ctx: RestoreTarget) => {
    const current = held.get(ctx.operationId);

    invariant(current && current.imp.id === ctx.targetId, 'a restore needs its imp turn');

    return current;
  };

  const readHeld = async (ctx: RestoreTarget) => {
    const current = findHeld(ctx);
    const imp = current.imp;
    const calls = current.calls;

    const row = await readImpById(calls.db, imp.id);

    invariant(row);

    return { imp: toHeldRecord(imp, row), calls };
  };

  const createWrite =
    (imp: HeldRecord, calls: RestoreCalls, fact: ObservedImpFact | null) =>
    async (trx: ImpTransaction) => {
      if (fact !== null) {
        const written = await writeImpFact(trx, {
          id: imp.id,
          at: calls.now(),
          fact: { ...fact, expected: imp },
        });

        invariant(written, 'the imp changed during a restore');
      }
    };

  const boot = async (ctx: RestoreContext, step: 'boot' | 'halt') => {
    const current = await readHeld(ctx);

    const imp = current.imp;
    const calls = current.calls;
    const options = step === 'boot' ? { signal: ctx.signal } : undefined;

    const fact = await calls.boot(
      imp,
      { operationId: ctx.operationId, step },
      ctx.undoRecord,
      options,
    );

    requireUncutBoot(ctx.stopping, fact);

    if (
      step === 'halt' &&
      (fact?.kind === 'stopped' ||
        (fact?.kind === 'failed' && (imp.vmId === null || fact.survivor !== imp.vmId)))
    ) {
      const operation = await readOperation(calls.db, ctx.operationId);

      const reason = operation?.error?.message ?? 'restore cancelled';

      return {
        write: createWrite(imp, calls, {
          ...fact,
          error: `${reason}. Could not restart the old disk: ${fact.error ?? 'boot refused'}`,
        }),
        result: null,
      };
    }

    return {
      write: createWrite(imp, calls, fact),
      result: fact?.kind === 'running' ? ('running' as const) : null,
    };
  };

  const undoHalt = async (ctx: RestoreContext) => {
    const output = await boot(ctx, 'halt');

    return output.write;
  };

  const definition = defineOperation<z.infer<typeof Params>, ImpTransaction>({
    kind: RESTORE_KIND,
    isRecoveryDeferred: true,
    parseParams: (value) => Params.parse(value),
    prepareSuccess: async (operation) => {
      if (operation.result !== 'running') {
        return { result: null };
      }

      const current = await readHeld({ operationId: operation.id, targetId: operation.targetId });
      const loss = await current.calls.settleRestoredGuest(current.imp);

      return { result: null, write: createWrite(current.imp, current.calls, loss) };
    },
    steps: {
      stage: {
        onRestart: 'rerun',
        run: async (ctx) => {
          const calls = findHeld(ctx).calls;

          await ctx.writeUndo(null);

          const mark = await calls.disk.stageDisk(
            toTagged<WorkID>(ctx.operationId),
            toTagged<FilesID>(ctx.params.storageKey),
          );

          return { result: mark };
        },
        undo: (ctx) => findHeld(ctx).calls.disk.dropStage(toTagged<WorkID>(ctx.operationId)),
      },
      halt: {
        onRestart: 'rerun',
        run: async (ctx) => {
          const current = await readHeld(ctx);

          const imp = current.imp;
          const calls = current.calls;

          if (imp.vmId === null) {
            return {};
          }

          await ctx.writeUndo(null);

          const finish = await calls.prepareRestart(imp);
          const fact = await calls.halt(imp);

          const write = createWrite(imp, calls, fact);

          return {
            write: async (trx) => {
              await write(trx);
              await finish(trx);
            },
          };
        },
        undo: (ctx) =>
          ctx.params.before === 'running' ? undoHalt(ctx) : Promise.resolve(undefined),
      },
      swap: {
        kind: 'final',
        onRestart: 'rerun',
        run: async (ctx) => {
          const current = await readHeld(ctx);

          const imp = current.imp;
          const calls = current.calls;

          if (imp.vmId !== null || imp.state === 'running' || imp.state === 'creating') {
            return { kind: 'unchanged', why: 'a VM may still hold the old disk' };
          }

          const operation = await readOperation(calls.db, ctx.operationId);

          const mark = z.string().min(1).parse(operation?.result);

          invariant(operation?.startedAt !== null && operation !== null);

          const memory =
            ctx.undoRecord === null
              ? await calls.readUnusedMemory(imp.id)
              : toTagged<FilesID>(z.string().parse(ctx.undoRecord));

          if (memory !== null) {
            if (ctx.undoRecord === null) {
              await ctx.writeUndo(memory);
            }

            await calls.disk.markMemoryUsed(memory);
          }

          // A sleeping guest keeps its state and memory until this step installs the disk.
          const finish = imp.state === 'stopped' ? null : await calls.prepareRestart(imp);

          const swap = await calls.disk.swapDisk(
            toTagged<ImpID>(imp.id),
            toTagged<WorkID>(ctx.operationId),
            toTagged<StageMark>(mark),
          );

          if (swap.kind === 'unchanged' && memory !== null) {
            await calls.disk.clearMemoryMark(memory);
          }

          if (swap.kind !== 'swapped') {
            return swap;
          }

          const swappedAt = calls.now();

          const write = createWrite(imp, calls, {
            kind: 'disk-swapped',
            durationMs: Math.max(0, swappedAt - operation.startedAt),
            steps: collectStepDurations(operation.steps, swappedAt),
            diskBytes: swap.diskBytes,
            needsNewIdentity: ctx.params.needsNewIdentity,
            checkpointId: ctx.params.checkpointId,
          });

          return {
            kind: 'done',
            result: null,
            write: async (trx) => {
              const needs = swap.needsFiles ? ctx.params.checkpointId : null;

              await calls.writeHolds(trx, imp.id, needs);

              await write(trx);
              await finish?.(trx);
            },
          };
        },
      },
      boot: {
        kind: 'after',
        onRestart: 'rerun',
        run: (ctx) => {
          if (ctx.params.before !== 'running' && ctx.params.before !== 'sleeping') {
            return Promise.resolve({});
          }

          return boot(ctx, 'boot');
        },
      },
      clear: {
        kind: 'after',
        onRestart: 'rerun',
        run: async (ctx) => {
          const current = findHeld(ctx);
          const imp = current.imp;
          const calls = current.calls;

          const results = await Promise.allSettled([
            calls.disk.dropStage(toTagged<WorkID>(ctx.operationId)),
            calls.clearMemory(imp.id),
          ]);

          for (const result of results) {
            if (result.status === 'rejected') {
              getImpdLogger('imps')
                .with({ imp: imp.id })
                .warning('could not clear restore {operationId}: {error}', {
                  operationId: ctx.operationId,
                  error: getErrorMessage(result.reason),
                });
            }
          }

          return {};
        },
      },
    },
  });

  return {
    definition,
    runHeld: async (
      imp: HeldRecord,
      operationId: string,
      calls: RestoreCalls,
      runner: Pick<OperationRunner<ImpTransaction>, 'run'>,
    ) => {
      held.set(operationId, { imp, calls });

      try {
        await runner.run(operationId);

        await runAfterBoot(calls, imp);
      } finally {
        held.delete(operationId);
      }
    },
  };
}

// the steps that have started, in the order in which they ran; the last one ends at `endMs`
function collectStepDurations(
  steps: readonly OperationStep[],
  endMs: number,
): Readonly<Record<string, number>> {
  return Object.fromEntries(
    steps.flatMap((step) =>
      step.startedAt === null
        ? []
        : [[step.name, Math.max(0, (step.endedAt ?? endMs) - step.startedAt)]],
    ),
  );
}
