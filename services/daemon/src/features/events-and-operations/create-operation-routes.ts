import { waitForChange } from '@impz/durable';
import type { Handlers, HostCall, Sight } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { HostCheck } from '../../core/write-imp/ask';
import { raceAbort } from './race-abort';
import type { OperationRouteDeps, Work } from './types';

const LIST_LIMIT = 100;
const WAIT_MAX_MS = 60_000;

type OperationHandlers = Handlers<'events-and-operations'>['operations'];

interface OperationRoutes extends Omit<OperationHandlers, 'get'> {
  readonly read: OperationHandlers['get'];
}

export function createOperationRoutes(deps: OperationRouteDeps): OperationRoutes {
  // work that the caller may not see answers as work that doesn't exist
  const pickSeen = (sight: Sight, work: Work | null, id: string): Work | Refused =>
    work !== null && deps.access.isWorkVisible(sight, work)
      ? work
      : buildRefused('NOT_FOUND', `operation ${id} not found`, { kind: 'operation', name: id });

  const readLive = async (
    call: Pick<HostCall, 'readCaller'>,
    id: string,
  ): Promise<Work | Refused> => {
    const live = await call.readCaller();
    const work = await deps.works.read(id);

    return pickSeen(live, work, id);
  };

  // Returns the work once the check passes, or as it is when the time is up
  const waitUntil = async (
    call: Pick<HostCall, 'readCaller' | 'signal'>,
    id: string,
    isChanged: (work: Work | null) => boolean,
  ): Promise<Work | Refused> => {
    const timeout = new AbortController();

    const cancel = deps.clock.schedule(() => {
      timeout.abort();
    }, WAIT_MAX_MS);

    const signal = AbortSignal.any([call.signal, timeout.signal]);

    try {
      await waitForChange(deps.works.changes, {
        read: () => deps.works.read(id),
        isChanged,
        signal,
      });

      const seen = await readLive(call, id);

      if (isRefused(seen) || seen.isOpen) {
        return seen;
      }

      // the work can go on after its first operation, and reads as running until it is over
      await raceAbort(() => deps.works.waitForEnd(id), signal);

      return await readLive(call, id);
    } finally {
      cancel();
    }
  };

  const makeCancelCheck =
    (caller: HostCall['caller'], id: string): HostCheck =>
    async (trx) => {
      const live = await deps.access.readCaller(caller, trx);

      if (isRefused(live)) {
        return live;
      }

      const work = await deps.works.read(id, trx);

      const seen = pickSeen(live, work, id);

      if (isRefused(seen)) {
        return seen;
      }

      if (seen.imp !== null) {
        return live.caller.access.decideImp(seen.imp, 'manage', live.nowMs);
      }

      return seen.probeHostWork() ? deps.access.checkHost(caller, 'manage')(trx) : null;
    };

  return {
    read: async (input, call) => {
      const seen = await readLive(call, input.id);

      return isRefused(seen) ? seen : seen.show();
    },

    list: async (input, call) => {
      const live = await call.readCaller();
      const works = await deps.works.list();

      return works
        .filter((work) => deps.access.isWorkVisible(live, work))
        .toSorted(
          (left, right) =>
            Number(right.isOpen) - Number(left.isOpen) ||
            right.createdAtMs - left.createdAtMs ||
            right.id.localeCompare(left.id),
        )
        .slice(0, input?.limit ?? LIST_LIMIT)
        .map((work) => work.show());
    },

    wait: async (input, call) => {
      const id = input.id;
      const revision = input.revision;

      const first = await readLive(call, id);

      if (isRefused(first)) {
        return first;
      }

      const seen = await waitUntil(
        call,
        id,
        (work) =>
          work === null ||
          work.isParked ||
          !work.isOpen ||
          (revision !== undefined && work.revision > revision),
      );

      // the caller's access may have ended while the call waited or read
      if (call.caller.ended.aborted) {
        return buildRefused('UNAUTHORIZED', 'the token behind this call was removed');
      }

      return isRefused(seen) ? seen : seen.show();
    },

    cancel: async (input, call) => {
      const found = await readLive(call, input.id);

      if (isRefused(found)) {
        return found;
      }

      if (found.imp !== null) {
        call.recordImp(found.imp);
      }

      return deps.works.cancel(input.id, makeCancelCheck(call.caller, input.id));
    },
  };
}
