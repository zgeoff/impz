import { readOpenOperations, readOperation } from '@impz/durable';
import type { Operation, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpDatabase, ImpTransaction } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { parseCapturedMemory } from '../../capture/memory-capture-params';
import type { VmDriver } from '../../drivers/vm/types';
import { RefusalError } from '../../errors/refusal-error';
import { CREATE_KIND, GROW_KIND, RESTART_KIND } from '../../events/constants';
import { readImpById } from '../../rows/list-imps';
import type { ImpRecord } from '../../rows/list-imps';
import type { ObservedImpFact } from '../../state/types';
import { isRefused } from '../../tables/refused';
import { buildRecoveryTurn } from '../../turns/build-recovery-turn';
import type { ImpTurns } from '../../turns/create-imp-turns';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import type { UseTracker } from '../../uses/create-use-tracker';
import type { ClaimToken } from '../../write-imp/claim';
import { REMOVE_KIND } from '../remove/read-open-removals';
import type { ParkedEntry } from '../remove/types';
import type { PausedGuests } from '../sleep/create-paused-guests';
import { FORCED_SLEEP_KIND, ForcedSleepParamsSchema } from '../sleep/sleep-params';
import { STOP_KIND, parseStopToken } from '../stop/create-stored-stops';

interface RecoveryDeps {
  readonly db: ImpDatabase;
  readonly vms: Pick<VmDriver, 'probeVmGone'>;
  readonly turns: Pick<ImpTurns, 'tryWithImp' | 'withImpId'>;
  readonly tracker: Pick<UseTracker, 'count' | 'endVm'>;
  readonly inners: { readonly forget: (id: string) => void };
  readonly pausedGuests: Pick<PausedGuests, 'writeFailure'>;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly listParked: () => readonly ParkedEntry[];
  readonly readClaimToken: (imp: ImpRecord) => ClaimToken | undefined;
  readonly canUndoCaptureStage: (operation: Operation | null) => boolean;
  readonly updateState: (imp: HeldRecord, fact: Readonly<ObservedImpFact>) => Promise<unknown>;

  // what goes on with each kind of work that needs its imp's turn
  readonly resume: ReadonlyMap<string, (imp: HeldRecord, id: string) => Promise<void>>;
}

export interface Recovery {
  // Goes on with the work on imps that a restart of impd cut. It returns once each piece holds its
  // imp's turn. It does not wait for a piece behind parked work on its imp, or for a create that
  // cannot take its turn, which it logs.
  readonly resumeOpenWork: () => Promise<void>;
  readonly retryParked: (signal: AbortSignal) => Promise<number>;
}

export function createRecovery(deps: RecoveryDeps): Recovery {
  const resumeWork = (kind: string, id: string, imp?: HeldRecord) => {
    const resume = deps.resume.get(kind);

    return imp && resume ? resume(imp, id) : deps.findRunner().run(id);
  };

  // Nobody can claim a free imp while work on it is open, so impd's own work goes on under the claim
  // that the imp has. A stop goes on only under the claim that asked for it.
  const readRecoveryToken = async (
    kind: string,
    params: unknown,
    impId: string,
  ): Promise<ClaimToken | undefined> => {
    const imp = await readImpById(deps.db, impId);

    if (imp?.claim === undefined) {
      return undefined;
    }

    return kind === STOP_KIND ? parseStopToken(params) : deps.readClaimToken(imp);
  };

  const retrying = new Set<string>();

  const runRetry = async (entry: ParkedEntry, signal: AbortSignal): Promise<void> => {
    const retry = async (index: number, heldImp?: HeldRecord): Promise<void> => {
      const id = entry.impIds[index];

      if (
        signal.aborted ||
        !deps.listParked().some((item) => item.id === entry.id && item.canRetry)
      ) {
        return;
      }

      if (id === undefined) {
        await resumeWork(entry.kind, entry.id, heldImp);

        return;
      }

      const token = await readRecoveryToken(entry.kind, entry.params, id);

      await deps.turns.tryWithImp(
        id,
        async (imp) => {
          const ignoresUses = [REMOVE_KIND, RESTART_KIND, GROW_KIND].includes(entry.kind);

          if (deps.tracker.count(id) > 0 && !ignoresUses) {
            const child = await readOperation(deps.db, entry.id);

            if (!deps.canUndoCaptureStage(child)) {
              return;
            }
          }

          await retry(index + 1, heldImp ?? imp);

          const parked = deps.listParked().some((item) => item.impIds.includes(id));

          if (entry.kind === REMOVE_KIND || !imp || parked) {
            return;
          }

          if (entry.kind === FORCED_SLEEP_KIND) {
            const fresh = await readImpById(deps.db, id);

            if (fresh?.state === 'sleeping') {
              const params = ForcedSleepParamsSchema.parse(entry.params);

              deps.tracker.endVm(id, params.vmId);
              deps.inners.forget(id);
            }
          }

          const memory = parseCapturedMemory(entry.params);

          if (memory !== undefined) {
            const ended = await readOperation(deps.db, entry.id);
            const fresh = await readImpById(deps.db, id);

            if (
              (ended?.state === 'failed' || ended?.state === 'cancelled') &&
              fresh?.state === 'running' &&
              fresh.vmId === memory.vmId
            ) {
              await deps.pausedGuests.writeFailure(
                toHeldRecord(imp, fresh),
                ended.error?.message ?? 'the capture of its memory failed',
                memory.trigger,
              );
            }
          }

          const row = await readImpById(deps.db, id);

          if (row?.state === 'error' && row.vmId !== null && deps.vms.probeVmGone(id, row.vmId)) {
            await deps.updateState(toHeldRecord(imp, row), {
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

        const resumed = await deps.turns.withImpId(
          impId,
          (imp) => {
            begun.resolve();

            return resumeWork(kind, id, imp);
          },
          buildRecoveryTurn(kind, id, token),
        );

        if (isRefused(resumed)) {
          throw new RefusalError(resumed);
        }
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
    resumeOpenWork: async () => {
      const open = await readOpenOperations(deps.db);

      const parked = deps.listParked();

      await Promise.all(
        open.map(async (operation) => {
          if (!deps.resume.has(operation.kind)) {
            return;
          }

          invariant(operation.targetId !== null, 'an imp operation names its target');

          const impId = operation.targetId;
          const blocker = parked.find((entry) => entry.impIds.includes(impId));

          deps.findRunner().takeDeferred(operation, blocker?.id);

          if (blocker === undefined) {
            await resumeHeld(operation, impId);
          }
        }),
      );
    },
    retryParked: (signal) => {
      const pending = deps
        .listParked()
        .filter((entry) => entry.canRetry && !retrying.has(entry.id));

      for (const entry of pending) {
        retrying.add(entry.id);

        ignoreRejection(runRetry(entry, signal), 'runRetry logs failures');
      }

      return Promise.resolve(pending.length);
    },
  };
}

function logStopped(impId: string, error: unknown): void {
  getImpdLogger('imps').warning('operation on imp {impId} stopped: {error}', {
    impId,
    error: getErrorMessage(error),
  });
}
