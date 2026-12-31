import { queueOperation, readOpenOperations, readOperation } from '@impz/durable';
import type { Operation, OperationIdSource, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createImpCreation } from '../../core/create/create-imp-creation';
import type { CreateOperation, ImpCreation } from '../../core/create/types';
import { buildChildBoot } from '../../core/life/boot/build-child-boot';
import { GROW_KIND } from '../../core/life/grow/create-grow-operation';
import type { createGrowOperation } from '../../core/life/grow/create-grow-operation';
import { RESTART_KIND } from '../../core/life/restart/create-restart-operation';
import type { createRestartOperation } from '../../core/life/restart/create-restart-operation';
import { buildRestoreCalls } from '../../core/life/restore/build-restore-calls';
import { RESTORE_KIND } from '../../core/life/restore/create-restore-operation';
import type { createRestoreOperation } from '../../core/life/restore/create-restore-operation';
import { STOP_KIND, parseStopToken } from '../../core/life/stop/create-stored-stops';
import { prepareStop } from '../../core/life/stop/prepare-stop';
import type { StopPart } from '../../core/life/stop/types';
import { isRefused } from '../../core/tables/refused';
import { buildRecoveryTurn } from '../../core/turns/build-recovery-turn';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import type { Claim, ClaimToken } from '../../core/write-imp/claim';
import { buildImpDiskHolder } from '../../platform/db/build-imp-disk-holder';
import { readDiskHeldArtifactIds } from '../../platform/db/checkpoint-record';
import type { CheckpointRecord } from '../../platform/db/checkpoint-record';
import { formatOperationPrincipal } from '../../platform/db/format-operation-principal';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpById, readMemoryForkPendingIds } from '../../platform/db/list-imps';
import { CREATE_KIND } from '../../platform/db/operations/constants';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { REMOVE_KIND } from '../../platform/db/read-open-removals';
import type { ImpClaimColumns } from '../../platform/db/to-imp-claim';
import { withImpSavepoint, withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildStoppingError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { FORK_KIND, ForkParamsSchema } from '../../vm/runtime/fork-params';
import { FORCED_SLEEP_KIND, ForcedSleepParamsSchema } from '../../vm/runtime/sleep-params';
import type { ImpContext } from './imp-context';
import type { ImpVmOps } from './imp-vm-ops';
import { prepareNewImp, requireCreatable } from './prepare-new-imp';
import type { CreateImpInput } from './prepare-new-imp';

export interface ImpCreates {
  readonly startGrow: (
    imp: HeldRecord,
    targetBytes: number,
    caller: ImpTarget['caller'],
  ) => Promise<ImpRecord>;
  readonly startRestart: (imp: HeldRecord, action: 'restart' | 'snapshot') => Promise<void>;
  readonly startRestore: (
    imp: HeldRecord,
    checkpoint: CheckpointRecord,
    caller: ImpTarget['caller'],
  ) => Promise<ImpRecord>;

  readonly startCreate: ImpCreation<CreateImpInput>['startCreate'];
  readonly runCreate: ImpCreation<CreateImpInput>['runCreate'];

  // refuses a create that `runCreate` would refuse now, for a caller that has work to do first
  readonly requireCreatable: (input: CreateImpInput & { readonly name: string }) => Promise<void>;

  // Goes on with each create that a restart cut. It returns once each holds its imp's turn.
  readonly resumeCreates: () => Promise<void>;
  readonly retryParked: (signal: AbortSignal) => Promise<number>;
  readonly steps: ImpCreation<CreateImpInput>['steps'];
}

export interface ImpCreateOperations {
  readonly definition: CreateOperation;
  readonly grows: ReturnType<typeof createGrowOperation>;
  readonly restarts: ReturnType<typeof createRestartOperation>;
  readonly restores: ReturnType<typeof createRestoreOperation>;
  readonly canUndoCaptureStage: (operation: Operation | null) => boolean;
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

interface ImpCreateParts {
  readonly encodeClaim: (claim: Claim) => ImpClaimColumns;
  readonly readClaimToken: (imp: ImpRecord) => ClaimToken | undefined;
  readonly createCalls: Pick<
    Parameters<typeof createImpCreation>[0],
    'diskSizing' | 'clearDisk' | 'removeImp'
  >;
  readonly fitHost: (imp: HeldRecord) => Promise<boolean | 'skipped'>;
  readonly snapshot: (imp: HeldRecord, operationId: string) => Promise<void>;
  readonly registered: readonly StopPart[];
  readonly writeForkFailure: (source: HeldRecord, error: unknown) => Promise<void>;
  readonly resumeRemoval: (imp: HeldRecord, id: string) => Promise<void>;
  readonly removeFailedFork: (imp: HeldRecord) => Promise<void>;
  readonly context: ImpContext;
  readonly turns: ImpTurns;
  readonly ops: ImpVmOps;
  readonly operations: ImpCreateOperations;
}

export function createImpCreates(parts: Readonly<ImpCreateParts>): ImpCreates {
  const context = parts.context;
  const turns = parts.turns;
  const operations = parts.operations;

  const prepareRestart = async (imp: HeldRecord) => {
    const finish = await prepareStop(imp, parts.registered, { to: 'stopped', how: 'restart' });

    invariant(!isRefused(finish));

    return (trx: ImpTransaction) => finish((write) => withImpSavepoint(trx, write));
  };

  const growCalls = {
    ids: operations.ids,
    findRunner: operations.findRunner,
    db: context.db,
    disk: context.disk,
    fitGuest: parts.ops.fitGuest,
    fitHost: parts.fitHost,
    waitForWriter: context.waitForWriter,
  };

  const restoreCalls = buildRestoreCalls(context, parts.ops, prepareRestart);
  const resumedRestore = { ...restoreCalls, ...buildChildBoot(context, parts.ops, true) };

  const restartCalls = (recovering: boolean) => ({
    ...buildChildBoot(context, parts.ops, recovering),
    db: context.db,
    snapshot: parts.snapshot,
    prepareRestart,
    halt: parts.ops.observeStop,
    rememberStartup: context.faults.rememberStartup,
    hasStrays: (imp: HeldRecord) => {
      const adopted = context.adoptedHandles.get(imp.id);

      return adopted?.vmId === imp.vmId && adopted?.hasLiveStrays === true;
    },
  });

  const runRestart = async (
    imp: HeldRecord,
    id: string,
    guard?: Parameters<OperationRunner<ImpTransaction>['run']>[1],
  ) => {
    const recovering = guard === undefined;

    await operations.restarts.runHeld({ imp, calls: restartCalls(recovering), recovering }, id, {
      run: (operationId) => operations.findRunner().run(operationId, guard),
    });

    if (!context.listParked().some((entry) => entry.id === id)) {
      context.faults.forgetEnd(imp.id);
    }
  };

  const runRestore = async (imp: HeldRecord, id: string) => {
    await operations.restores.runHeld(imp, id, resumedRestore, operations.findRunner());

    if (context.faults.findEnd(imp.id) !== undefined) {
      const work = await readOperation(context.db, id);

      if (work !== null && work.endedAt !== null) {
        context.faults.forgetEnd(imp.id);
      }
    }
  };

  const creation = createImpCreation<CreateImpInput>({
    db: context.db,
    now: context.now,
    ids: operations.ids,
    definition: operations.definition,
    findRunner: operations.findRunner,
    turns,
    prepare: async (input, create) => {
      const claim = input.claim;

      invariant(claim?.ownerMay !== 'remove', 'a create makes no imp only to remove it');

      invariant(
        claim?.ownerMay !== 'keep' || create.start === 'stopped',
        'nobody may boot an imp under a keep claim, so its create leaves it stopped',
      );

      const columns = claim === undefined ? undefined : parts.encodeClaim(claim);

      const writeInserted = async (trx: ImpTransaction, imp: ImpRecord): Promise<void> => {
        await input.onInserted?.(trx, imp);
        await create.onInserted(trx, imp);
      };

      const prepared = await prepareNewImp(
        context,
        { ...input, onInserted: writeInserted },
        columns,
      );

      return { ...prepared, token: claim?.token };
    },
    addSlot: context.egress.addSlot,
    createDisk: (id, key) => context.storage.createImpDisk(id, { kind: 'artifact', key }),
    releaseDiskSource: async (trx, id) => {
      // a ZFS clone needs the files that it came from
      if (context.storage.kind === 'zfs') {
        return;
      }

      for (const held of await readDiskHeldArtifactIds(trx, id)) {
        await context.artifacts.releaseArtifact(held, { holder: buildImpDiskHolder(id) }, trx);
      }
    },
    bootImp: parts.ops.startNewImpVm,
    updateState: parts.ops.updateState,
    ...parts.createCalls,
  });

  const resume = new Map<string, (imp: HeldRecord, id: string) => Promise<void>>([
    [GROW_KIND, (imp, id) => operations.grows.runHeld(imp, id, growCalls)],
    [REMOVE_KIND, parts.resumeRemoval],
    [RESTART_KIND, runRestart],
    [RESTORE_KIND, runRestore],
    [CREATE_KIND, creation.resumeCreate],
  ]);

  const resumeWork = (kind: string, id: string, imp?: HeldRecord) => {
    const recover = resume.get(kind);

    return imp && recover ? recover(imp, id) : operations.findRunner().run(id);
  };

  // Nobody can claim a free imp while work on it is open, so impd's own work goes on under the claim
  // that the imp has. A stop goes on only under the claim that asked for it.
  const readRecoveryToken = async (
    kind: string,
    params: unknown,
    impId: string,
  ): Promise<ClaimToken | undefined> => {
    const imp = await readImpById(context.db, impId);

    if (imp?.claim === undefined) {
      return undefined;
    }

    return kind === STOP_KIND ? parseStopToken(params) : parts.readClaimToken(imp);
  };

  const retrying = new Set<string>();

  const retryCleanup = async (id: string, signal: AbortSignal): Promise<void> => {
    try {
      await turns.tryWithImp(id, async (imp) => {
        if (imp?.state !== 'creating' || signal.aborted) {
          return;
        }

        const open = await readOpenOperations(context.db);

        if (!open.some((operation) => operation.targetId === id)) {
          await parts.removeFailedFork(imp);
        }
      });
    } catch (error) {
      logStopped(id, error);
    }
  };

  const runRetry = async (
    entry: ReturnType<ImpContext['listParked']>[number],
    signal: AbortSignal,
  ): Promise<void> => {
    const retry = async (index: number, heldImp?: HeldRecord): Promise<void> => {
      const id = entry.impIds[index];

      if (
        signal.aborted ||
        !context.listParked().some((item) => item.id === entry.id && item.canRetry)
      ) {
        return;
      }

      if (id === undefined) {
        await resumeWork(entry.kind, entry.id, heldImp);

        return;
      }

      const token = await readRecoveryToken(entry.kind, entry.params, id);

      await turns.tryWithImp(
        id,
        async (imp) => {
          const ignoresUses = [REMOVE_KIND, RESTART_KIND, GROW_KIND].includes(entry.kind);

          if (context.tracker.count(id) > 0 && !ignoresUses) {
            const child = await readOperation(context.db, entry.id);

            // A watchdog stop ends the hung VM's uses. Its capture must be able to finish first.
            const parentID = child?.parentId ?? null;
            const parent = parentID === null ? null : await readOperation(context.db, parentID);
            const isWatchdogChild = parent?.kind === RESTART_KIND && parent.targetId === id;

            if (!isWatchdogChild && !operations.canUndoCaptureStage(child)) {
              return;
            }
          }

          await retry(index + 1, heldImp ?? imp);

          const parked = context.listParked().some((item) => item.impIds.includes(id));

          if (entry.kind === REMOVE_KIND || !imp || parked) {
            return;
          }

          if (entry.kind === FORCED_SLEEP_KIND) {
            const fresh = await readImpById(context.db, id);

            if (fresh?.state === 'sleeping') {
              const params = ForcedSleepParamsSchema.parse(entry.params);

              context.tracker.endVm(id, params.vmId);
              context.inners.forget(id);
            }
          }

          if (entry.kind === FORK_KIND) {
            const ended = await readOperation(context.db, entry.id);

            if (ended?.state !== 'failed' && ended?.state !== 'cancelled') {
              return;
            }

            const fresh = await readImpById(context.db, id);

            if (fresh === undefined) {
              return;
            }

            const current = toHeldRecord(imp, fresh);

            if (id === entry.targetId && current.state === 'creating') {
              await parts.removeFailedFork(current);

              return;
            }

            const params = ForkParamsSchema.parse(entry.params);

            if (
              id === params.impId &&
              current.vmId === params.vmId &&
              current.state === 'running'
            ) {
              await parts.writeForkFailure(current, ended.error?.message ?? 'the fork failed');
            }
          }

          const row = await readImpById(context.db, id);

          if (
            row?.state === 'error' &&
            row.vmId !== null &&
            context.vms.probeVmGone(id, row.vmId)
          ) {
            await parts.ops.updateState(toHeldRecord(imp, row), {
              kind: 'survivor-exited',
              vmID: row.vmId,
            });
          }
        },
        { retryId: entry.id, ...buildRecoveryTurn(entry.kind, entry.id, token) },
      );
    };

    try {
      await retry(0);
    } catch (error) {
      getImpdLogger('imps').warning('retry of operation {operationId} failed: {error}', {
        operationId: entry.id,
        error: getErrorMessage(error),
      });
    } finally {
      retrying.delete(entry.id);
    }
  };

  const resumeHeld = async (operation: Operation, impId: string) => {
    const id = operation.id;
    const kind = operation.kind;
    const begun = Promise.withResolvers<void>();

    const run = async () => {
      try {
        const token = await readRecoveryToken(kind, operation.params, impId);

        await turns.withImpId(
          impId,
          (imp) => {
            begun.resolve();

            return resumeWork(kind, id, imp);
          },
          buildRecoveryTurn(kind, id, token),
        );
      } catch (error) {
        logStopped(impId, error);

        if (kind === CREATE_KIND) {
          begun.resolve();
        } else {
          begun.reject(error);
        }
      }
    };

    ignoreRejection(run(), 'run logs recovery failures');

    await begun.promise;
  };

  return {
    startGrow: (imp, targetBytes, caller) =>
      operations.grows.start(imp, targetBytes, caller, growCalls),
    startRestart: async (imp, action) => {
      const queued = await operations.restarts.queue(imp, action, context.db, operations.ids);

      await runRestart(imp, queued.id, queued.guard);
    },
    startRestore: async (imp, checkpoint, caller) => {
      invariant(imp.state !== 'creating');

      const identity = checkpoint.identity;

      const input = {
        params: {
          checkpointId: checkpoint.id,
          storageKey: checkpoint.storageKey,
          needsNewIdentity: identity?.origin !== imp.id || identity.wasPending,
          before: imp.state,
        },
        targetId: imp.id,
        principal: caller === undefined ? 'impd' : formatOperationPrincipal(caller.id),
        parentId: null,
        retryKey: null,
      };

      const finish = await prepareRestart(imp);

      const queued = await withImpTransaction(context.db, async (trx, now) => {
        if (caller !== undefined) {
          await context.requireLiveCredential(trx, caller, now);
        }

        return queueOperation(
          trx,
          operations.restores.definition,
          { ...input, now },
          operations.ids,
        );
      });

      invariant(queued.kind === 'queued');

      const runner = operations.findRunner();
      const id = queued.operationId;

      await operations.restores.runHeld(
        imp,
        id,
        { ...restoreCalls, prepareRestart: () => Promise.resolve(finish) },
        {
          run: (operationId) =>
            runner.run(operationId, { kind: RESTORE_KIND, targetId: imp.id, params: input.params }),
        },
      );

      const work = await readOperation(context.db, id);

      invariant(work !== null);

      const parked = context.listParked().find((entry) => entry.id === id);

      if (parked !== undefined) {
        throw new ImpdError('PARKED', {
          message: `restore ${id} is parked`,
          data: { operationId: id, why: parked.why },
        });
      }

      if (work.state === 'running' || work.state === 'queued') {
        throw buildStoppingError();
      }

      context.faults.forgetEnd(imp.id);

      if (work.state === 'cancelled') {
        throw new ImpdError('PRECONDITION_FAILED', {
          message: 'The checkpoint restore was cancelled before the disk changed.',
        });
      }

      if (work.state !== 'succeeded') {
        throw new ImpdError('INTERNAL_SERVER_ERROR', {
          message: `Could not restore checkpoint ${checkpoint.id} on ${imp.name}.`,
        });
      }

      const restored = await readImpById(context.db, imp.id);

      invariant(restored);

      return restored;
    },
    startCreate: creation.startCreate,
    runCreate: creation.runCreate,
    requireCreatable: (input) => requireCreatable(context, input),
    resumeCreates: async () => {
      const open = await readOpenOperations(context.db);

      const parked = context.listParked();

      await Promise.all(
        open.map(async (operation) => {
          if (!resume.has(operation.kind)) {
            return;
          }

          invariant(operation.targetId !== null, 'an imp operation names its target');

          const impId = operation.targetId;
          const blocker = parked.find((entry) => entry.impIds.includes(impId));

          operations.findRunner().takeDeferred(operation, blocker?.id);

          if (blocker === undefined) {
            await resumeHeld(operation, impId);
          }
        }),
      );
    },
    retryParked: async (signal) => {
      const unfinished = await readMemoryForkPendingIds(context.db);

      const parked = context.listParked();

      const heldIds = new Set(parked.flatMap((entry) => entry.impIds));

      for (const id of unfinished) {
        if (!heldIds.has(id)) {
          ignoreRejection(retryCleanup(id, signal), 'retryCleanup logs failures');
        }
      }

      const pending = parked.filter((entry) => entry.canRetry && !retrying.has(entry.id));

      for (const entry of pending) {
        retrying.add(entry.id);

        ignoreRejection(runRetry(entry, signal), 'runRetry logs failures');
      }

      return pending.length;
    },
    steps: creation.steps,
  };
}

function logStopped(impId: string, error: unknown): void {
  getImpdLogger('imps').warning('operation on imp {impId} stopped: {error}', {
    impId,
    error: getErrorMessage(error),
  });
}
