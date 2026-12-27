import { defineOperation, queueOperation } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { readImpById, readMemoryForkPendingIds, removeImpRow } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { writeImpStateChange } from '../../platform/db/update-imp-state';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import { FORK_KIND, ForkParamsSchema } from '../../vm/runtime/fork-params';
import { findImpHandle } from './find-imp-handle';
import { holdSurvivorPool } from './hold-survivor-pool';
import type { ImpContext } from './imp-context';
import type { LockedImp } from './imp-lock';
import { releaseImpSlot } from './release-imp-slot';
import { removeImpDisk, removeLockedImp, stopRemovedImp } from './remove-locked-imp';

const RemovalSchema = z.object({ slot: z.number(), vmIds: z.array(z.string()) });

interface RemovalDeps {
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

export function createParkedRemovals(deps: RemovalDeps) {
  const holder: { context: ImpContext | null } = { context: null };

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

          await stopRemovedImp(getContext(), ctx.targetId, ctx.params.vmIds);

          return { kind: 'done' };
        },
      },
      network: {
        kind: 'after',
        onRestart: 'rerun',
        run: async (ctx) => {
          invariant(ctx.targetId !== null);

          await releaseImpSlot(getContext(), { id: ctx.targetId, slot: ctx.params.slot });

          return {};
        },
      },
      disk: {
        kind: 'after',
        onRestart: 'rerun',
        run: async (ctx) => {
          invariant(ctx.targetId !== null);

          await removeImpDisk(getContext(), ctx.targetId);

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

  const remove = async (imp: LockedImp, isFailedFork = false) => {
    const context = getContext();
    const parked = context.listParked().filter((entry) => entry.impIds.includes(imp.id));

    if (parked.length === 0 && !isFailedFork) {
      await removeLockedImp(context, imp);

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

      const handle = findImpHandle(source);

      invariant(handle !== null);

      context.cgroups.apply(source.id, source.cpu);

      const phase = await context.vms.readVmPhase(handle);

      if (phase !== 'running') {
        holdSurvivorPool(context, source, handle);

        survivors.push(source);
      }
    }

    const ids: string[] = [];

    await runner.failParked(
      parked.map((entry) => entry.id),
      async (trx, at) => {
        for (const source of survivors) {
          await writeImpStateChange(trx, {
            id: source.id,
            at,
            expected: { state: 'running', vmId: source.vmId },
            change: {
              reason: 'failed',
              state: 'error',
              vmId: source.vmId,
              error: 'the fork destination was removed before the source resumed',
            },
          });
        }

        for (const target of targets.values()) {
          const vmIds = new Set<string>();

          const adopted = context.adoptedHandles.get(target.id);

          if (adopted !== undefined) {
            vmIds.add(adopted.vmId);
          }

          if (target.vmId !== null) {
            vmIds.add(target.vmId);
          }

          const queued = await queueOperation(
            trx,
            definition,
            {
              targetId: target.id,
              params: { slot: target.slot, vmIds: [...vmIds] },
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
    connect: (context: ImpContext) => {
      holder.context = context;

      return { remove, removeFailedFork: (imp: LockedImp) => remove(imp, true) };
    },
  };
}
