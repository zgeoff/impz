import { defineOperation, queueOperation, readOperation } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import {
  readImpById,
  readMemoryForkPendingIds,
  removeImpRow,
} from '../../../platform/db/list-imps';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { ImpdError } from '../../../platform/errors/impd-error';
import { BootChildSchema } from '../../../vm/runtime/boot-params';
import { FORK_KIND, ForkParamsSchema } from '../../../vm/runtime/fork-params';
import type { WorkID } from '../../drivers/disk/types';
import { writeImpFact } from '../../state/write-imp-fact';
import { RESTART_KIND } from '../restart/create-restart-operation';
import { RESTORE_KIND } from '../restore/create-restore-operation';

interface RemovalSteps {
  readonly now: () => number;
  readonly db: ImpDatabase;
  readonly listParked: () => readonly {
    readonly id: string;
    readonly kind: string;
    readonly params: unknown;
    readonly targetId: string | null;
    readonly canRetry: boolean;
    readonly impIds: readonly string[];
  }[];
  readonly stop: (id: string, vmIds: readonly string[]) => Promise<void>;
  readonly releaseSlot: (id: string, slot: number) => Promise<void>;
  readonly dropStage: (id: WorkID) => Promise<void>;
  readonly removeDisk: (id: string) => Promise<void>;
  readonly findAdoptedVmId: (id: string) => string | undefined;
  readonly probeSurvivor: (source: ImpRecord) => Promise<boolean>;
}

interface LockedRemovalSteps<TLocked extends ImpRecord> extends RemovalSteps {
  readonly isHeldRecord: (imp: ImpRecord) => imp is TLocked;
  readonly removeOrdinary: (imp: TLocked) => Promise<void>;
}

const RemovalSchema = z.object({
  slot: z.number(),
  vmIds: z.array(z.string()),
  stages: z.array(z.string()).default([]),
});

interface RemovalDeps {
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

export function createParkedRemovals(deps: RemovalDeps) {
  const holder: { context: RemovalSteps | null } = { context: null };

  const getContext = () => {
    invariant(holder.context);

    return holder.context;
  };

  const definition = defineOperation<z.infer<typeof RemovalSchema>, ImpTransaction>({
    kind: 'imp.remove',
    parseParams: (value) => RemovalSchema.parse(value),
    steps: {
      stop: {
        kind: 'final',
        onRestart: 'rerun',
        run: async (ctx) => {
          invariant(ctx.targetId !== null);

          await getContext().stop(ctx.targetId, ctx.params.vmIds);

          return { kind: 'done' };
        },
      },
      network: {
        kind: 'after',
        onRestart: 'rerun',
        run: async (ctx) => {
          invariant(ctx.targetId !== null);

          await getContext().releaseSlot(ctx.targetId, ctx.params.slot);

          return {};
        },
      },
      disk: {
        kind: 'after',
        onRestart: 'rerun',
        run: async (ctx) => {
          invariant(ctx.targetId !== null);

          for (const id of ctx.params.stages) {
            await getContext().dropStage(toTagged<WorkID>(id));
          }

          await getContext().removeDisk(ctx.targetId);

          return {};
        },
      },
      row: {
        kind: 'after',
        onRestart: 'rerun',
        run: (ctx) => {
          const id = ctx.targetId;

          invariant(id !== null);

          return Promise.resolve({
            write: async (trx: ImpTransaction) => {
              await removeImpRow(trx, id, getContext().now());
            },
          });
        },
      },
    },
  });

  const remove = async <TLocked extends ImpRecord>(
    context: LockedRemovalSteps<TLocked>,
    imp: TLocked,
    isFailedFork: boolean,
  ) => {
    invariant(context.isHeldRecord(imp), 'removal requires a live imp lock');

    const parked = context.listParked().filter((entry) => entry.impIds.includes(imp.id));

    if (parked.length === 0 && !isFailedFork) {
      await context.removeOrdinary(imp);

      return;
    }

    const runner = deps.findRunner();
    const pending = parked.find((entry) => entry.kind === definition.kind && entry.canRetry);

    const run = async (id: string) => {
      await runner.run(id);

      const reason = runner.readParked(id);

      if (reason !== null) {
        throw new ImpdError('PARKED', {
          message: reason.why,
          data: { operationId: id, why: reason.why },
        });
      }
    };

    if (pending !== undefined) {
      await run(pending.id);

      return;
    }

    const targets = new Map<string, ImpRecord>([[imp.id, imp]]);

    const survivors: ImpRecord[] = [];

    for (const entry of parked) {
      if (entry.kind !== FORK_KIND) {
        continue;
      }

      const fork = ForkParamsSchema.safeParse(entry.params).data;

      if (fork === undefined || fork.forkId !== entry.targetId) {
        continue;
      }

      if (imp.id === fork.impId) {
        const destination = await readImpById(context.db, fork.forkId);
        const unfinished = await readMemoryForkPendingIds(context.db);

        if (destination?.state === 'creating' && unfinished.has(destination.id)) {
          targets.set(destination.id, destination);
        }

        continue;
      }

      const source = await readImpById(context.db, fork.impId);

      if (source?.state !== 'running' || source.vmId !== fork.vmId) {
        continue;
      }

      const survived = await context.probeSurvivor(source);

      if (survived) {
        survivors.push(source);
      }
    }

    const ids: string[] = [];

    await runner.failParked(
      parked.map((entry) => entry.id),
      async (trx, at) => {
        for (const source of survivors) {
          await writeImpFact(trx, {
            id: source.id,
            at,
            fact: {
              expected: { state: 'running', vmId: source.vmId },
              kind: 'failed',
              survivor: source.vmId,
              error: 'the fork destination was removed before the source resumed',
            },
          });
        }

        for (const target of targets.values()) {
          const vmIds = new Set<string>();

          const stages = parked
            .filter((entry) => entry.targetId === target.id && entry.kind === RESTORE_KIND)
            .map((entry) => entry.id);

          const restarts = parked
            .filter((entry) => entry.targetId === target.id && entry.kind === RESTART_KIND)
            .map((entry) => entry.id);

          for (const id of [...stages, ...restarts]) {
            const work = await readOperation(trx, id);

            invariant(work !== null);

            for (const step of work.steps) {
              const child = BootChildSchema.safeParse(step.undoRecord);

              if (child.success) {
                vmIds.add(child.data.record.vmId);
              }
            }
          }

          const adopted = context.findAdoptedVmId(target.id);

          if (adopted !== undefined) {
            vmIds.add(adopted);
          }

          if (target.vmId !== null) {
            vmIds.add(target.vmId);
          }

          const queued = await queueOperation(
            trx,
            definition,
            {
              targetId: target.id,
              params: { slot: target.slot, vmIds: [...vmIds], stages },
              parentId: null,
              retryKey: null,
              principal: 'impd',
              now: at,
            },
            deps.ids,
          );

          ids.push(queued.operationId);
        }
      },
    );

    const results = await Promise.allSettled(ids.map((id) => run(id)));

    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
  };

  return {
    definition,
    connect: <TLocked extends ImpRecord>(context: LockedRemovalSteps<TLocked>) => {
      holder.context = context;

      return {
        remove: (imp: TLocked) => remove(context, imp, false),
        removeFailedFork: (imp: TLocked) => remove(context, imp, true),
      };
    },
  };
}
