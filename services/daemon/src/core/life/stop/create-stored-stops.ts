import { defineOperation, queueOperation, readOperation } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import { toExactOptional, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { formatOperationPrincipal } from '../../../platform/db/format-operation-principal';
import { readImpById } from '../../../platform/db/list-imps';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTarget } from '../../../platform/db/read-imp-by-target';
import type { RequireLiveCredential } from '../../../platform/db/types';
import { withImpSavepoint, withImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { buildStoppingError } from '../../../platform/errors/build-not-found-error';
import { ImpdError } from '../../../platform/errors/impd-error';
import type { StartTimer } from '../../../platform/process/start-timer';
import type { KernelFault, ObservedImpFact } from '../../state/types';
import { writeImpFact } from '../../state/write-imp-fact';
import { isRefused } from '../../tables/refused';
import type { Refused } from '../../tables/refused';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import type { ClaimToken } from '../../write-imp/claim';
import { prepareStop } from './prepare-stop';
import type { OptionalSleepHow, StopNotice, StopPart } from './types';
import { withForcedStopRows } from './with-forced-stop-rows';

export const STOP_KIND = 'imp.stop';
const RequiredNames = z.array(z.string());

const StopParams = z
  .strictObject({
    vmId: z.string().nullable(),
    before: z.enum(['running', 'sleeping', 'error']),
    token: z
      .string()
      .transform(toTagged<ClaimToken>)
      .optional(),
    notice: z.strictObject({
      to: z.literal('stopped'),
      how: z.enum(['asked', 'forced']),
      required: RequiredNames,
    }),
  })
  .transform(toExactOptional);

interface StopDeps {
  readonly requireLiveCredential: RequireLiveCredential;
  readonly db: ImpDatabase;
  readonly ids: OperationIdSource;
  readonly parts: readonly StopPart[];
  readonly startTimer: StartTimer;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly observeStop: (imp: ImpRecord, recovering: boolean) => Promise<ObservedImpFact>;
  readonly readGuest: (imp: ImpRecord, signal: AbortSignal) => Promise<StopNotice['guest']>;
}

export interface StopOwner {
  readonly parentId?: string;
  readonly caller?: ImpTarget['caller'];

  // the claim that the caller holds the imp by, so a stop that parks can take the imp again
  readonly token?: ClaimToken;
}

interface ForceSleep {
  readonly notice: { readonly to: 'sleeping'; readonly how: 'forced'; readonly required: string[] };
  readonly principal: string;
  readonly check: (trx: ImpTransaction) => Promise<void>;
}

export type SleepRequest = OptionalSleepHow | ForceSleep;

type StopRows = (trx: ImpTransaction) => Promise<void>;

export type StoredStops = ReturnType<typeof createStoredStops>;

export function parseStopToken(params: unknown): ClaimToken | undefined {
  return StopParams.safeParse(params).data?.token;
}

export function createStoredStops(deps: StopDeps) {
  const prepared = new Map<string, StopRows>();
  const sleepRows = new Map<string, StopRows>();

  const required = () =>
    deps.parts.filter((part) => part.hooks?.requiredStopRows === 'forced').map((part) => part.name);

  const prepareRowsWithGuest = async (
    imp: ImpRecord,
    notice: StopNotice,
    names: readonly string[],
    recovery: boolean,
  ): Promise<StopRows | Refused> => {
    const scope = new AbortController();

    const guest = await deps.readGuest(imp, scope.signal);

    const request = { to: notice.to, how: notice.how, guest: guest ?? null };

    const rows = await prepareRows(imp, request, names, recovery).finally(() => {
      scope.abort();
    });

    return rows;
  };

  const ask = async (
    imp: ImpRecord,
    notice: StopNotice,
    names: readonly string[],
    recovery: boolean,
  ): Promise<StopRows> => {
    const rows = await prepareRowsWithGuest(imp, notice, names, recovery);

    invariant(!isRefused(rows));

    return rows;
  };

  const prepareRows = async (
    imp: ImpRecord,
    notice: StopNotice,
    names: readonly string[],
    recovery: boolean,
  ): Promise<StopRows | Refused> => {
    const finish = await prepareStop(imp, deps.parts, notice, {
      startTimer: deps.startTimer,
      stored: { required: names, recovery },
    });

    if (isRefused(finish)) {
      return finish;
    }

    return async (trx) => {
      await finish((write) =>
        withImpSavepoint(trx, (joined) =>
          notice.how === 'forced' ? withForcedStopRows(joined, imp.id, write) : write(joined),
        ),
      );
    };
  };

  const definition = defineOperation<z.infer<typeof StopParams>, ImpTransaction>({
    kind: STOP_KIND,
    parseParams: (value) => StopParams.parse(value),
    steps: {
      stop: {
        kind: 'final',
        refreshOnRetry: true,
        onRestart: 'rerun',
        run: async (ctx) => {
          const id = ctx.targetId;

          invariant(id !== null);

          const imp = await readImpById(deps.db, id);

          if (!imp || imp.vmId !== ctx.params.vmId || imp.state !== ctx.params.before) {
            return { kind: 'unchanged', why: 'The imp or its VM changed before the stop.' };
          }

          const notice = ctx.params.notice;
          const first = prepared.get(ctx.operationId);

          prepared.delete(ctx.operationId);

          const rows = await (first ?? ask(imp, notice, notice.required, true));

          // A required writer may fail after the driver has deleted the VM's group.
          // Keep proof of that stop across retries, even when a foreign process appears.
          const fact =
            ctx.undoRecord === null
              ? await deps.observeStop(imp, first === undefined)
              : readStop(ctx.undoRecord, imp.vmId);

          if (fact.kind === 'stopped' && ctx.undoRecord === null) {
            await ctx.writeUndo(encodeStop(imp.vmId, fact));
          }

          const write = async (trx: ImpTransaction) => {
            const changed = await writeImpFact(trx, {
              id,
              at: deps.db.log.now(),
              fact: { ...fact, expected: imp },
            });

            invariant(changed, 'The VM changed while stopping');

            if (fact.kind === 'stopped') {
              await rows(trx);
            }
          };

          if (fact.kind === 'failed') {
            return { kind: 'failed', code: 'VM_ALIVE', why: fact.error, write };
          }

          return { kind: 'done', write };
        },
      },
    },
  });

  return {
    definition,
    prepareRemoval: (imp: ImpRecord) => ask(imp, { to: 'gone', how: 'asked' }, [], false),
    stop: async (
      imp: HeldRecord,
      how: 'asked' | 'forced',
      owner: StopOwner = {},
    ): Promise<HeldRecord> => {
      invariant(imp.state !== 'creating' && imp.state !== 'stopped');

      const names = how === 'forced' ? required() : [];
      const notice = { to: 'stopped' as const, how, required: names };

      const rows = await ask(imp, notice, names, false);

      const caller = owner.caller;

      const params = {
        before: imp.state,
        vmId: imp.vmId,
        notice,
        ...(owner.token !== undefined && { token: owner.token }),
      };

      const queued = await withImpTransaction(deps.db, async (trx, now) => {
        if (caller !== undefined) {
          await deps.requireLiveCredential(trx, caller, now);
        }

        return queueOperation(
          trx,
          definition,
          {
            params,
            targetId: imp.id,
            parentId: owner.parentId ?? null,
            principal: caller === undefined ? 'impd' : formatOperationPrincipal(caller.id),
            retryKey: null,
            now,
          },
          deps.ids,
        );
      });

      const id = queued.operationId;
      const runner = deps.findRunner();

      prepared.set(id, rows);

      try {
        await runner.run(id, { kind: STOP_KIND, targetId: imp.id, params });
      } finally {
        prepared.delete(id);
      }

      const parked = runner.readParked(id);

      if (parked !== null) {
        throw new ImpdError('PARKED', {
          message: `Stop ${id} is parked`,
          data: { operationId: id, why: parked.why },
        });
      }

      const work = await readOperation(deps.db, id);

      invariant(work);

      if (work.state === 'queued' || work.state === 'running') {
        throw buildStoppingError();
      }

      if (work.error?.code === 'VM_ALIVE') {
        throw new ImpdError('VM_ALIVE', { message: work.error.message });
      }

      if (work.state !== 'succeeded') {
        throw new ImpdError('PRECONDITION_FAILED', {
          message: work.error?.message ?? 'The stop did not finish.',
        });
      }

      const stopped = await readImpById(deps.db, imp.id);

      invariant(stopped);

      return toHeldRecord(imp, stopped);
    },
    sleep: async (
      imp: HeldRecord,
      how: OptionalSleepHow | 'forced',
      transition: (request: SleepRequest) => Promise<HeldRecord>,
      caller?: ImpTarget['caller'],
    ) => {
      const notice = { to: 'sleeping' as const, how };
      const names = how === 'forced' ? required() : [];

      const withGuest =
        how === 'forced' || deps.parts.some((part) => part.hooks?.guestForSleep === true);

      const rows = withGuest
        ? await prepareRowsWithGuest(imp, notice, names, false)
        : await prepareRows(imp, notice, names, false);

      if (isRefused(rows)) {
        return rows;
      }

      sleepRows.set(imp.id, rows);

      try {
        if (how !== 'forced') {
          return await transition(how);
        }

        return await transition({
          notice: { to: 'sleeping', how, required: names },
          principal: caller === undefined ? 'impd' : formatOperationPrincipal(caller.id),
          check: async (trx) => {
            if (caller !== undefined) {
              await deps.requireLiveCredential(trx, caller, deps.db.log.now());
            }
          },
        });
      } finally {
        sleepRows.delete(imp.id);
      }
    },
    prepareSleepRows: async (
      id: string,
      how: OptionalSleepHow | 'forced',
      names: readonly string[] = [],
    ): Promise<StopRows> => {
      const rows = sleepRows.get(id);

      if (rows !== undefined) {
        sleepRows.delete(id);

        return rows;
      }

      const imp = await readImpById(deps.db, id);

      invariant(imp);

      if (how === 'forced') {
        return ask(imp, { to: 'sleeping', how }, names, true);
      }

      const recovered = await prepareRows(imp, { to: 'sleeping', how, guest: null }, names, true);

      invariant(!isRefused(recovered));

      return recovered;
    },
  };
}

const StoredFault = z.object({
  bootID: z.string().nullable(),
  seenAt: z.number(),
  owners: z.array(z.string()).nullable(),
  order: z.enum(['before', 'after']).nullable(),
});

const Stopped = z.strictObject({
  vmId: z.string().nullable(),
  unexpected: z.boolean(),
  fault: StoredFault.nullable(),
});

function readStop(value: unknown, vmId: string | null): ObservedImpFact {
  const saved = Stopped.parse(value);

  invariant(saved.vmId === vmId, 'Stop evidence belongs to another VM');

  const seen = saved.fault;

  const vmOrder = new Map<string, 'before' | 'after'>();

  if (vmId !== null && seen?.order) {
    vmOrder.set(vmId, seen.order);
  }

  const fault: KernelFault | null =
    seen === null
      ? null
      : {
          bootID: seen.bootID,
          seenAt: seen.seenAt,
          owners: seen.owners === null ? null : new Set(seen.owners),
          vmOrder,
        };

  return { kind: 'stopped', unexpected: saved.unexpected, fault };
}

function encodeStop(vmId: string | null, fact: Extract<ObservedImpFact, { kind: 'stopped' }>) {
  const fault = fact.fault;

  return {
    vmId,
    unexpected: fact.unexpected ?? false,
    fault: fault
      ? {
          bootID: fault.bootID,
          seenAt: fault.seenAt,
          owners: fault.owners === null ? null : [...fault.owners].filter((id) => id === vmId),
          order: vmId === null ? null : (fault.vmOrder?.get(vmId) ?? null),
        }
      : null,
  };
}
