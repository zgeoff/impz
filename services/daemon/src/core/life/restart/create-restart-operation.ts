import { defineOperation, queueOperation, readOperation } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { readImpById } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { RESTART_KIND, RESTART_RECOVERY } from '../../../platform/db/operations/constants';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { ObservedImpFact } from '../../state/types';
import { writeImpFact } from '../../state/write-imp-fact';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import type { ChildBoot } from '../boot/build-child-boot';
import { runAfterBoot } from '../hooks/run-after-boot';
import type { StartHookCalls } from '../hooks/types';

export { RESTART_KIND, RESTART_RECOVERY } from '../../../platform/db/operations/constants';

const Params = z.strictObject({
  vmId: z.string(),
  action: z.enum(['restart', 'snapshot']),
  reason: z.string(),
});

interface RestartCalls extends ChildBoot {
  readonly db: ImpDatabase;
  readonly startHooks: Pick<StartHookCalls, 'runAfterStart'>;
  readonly rememberStartup: (imp: HeldRecord) => void;
  readonly hasStrays: (imp: HeldRecord) => boolean;
  readonly prepareRestart: (imp: HeldRecord) => Promise<(trx: ImpTransaction) => Promise<void>>;
  readonly snapshot: (imp: HeldRecord, operationId: string) => Promise<void>;
  readonly halt: (imp: HeldRecord, recovering: boolean, reason: string) => Promise<ObservedImpFact>;
}

interface RestartTurn {
  readonly imp: HeldRecord;
  readonly calls: RestartCalls;
  readonly recovering: boolean;
}

