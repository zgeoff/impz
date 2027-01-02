import { defineOperation, queueOperation, readOperation } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpTransaction } from '../../../platform/db/open-database';
import { ImpdError, isImpdError } from '../../../platform/errors/impd-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildStoppingRefusal } from '../../errors/build-stopping-refusal';
import { GROW_KIND, GROW_RECOVERY } from '../../events/constants';
import { formatOperationPrincipal } from '../../events/format-operation-principal';
import { readImpById } from '../../rows/list-imps';
import { withRefusableTransaction } from '../../rows/with-refusable-transaction';
import type { ObservedImpFact } from '../../state/types';
import { writeImpFact } from '../../state/write-imp-fact';
import { buildRefused, isRefused } from '../../tables/refused';
import type { ImpID } from '../../tables/types';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import type { WorkCaller } from '../../write-imp/ask';
import { EMPTY_DISK, MISSING_DISK } from './measure-imp-disk';
import type { GrowCalls } from './types';

export { GROW_KIND, GROW_RECOVERY } from '../../events/constants';

const Params = z.strictObject({
  beforeBytes: z.int().nonnegative().nullable(),
  targetBytes: z.int().positive(),
  vmId: z.string().nullable(),
});

const FitError = z.strictObject({
  code: z.enum(['AGENT_OUTDATED', 'INTERNAL_SERVER_ERROR']),
  message: z.string(),
});

interface GrowTurn {
  readonly imp: HeldRecord;
  readonly calls: GrowCalls;
}

