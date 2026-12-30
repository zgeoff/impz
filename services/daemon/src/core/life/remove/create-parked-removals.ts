import { defineOperation, queueOperation, readOperation } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import { toExactOptional, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { formatOperationPrincipal } from '../../../platform/db/format-operation-principal';
import {
  readImpById,
  readMemoryForkPendingIds,
  removeImpRow,
} from '../../../platform/db/list-imps';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTarget } from '../../../platform/db/read-imp-by-target';
import {
  REMOVE_KIND,
  REMOVE_RECOVERY,
  readOpenRemovals,
} from '../../../platform/db/read-open-removals';
import type { RequireLiveCredential } from '../../../platform/db/types';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { buildStoppingError } from '../../../platform/errors/build-not-found-error';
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
  readonly stop: (
    id: string,
    vmIDs: readonly string[],
    sightings: Readonly<{
      previous: readonly string[];
      write: (vmIDs: readonly string[]) => Promise<void>;
    }>,
  ) => Promise<readonly string[]>;
  readonly writeStopped: (trx: ImpTransaction, vmIDs: readonly string[]) => Promise<void>;
  readonly releaseSlot: (id: string, slot: number) => Promise<void>;
  readonly dropStage: (id: WorkID) => Promise<void>;
  readonly removeDisk: (id: string) => Promise<void>;
  readonly findAdoptedVmId: (id: string) => string | undefined;
  readonly probeSurvivor: (source: ImpRecord) => Promise<boolean>;
}

interface LockedRemovalSteps<TLocked extends ImpRecord> extends RemovalSteps {
  readonly isHeldRecord: (imp: ImpRecord) => imp is TLocked;
  readonly requireClaim: (trx: ImpTransaction, imp: TLocked) => Promise<void>;
}

const CaptureCleanup = z.object({ id: z.string(), operationID: z.string() });
const StopSightings = z.object({ vmIDs: z.array(z.string()) });

const RemovalSchema = z
  .object({
    slot: z.number(),
    vmIds: z.array(z.string()),
    stages: z.array(z.string()).default([]),
    captures: z.array(CaptureCleanup).optional(),
  })
  .transform(toExactOptional);

type RemovalRows = (trx: ImpTransaction) => Promise<void>;

interface RemovalDeps {
  readonly requireLiveCredential: RequireLiveCredential;
  readonly abandonedCaptures: {
    readonly pick: (
      entry: ReturnType<RemovalSteps['listParked']>[number],
    ) => z.infer<typeof CaptureCleanup> | null;
    readonly discard: (capture: z.infer<typeof CaptureCleanup>) => Promise<void>;
  };
  readonly prepareRemoval: (imp: ImpRecord) => Promise<RemovalRows>;
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

export function createParkedRemovals(deps: RemovalDeps) {
  const holder: { context: RemovalSteps | null } = { context: null };

  const getContext = () => {
    invariant(holder.context);

    return holder.context;
  };

  const prepared = new Map<string, RemovalRows>();

  const definition = defineOperation<z.infer<typeof RemovalSchema>, ImpTransaction>({
    kind: REMOVE_KIND,
    isRecoveryDeferred: true,
    canCancel: false,
    parseParams: (value) => RemovalSchema.parse(value),
    steps: {
      stop: {
        kind: 'final',
        onRestart: 'rerun',
        run: async (ctx) => {
          invariant(ctx.targetId !== null);

          const context = getContext();

          const ended = await context.stop(ctx.targetId, ctx.params.vmIds, {
            previous: StopSightings.safeParse(ctx.undoRecord).data?.vmIDs ?? [],
            write: (vmIDs) => ctx.writeUndo({ vmIDs: [...vmIDs] }),
          });

          return {
            kind: 'done',
            write: (trx) => context.writeStopped(trx, ended),
          };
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

          for (const capture of ctx.params.captures ?? []) {
            await deps.abandonedCaptures.discard(capture);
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
              await prepared.get(ctx.operationId)?.(trx);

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
    caller?: ImpTarget['caller'],
  ) => {
    invariant(context.isHeldRecord(imp), 'removal requires a live imp lock');

    const parked = context.listParked().filter((entry) => entry.impIds.includes(imp.id));
    const runner = deps.findRunner();
    const pending = parked.find((entry) => entry.kind === definition.kind && entry.canRetry);

    const run = async (
      id: string,
      target: ImpRecord,
      rows: RemovalRows,
      params?: z.infer<typeof RemovalSchema>,
    ) => {
      const guard =
        params === undefined ? undefined : { kind: REMOVE_KIND, targetId: target.id, params };

      prepared.set(id, rows);

      try {
        await runner.run(id, guard);
      } finally {
        prepared.delete(id);
      }

      const reason = runner.readParked(id);

      if (reason !== null) {
        throw new ImpdError('PARKED', {
          message: REMOVE_RECOVERY,
          data: { operationId: id, why: REMOVE_RECOVERY },
        });
      }

      const work = await readOperation(context.db, id);

      invariant(work);

      if (work.state === 'queued' || work.state === 'running') {
        throw buildStoppingError();
      }

      invariant(work.state === 'succeeded', 'Removal did not finish');
    };

    if (pending !== undefined) {
      const rows = await deps.prepareRemoval(imp);

      if (caller !== undefined) {
        await deps.requireLiveCredential(context.db, caller, context.now());
      }

      await run(pending.id, imp, rows);

      return;
    }

    // Builder and backup cleanup can run before deferred removals have taken their turns.
    const open = await readOpenRemovals(context.db);

    if (
      open.some((work) => work.targetId === imp.id && !parked.some((entry) => entry.id === work.id))
    ) {
      throw buildStoppingError();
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

    const planned = await Promise.all(
      [...targets.values()].map(async (target) => ({
        target,
        rows: await deps.prepareRemoval(target),
      })),
    );

    const runs: (() => Promise<void>)[] = [];

    await runner.failParked(
      parked.map((entry) => entry.id),
      async (trx, at) => {
        if (caller !== undefined) {
          await deps.requireLiveCredential(trx, caller, at);
        }

        await context.requireClaim(trx, imp);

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

        for (const plan of planned) {
          const target = plan.target;

          const vmIds = new Set<string>();

          const stages = parked
            .filter((entry) => entry.targetId === target.id && entry.kind === RESTORE_KIND)
            .map((entry) => entry.id);

          const captures = parked.flatMap((entry) => {
            const capture =
              entry.targetId === target.id ? deps.abandonedCaptures.pick(entry) : null;

            return capture === null ? [] : [capture];
          });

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

          const params = {
            slot: target.slot,
            vmIds: [...vmIds],
            stages,
            ...(captures.length > 0 && { captures }),
          };

          const queued = await queueOperation(
            trx,
            definition,
            {
              targetId: target.id,
              params,
              parentId: null,
              retryKey: null,
              principal: caller === undefined ? 'impd' : formatOperationPrincipal(caller.id),
              now: at,
            },
            deps.ids,
          );

          runs.push(() => run(queued.operationId, target, plan.rows, params));
        }
      },
    );

    const results = await Promise.allSettled(runs.map((start) => start()));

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
        remove: (imp: TLocked, caller?: ImpTarget['caller']) => remove(context, imp, caller),
        resume: async (imp: TLocked, id: string) => {
          invariant(context.isHeldRecord(imp));

          const rows = await deps.prepareRemoval(imp);

          prepared.set(id, rows);

          try {
            await deps.findRunner().run(id);
          } finally {
            prepared.delete(id);
          }
        },
      };
    },
  };
}