export function createRestartOperation() {
  const held = new Map<string, RestartTurn>();

  const readTurn = async (id: string, targetId: string | null) => {
    const turn = held.get(id);

    invariant(turn && turn.imp.id === targetId, 'A restart requires its imp turn');

    const row = await readImpById(turn.calls.db, turn.imp.id);

    invariant(row);

    const imp = toHeldRecord(turn.imp, row);

    const write = (fact: ObservedImpFact) => async (trx: ImpTransaction) => {
      const changed = await writeImpFact(trx, {
        id: imp.id,
        at: turn.calls.db.log.now(),
        fact: { ...fact, expected: imp },
      });

      invariant(changed, 'The VM changed during the watchdog restart');
    };

    return { imp, calls: turn.calls, recovering: turn.recovering, write };
  };

  const definition = defineOperation<z.infer<typeof Params>, ImpTransaction>({
    kind: RESTART_KIND,
    isRecoveryDeferred: true,
    parseParams: (value) => Params.parse(value),
    prepareSuccess: async (work) => {
      if (typeof work.result === 'string') {
        return { result: work.result };
      }

      const turn = await readTurn(work.id, work.targetId);

      const imp = turn.imp;
      const calls = turn.calls;
      const write = turn.write;

      if (turn.recovering) {
        calls.rememberStartup(imp);
      }

      if (calls.hasStrays(imp)) {
        const error = "impd could not stop the VMs that share this imp's socket";

        return { result: error, write: write({ kind: 'failed', survivor: imp.vmId, error }) };
      }

      const loss = await calls.settleRestoredGuest(
        imp,
        'the watchdog guest exited before the restart finished',
      );

      if (loss?.kind === 'failed') {
        return { result: loss.error, write: write(loss) };
      }

      return { result: null };
    },
    steps: {
      stop: {
        kind: 'final',
        onRestart: 'rerun',
        refreshOnRetry: true,
        run: async (ctx) => {
          const turn = await readTurn(ctx.operationId, ctx.targetId);

          const imp = turn.imp;
          const calls = turn.calls;
          const write = turn.write;

          // An older daemon can recover a diagnostic sleep and write its own stop during undo.
          // The restart still owes a checked halt of the original group and the hook writes.
          const stopped =
            imp.state === 'stopped' &&
            imp.vmId === null &&
            ctx.params.action === 'snapshot' &&
            ctx.undoRecord !== null;

          if (!stopped && (imp.state !== 'running' || imp.vmId !== ctx.params.vmId)) {
            return { kind: 'unchanged', why: 'The VM changed before the watchdog restart.' };
          }

          const original = stopped ? toHeldRecord(imp, { ...imp, vmId: ctx.params.vmId }) : imp;

          const finish = await calls.prepareRestart(original);

          if (ctx.params.action === 'snapshot') {
            await calls.snapshot(original, ctx.operationId);
          }

          // A snapshot can kill the VM, but only a checked stop rules out a survivor.
          const fact = await calls.halt(original, turn.recovering, ctx.params.reason);

          if (fact.kind === 'failed') {
            const error = ['VM', original.vmId, fact.error].join(' ');

            return {
              kind: 'failed',
              code: 'VM_ALIVE',
              why: error,
              write: write({ ...fact, error }),
            };
          }

          invariant(fact.kind === 'stopped');

          return {
            kind: 'done',
            write: async (trx) => {
              if (!stopped) {
                await write(fact)(trx);
              }

              await finish(trx);
            },
          };
        },
      },
      boot: {
        kind: 'after',
        onRestart: 'rerun',
        refreshOnRetry: true,
        run: async (ctx) => {
          const turn = await readTurn(ctx.operationId, ctx.targetId);

          const imp = turn.imp;
          const calls = turn.calls;
          const write = turn.write;
          const heldFailure = imp.state === 'error' && imp.hasOopsHold && ctx.undoRecord !== null;

          invariant((heldFailure || imp.state === 'stopped') && imp.vmId === null);

          const fact = await calls.boot(
            imp,
            { operationId: ctx.operationId, step: 'boot' },
            ctx.undoRecord,
            { reason: ctx.params.reason, signal: ctx.signal },
          );

          if (heldFailure && fact?.kind === 'failed' && fact.survivor === null) {
            // A recovered child already committed this VM's kernel fault and the hold.
            return { result: imp.error ?? fact.error };
          }

          invariant(
            fact?.kind === 'running' || fact?.kind === 'failed' || fact?.kind === 'stopped',
          );

          if (fact.kind === 'running') {
            return { result: true, write: write(fact) };
          }

          const message = fact.error ?? 'the watchdog boot was refused';

          getImpdLogger('imps').with({ imp: imp.name }).info('{message}', { message });

          return {
            result: message,
            write: write({ ...fact, error: message.split('\n')[0] ?? message }),
          };
        },
      },
    },
  });

  const runHeld = async (
    turn: RestartTurn,
    id: string,
    runner: Pick<OperationRunner<ImpTransaction>, 'run'>,
  ) => {
    held.set(id, turn);

    try {
      await runner.run(id);

      await runAfterBoot(turn.calls, turn.imp);

      const work = await readOperation(turn.calls.db, id);

      invariant(work);

      const logger = getImpdLogger('imps').with({ imp: turn.imp.name });

      if (work.state === 'succeeded' && work.result === null) {
        logger.info('the watchdog booted it cold');
      } else {
        const detail = typeof work.result === 'string' ? work.result : RESTART_RECOVERY;

        logger.warning('the watchdog restart failed: {error}', {
          error: work.error?.message ?? detail,
        });
      }
    } finally {
      held.delete(id);
    }
  };

  return {
    definition,
    runHeld,
    queue: async (
      imp: HeldRecord,
      action: 'restart' | 'snapshot',
      db: ImpDatabase,
      ids: OperationIdSource,
    ) => {
      invariant(imp.vmId !== null);

      const params = {
        vmId: imp.vmId,
        action,
        reason: 'the watchdog restarted it: its agent stopped answering',
      };

      const queued = await withImpTransaction(db, (trx, now) =>
        queueOperation(
          trx,
          definition,
          {
            params,
            targetId: imp.id,
            principal: 'impd',
            parentId: null,
            retryKey: null,
            now,
          },
          ids,
        ),
      );

      invariant(queued.kind === 'queued');

      return { id: queued.operationId, guard: { kind: RESTART_KIND, targetId: imp.id, params } };
    },
  };
}