export function createGrowOperation() {
  const held = new Map<string, GrowTurn>();

  const readCurrent = async (id: string, targetId: string | null) => {
    const turn = held.get(id);

    invariant(turn && turn.imp.id === targetId, 'A resize needs its imp turn');

    const calls = turn.calls;

    const current = await readImpById(calls.db, turn.imp.id);

    invariant(current);

    const imp = toHeldRecord(turn.imp, current);

    const write = (fact: ObservedImpFact) => async (trx: ImpTransaction) => {
      const updated = await writeImpFact(trx, {
        id: imp.id,
        at: calls.db.log.now(),
        fact: { ...fact, expected: imp },
      });

      invariant(updated, 'The imp changed while its disk grew');
    };

    const fail = (error: string) => async (trx: ImpTransaction) => {
      if (imp.state !== 'error' || imp.error !== error) {
        await write({ kind: 'failed', error, survivor: imp.vmId })(trx);
      }
    };

    const checkDisk = async () => {
      const actual = await calls.disk.readDiskBytes(toTagged<ImpID>(imp.id));

      if (actual === imp.diskBytes) {
        return null;
      }

      const code = 'INTERNAL_SERVER_ERROR';

      if (actual === null || actual === 0) {
        const message = actual === null ? MISSING_DISK : EMPTY_DISK;

        return { result: { code, message }, write: fail(message) };
      }

      return {
        result: { code, message: 'The disk size changed after growth.' },
        write: write({ kind: 'disk-measured', diskBytes: actual }),
      };
    };

    return { calls, imp, write, fail, checkDisk };
  };

  const definition = defineOperation<z.infer<typeof Params>, ImpTransaction>({
    kind: GROW_KIND,
    isRecoveryDeferred: true,
    parseParams: (value) => Params.parse(value),
    prepareSuccess: async (operation) => {
      const current = await readCurrent(operation.id, operation.targetId);
      const changed = await current.checkDisk();

      return changed ?? {};
    },
    steps: {
      grow: {
        kind: 'final',
        onRestart: 'rerun',
        refreshOnRetry: true,
        run: async (ctx) => {
          const current = await readCurrent(ctx.operationId, ctx.targetId);

          const imp = current.imp;
          const disk = current.calls.disk;
          const id = toTagged<ImpID>(imp.id);
          const target = ctx.params.targetBytes;

          if (
            imp.state === 'creating' ||
            imp.claim !== undefined ||
            (imp.vmId !== null && (imp.state !== 'running' || imp.vmId !== ctx.params.vmId))
          ) {
            return { kind: 'unsettled', why: 'The imp or its disk owner changed.' };
          }

          // A timed-out grow can have landed. Only the independent measurement settles it.
          let failure: string | undefined;

          try {
            await disk.growDisk(id, target, 'resize');
          } catch (error) {
            failure = getErrorMessage(error);
          }

          const actual = await disk.readDiskBytes(id);

          if (actual === null || actual === 0) {
            const why = actual === null ? MISSING_DISK : EMPTY_DISK;

            return {
              kind: 'failed',
              code: actual === null ? 'disk_missing' : 'disk_empty',
              why,
              write: current.fail(why),
            };
          }

          if (actual < target) {
            if (actual === ctx.params.beforeBytes) {
              return { kind: 'unchanged', why: failure ?? 'The disk did not grow.' };
            }

            return { kind: 'unsettled', why: GROW_RECOVERY };
          }

          return { kind: 'done', write: current.write({ kind: 'disk-grown', diskBytes: actual }) };
        },
      },
      fit: {
        kind: 'after',
        onRestart: 'rerun',
        run: async (ctx) => {
          const current = await readCurrent(ctx.operationId, ctx.targetId);

          const imp = current.imp;

          // Even a dirty header or a missing disk must not release a turn still owned by
          // a host writer from an earlier daemon.
          if (ctx.params.vmId === null || imp.state !== 'running') {
            await current.calls.waitForWriter(imp.id);
          }

          const changed = await current.checkDisk();

          if (changed !== null) {
            return changed;
          }

          getImpdLogger('imps')
            .with({ imp: imp.name })
            .info('disk grown to {diskMib} MiB', { diskMib: String(imp.diskBytes / 1024 ** 2) });

          if (
            !imp.isDiskGrowPending ||
            imp.state === 'sleeping' ||
            imp.hasOopsHold ||
            imp.claim !== undefined
          ) {
            return {};
          }

          if (imp.state === 'running') {
            if (imp.vmId === null || imp.vmId !== ctx.params.vmId) {
              return {};
            }

            try {
              await current.calls.fitGuest(imp);
            } catch (error) {
              const code = isImpdError(error, 'AGENT_OUTDATED')
                ? 'AGENT_OUTDATED'
                : 'INTERNAL_SERVER_ERROR';

              return { result: { code, message: getErrorMessage(error) } };
            }

            return { write: current.write({ kind: 'disk-fitted', vmID: imp.vmId }) };
          }

          if (imp.vmId !== null || (imp.state !== 'stopped' && imp.state !== 'error')) {
            return {};
          }

          const fitted = await current.calls.fitHost(imp);

          if (fitted === 'skipped') {
            return {};
          }

          // Even a failed filesystem resize may have written to the disk.
          return { write: current.write({ kind: 'disk-fitted', vmID: null, pending: !fitted }) };
        },
      },
    },
  });

  const runHeld = async (
    imp: HeldRecord,
    id: string,
    calls: GrowCalls,
    params?: z.infer<typeof Params>,
  ) => {
    held.set(id, { imp, calls });

    try {
      const guard =
        params === undefined ? undefined : { kind: GROW_KIND, targetId: imp.id, params };

      await calls.findRunner().run(id, guard);
    } finally {
      held.delete(id);
    }
  };

  return {
    definition,
    runHeld,
    start: async (
      imp: HeldRecord,
      targetBytes: number,
      caller: WorkCaller | undefined,
      calls: GrowCalls,
    ) => {
      const beforeBytes = await calls.disk.readDiskBytes(toTagged<ImpID>(imp.id));

      const params = Params.parse({ beforeBytes, targetBytes, vmId: imp.vmId });

      const queued = await withRefusableTransaction(calls.db, async (trx, now) => {
        const denied = await caller?.checkAllowed(trx);

        if (isRefused(denied)) {
          return denied;
        }

        return queueOperation(
          trx,
          definition,
          {
            params,
            targetId: imp.id,
            principal: caller === undefined ? 'impd' : formatOperationPrincipal(caller.id),
            parentId: null,
            retryKey: null,
            now,
          },
          calls.ids,
        );
      });

      if (isRefused(queued)) {
        return queued;
      }

      invariant(queued.kind === 'queued');

      const id = queued.operationId;

      await runHeld(imp, id, calls, params);

      const runner = calls.findRunner();

      if (runner.readParked(id) !== null) {
        throw new ImpdError('PARKED', {
          message: GROW_RECOVERY,
          data: { operationID: id, why: GROW_RECOVERY },
        });
      }

      const work = await readOperation(calls.db, id);

      invariant(work);

      if (work.state === 'queued' || work.state === 'running') {
        return buildStoppingRefusal();
      }

      if (work.state === 'cancelled') {
        return buildRefused(
          'PRECONDITION_FAILED',
          'The disk resize was cancelled before growth started.',
        );
      }

      if (work.state !== 'succeeded') {
        throw new ImpdError('INTERNAL_SERVER_ERROR', {
          message:
            work.error?.code === 'disk_missing' || work.error?.code === 'disk_empty'
              ? work.error.message
              : 'The disk did not grow.',
        });
      }

      if (work.result !== null) {
        const error = FitError.parse(work.result);

        if (error.code === 'AGENT_OUTDATED') {
          return buildRefused(error.code, error.message);
        }

        throw new ImpdError(error.code, { message: error.message });
      }

      const grown = await readImpById(calls.db, imp.id);

      invariant(grown);

      return grown;
    },
  };
}
