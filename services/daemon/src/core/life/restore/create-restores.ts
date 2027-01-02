import { queueOperation, readOperation } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../../platform/db/open-database';
import { ImpdError } from '../../../platform/errors/impd-error';
import { buildStoppingRefusal } from '../../errors/build-stopping-refusal';
import { formatOperationPrincipal } from '../../events/format-operation-principal';
import { readImpById } from '../../rows/list-imps';
import type { ImpRecord } from '../../rows/list-imps';
import { withRefusableTransaction } from '../../rows/with-refusable-transaction';
import { buildRefused, isRefused } from '../../tables/refused';
import type { Refused } from '../../tables/refused';
import type { HeldRecord } from '../../turns/types';
import type { CallAsk, CheckAsk } from '../../write-imp/ask';
import { buildWorkCaller } from '../../write-imp/build-work-caller';
import { buildChildBoot } from '../boot/build-child-boot';
import type { ChildVmOps } from '../boot/types';
import { buildRestoreCalls } from './build-restore-calls';
import { RESTORE_KIND } from './create-restore-operation';
import type { createRestoreOperation } from './create-restore-operation';
import type { RestoreCalls, RestoreDependencies } from './types';

interface RestoresDeps extends RestoreDependencies, Pick<RestoreCalls, 'prepareRestart'> {
  readonly ops: ChildVmOps;
  readonly restores: Pick<ReturnType<typeof createRestoreOperation>, 'definition' | 'runHeld'>;
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly checkAsk: CheckAsk;
  readonly listParked: () => readonly { readonly id: string; readonly why: string }[];
}

interface RestoreSource {
  readonly id: string;
  readonly storageKey: string;

  // whose disk the checkpoint holds, and whether that imp still owed its guest a new identity
  readonly identity?: { readonly origin: string; readonly wasPending: boolean } | undefined;
}

export interface Restores {
  readonly startRestore: (
    imp: HeldRecord,
    checkpoint: RestoreSource,
    ask: CallAsk,
  ) => Promise<ImpRecord | Refused>;

  // goes on with a restore that was cut, under its imp's turn
  readonly resumeRestore: (imp: HeldRecord, id: string) => Promise<void>;
}

export function createRestores(deps: RestoresDeps): Restores {
  const calls = buildRestoreCalls(deps, deps.ops, deps.prepareRestart);
  const resumedCalls = { ...calls, ...buildChildBoot(deps, deps.ops, true) };

  return {
    startRestore: async (imp, checkpoint, ask) => {
      invariant(imp.state !== 'creating');

      const identity = checkpoint.identity;
      const caller = buildWorkCaller(deps, ask, imp);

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

      const finish = await deps.prepareRestart(imp);

      const queued = await withRefusableTransaction(deps.db, async (trx, now) => {
        const denied = await caller?.checkAllowed(trx);

        return isRefused(denied)
          ? denied
          : queueOperation(trx, deps.restores.definition, { ...input, now }, deps.ids);
      });

      if (isRefused(queued)) {
        return queued;
      }

      invariant(queued.kind === 'queued');

      const runner = deps.findRunner();
      const id = queued.operationId;

      await deps.restores.runHeld(
        imp,
        id,
        { ...calls, prepareRestart: () => Promise.resolve(finish) },
        {
          run: (operationId) =>
            runner.run(operationId, { kind: RESTORE_KIND, targetId: imp.id, params: input.params }),
        },
      );

      const work = await readOperation(deps.db, id);

      invariant(work !== null);

      const parked = deps.listParked().find((entry) => entry.id === id);

      if (parked !== undefined) {
        throw new ImpdError('PARKED', {
          message: `restore ${id} is parked`,
          data: { operationID: id, why: parked.why },
        });
      }

      if (work.state === 'running' || work.state === 'queued') {
        return buildStoppingRefusal();
      }

      deps.faults.forgetEnd(imp.id);

      if (work.state === 'cancelled') {
        return buildRefused(
          'CANCELLED',
          'The checkpoint restore was cancelled before the disk changed.',
        );
      }

      if (work.state !== 'succeeded') {
        throw new ImpdError('INTERNAL_SERVER_ERROR', {
          message: `Could not restore checkpoint ${checkpoint.id} on ${imp.name}.`,
        });
      }

      const restored = await readImpById(deps.db, imp.id);

      invariant(restored);

      return restored;
    },
    resumeRestore: async (imp, id) => {
      await deps.restores.runHeld(imp, id, resumedCalls, deps.findRunner());

      if (deps.faults.findEnd(imp.id) !== undefined) {
        const work = await readOperation(deps.db, id);

        if (work !== null && work.endedAt !== null) {
          deps.faults.forgetEnd(imp.id);
        }
      }
    },
  };
}
