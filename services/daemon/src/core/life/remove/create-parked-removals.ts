import { defineOperation, queueOperation, readOperation } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import { toExactOptional, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpTransaction } from '../../../platform/db/open-database';
import { ImpdError } from '../../../platform/errors/impd-error';
import { checkHeldClaim } from '../../claims/check-held-claim';
import type { WorkID } from '../../drivers/disk/types';
import { buildStoppingRefusal } from '../../errors/build-stopping-refusal';
import { formatOperationPrincipal } from '../../events/format-operation-principal';
import type { ImpRecord } from '../../rows/list-imps';
import { publishAfterCommit } from '../../rows/observe-imp-writes';
import { withRefusableTransaction } from '../../rows/with-refusable-transaction';
import { withRefusalRollback } from '../../rows/with-refusal-rollback';
import { isRefused } from '../../tables/refused';
import type { Refused } from '../../tables/refused';
import { isHeldRecord } from '../../turns/is-held-record';
import type { HeldRecord } from '../../turns/types';
import type { WorkCaller } from '../../write-imp/ask';
import { RESTART_KIND } from '../restart/create-restart-operation';
import { RESTORE_KIND } from '../restore/create-restore-operation';
import { BootChildSchema } from '../start/boot-params';
import { REMOVE_KIND, REMOVE_RECOVERY, readOpenRemovals } from './read-open-removals';
import { removeImpDisk } from './remove-imp-disk';
import { removeImpRow } from './remove-imp-row';
import { stopRemovedImp } from './stop-removed-imp';
import type { ParkedEntry, RemovalCalls } from './types';

export interface StoredRemovals {
  readonly remove: (imp: HeldRecord, caller?: WorkCaller) => Promise<Refused | null>;

  // goes on with a removal that a restart cut, under its imp's turn
  readonly resume: (imp: HeldRecord, operationID: string) => Promise<void>;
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
  readonly abandonedCaptures: {
    readonly pick: (entry: ParkedEntry) => z.infer<typeof CaptureCleanup> | null;
    readonly discard: (capture: z.infer<typeof CaptureCleanup>) => Promise<void>;
  };
  readonly prepareRemoval: (imp: ImpRecord) => Promise<RemovalRows>;
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

export function createParkedRemovals(deps: RemovalDeps) {
  const holder: { calls: RemovalCalls | null } = { calls: null };

  const getCalls = () => {
    invariant(holder.calls);

    return holder.calls;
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

          const calls = getCalls();

          const ended = await stopRemovedImp(calls, ctx.targetId, ctx.params.vmIds, {
            previous: StopSightings.safeParse(ctx.undoRecord).data?.vmIDs ?? [],
            write: (vmIDs) => ctx.writeUndo({ vmIDs: [...vmIDs] }),
          });

          return {
            kind: 'done',
            write: (trx) => {
              publishAfterCommit(trx, () => {
                ended.forEach((vmID) => {
                  calls.admission.release(vmID);
                });
              });

              return Promise.resolve();
            },
          };
        },
      },
      network: {
        kind: 'after',
        onRestart: 'rerun',
        run: async (ctx) => {
          invariant(ctx.targetId !== null);

          await getCalls().guestNetwork.leaveSlot(ctx.targetId);

          return {};
        },
      },
      disk: {
        kind: 'after',
        onRestart: 'rerun',
        run: async (ctx) => {
          invariant(ctx.targetId !== null);

          for (const id of ctx.params.stages) {
            await getCalls().disk.dropStage(toTagged<WorkID>(id));
          }

          for (const capture of ctx.params.captures ?? []) {
            await deps.abandonedCaptures.discard(capture);
          }

          await removeImpDisk(getCalls(), ctx.targetId);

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

              await removeImpRow(trx, id, getCalls().now());
            },
          });
        },
      },
    },
  });

  const remove = async (
    calls: RemovalCalls,
    imp: HeldRecord,
    caller?: WorkCaller,
  ): Promise<Refused | null> => {
    invariant(isHeldRecord(imp), 'removal requires a live imp lock');

    const parked = calls.listParked().filter((entry) => entry.impIds.includes(imp.id));
    const runner = deps.findRunner();
    const pending = parked.find((entry) => entry.kind === definition.kind && entry.canRetry);

    const run = async (
      id: string,
      target: ImpRecord,
      rows: RemovalRows,
      params?: z.infer<typeof RemovalSchema>,
    ): Promise<Refused | null> => {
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
          data: { operationID: id, why: REMOVE_RECOVERY },
        });
      }

      const work = await readOperation(calls.db, id);

      invariant(work);

      if (work.state === 'queued' || work.state === 'running') {
        return buildStoppingRefusal();
      }

      invariant(work.state === 'succeeded', 'Removal did not finish');

      return null;
    };

    if (pending !== undefined) {
      const rows = await deps.prepareRemoval(imp);

      const denied =
        caller === undefined
          ? null
          : await withRefusableTransaction(calls.db, (trx) => caller.checkAllowed(trx));

      return denied ?? run(pending.id, imp, rows);
    }

    // Builder and backup cleanup can run before deferred removals have taken their turns.
    const open = await readOpenRemovals(calls.db);

    if (
      open.some((work) => work.targetId === imp.id && !parked.some((entry) => entry.id === work.id))
    ) {
      return buildStoppingRefusal();
    }

    const rows = await deps.prepareRemoval(imp);

    const parkedIDs = parked.map((entry) => entry.id);
    const planned: { id?: string; params?: z.infer<typeof RemovalSchema> } = {};

    const refused = await withRefusalRollback((refuse) =>
      runner.failParked(parkedIDs, async (trx, at) => {
        const denied = await caller?.checkAllowed(trx);

        if (isRefused(denied)) {
          refuse(denied);
        }

        const unheld = await checkHeldClaim(trx, imp, 'remove');

        if (unheld !== null) {
          refuse(unheld);
        }

        const vmIds = new Set<string>();

        const stages = parked
          .filter((entry) => entry.targetId === imp.id && entry.kind === RESTORE_KIND)
          .map((entry) => entry.id);

        const captures = parked.flatMap((entry) => {
          const capture = entry.targetId === imp.id ? deps.abandonedCaptures.pick(entry) : null;

          return capture === null ? [] : [capture];
        });

        const restarts = parked
          .filter((entry) => entry.targetId === imp.id && entry.kind === RESTART_KIND)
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

        const adopted = calls.adoptedHandles.get(imp.id)?.vmId;

        if (adopted !== undefined) {
          vmIds.add(adopted);
        }

        if (imp.vmId !== null) {
          vmIds.add(imp.vmId);
        }

        const params = {
          slot: imp.slot,
          vmIds: [...vmIds],
          stages,
          ...(captures.length > 0 && { captures }),
        };

        const queued = await queueOperation(
          trx,
          definition,
          {
            targetId: imp.id,
            params,
            parentId: null,
            retryKey: null,
            principal: caller === undefined ? 'impd' : formatOperationPrincipal(caller.id),
            now: at,
          },
          deps.ids,
        );

        planned.id = queued.operationId;
        planned.params = params;
      }),
    );

    if (isRefused(refused)) {
      return refused;
    }

    invariant(planned.id !== undefined, 'the removal is queued with the end of the parked work');

    return run(planned.id, imp, rows, planned.params);
  };

  return {
    definition,
    connect: (calls: RemovalCalls): StoredRemovals => {
      holder.calls = calls;

      return {
        remove: (imp, caller) => remove(calls, imp, caller),
        resume: async (imp, id) => {
          invariant(isHeldRecord(imp));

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
