import type { JsonValue } from '@bufbuild/protobuf';
import type { ServicesList } from '@impz/agent-protocol';
import { ServiceListSchema } from '@impz/api';
import { ignoreRejection, toTagged } from '@zgeoff/std';
import type { Call, Caller, Handlers } from '../../api/types';
import type { ReadSnapshotMetadata, StopHooks } from '../../core/life/stop/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpID, Log, Trx } from '../../core/tables/types';
import type { Check } from '../../core/write-imp/ask';
import type { Imp } from '../../core/write-imp/imp';
import { createServiceAddresses } from './create-service-addresses';
import { createServiceApi } from './create-service-api';
import { openGuestToList } from './open-guest-to-list';
import type { PUBLIC } from './public';
import { readAskedImp } from './read-asked-imp';
import { toApiService } from './to-api-service';
import type { AddressDeps, GuestDeps, ServiceAsk } from './types';

const MANAGE = { scope: 'manage' } as const;

interface GuestServiceDeps
  extends GuestDeps, Omit<AddressDeps, 'now' | 'reportReconcileFailure' | 'guest'> {
  readonly access: { readonly checkImp: (caller: Caller, need: typeof MANAGE) => Check };
  readonly encodeSnapshotServices: (listed: ServicesList) => JsonValue;
  readonly stopping: AbortSignal;
  readonly log: Pick<Log, 'warn'>;
  readonly readLegacyServices: (id: ImpID) => Promise<ServicesList | undefined>;
  readonly readCapturedServices: (id: ImpID, trx: Trx) => Promise<ServicesList | undefined>;
  readonly listImps: (which: 'all') => Promise<readonly Imp[]>;
}

export function createGuestServices(deps: GuestServiceDeps) {
  const store = createServiceAddresses({
    ...deps,
    now: deps.clock.now,
    reportReconcileFailure: (row, error) => {
      deps.log.warn('could not settle guest service address', {
        imp: row.impID,
        service: row.service,
        error: error instanceof Error ? error.name : 'Error',
      });
    },
  });

  const addresses = store.addresses;
  const tables = store.tables;
  const guest = deps.guest;

  const listOpenAddresses = (id: ImpID) =>
    tables.select().from('unsettled_addresses').where('impID', '=', id).list();

  const settleBeforeList = async (from: ServiceAsk): Promise<Refused | null> => {
    const id = from.ask.id;

    const [pending] = await listOpenAddresses(id);

    if (pending === undefined) {
      return null;
    }

    const found = await openGuestToList(deps, from);

    if (isRefused(found)) {
      return found;
    }

    if (found.kind === 'asleep') {
      return null;
    }

    const opened = found.opened;

    try {
      const open = await addresses.settleReservations(id);

      await addresses.settleObserved(
        open,
        (row) => guest.readAttempt(opened, row.service, row.attempt),
        opened.vmID,
      );
    } finally {
      opened.end();
    }

    return null;
  };

  const api = createServiceApi({
    ...deps,
    addresses,
    readSavedServices: async (imp) => {
      const [row] = await tables
        .select()
        .from('saved_services')
        .where('impID', '=', imp.id)
        .where('run', '=', buildRun(imp))
        .list();

      if (row !== undefined) {
        const services: unknown = JSON.parse(row.services);

        return ServiceListSchema.parse({ services, recorded: true }).services;
      }

      const legacy = await deps.readLegacyServices(imp.id);

      return legacy?.services.map((entry) => toApiService(entry, guest.formatSignal));
    },
  });

  const makeManageProbe = (call: Call) => async (): Promise<boolean | Refused> => {
    const asked = await readAskedImp(deps, { id: call.impID, by: call.by });

    if (isRefused(asked)) {
      return asked;
    }

    const managed = await readAskedImp(deps, {
      id: call.impID,
      by: deps.access.checkImp(call.caller, MANAGE),
    });

    return !isRefused(managed);
  };

  const makeAddressCheck =
    (call: Call): Check =>
    async (trx, imp) => {
      const refused = await call.by(trx, imp);

      const checkManage = deps.access.checkImp(call.caller, MANAGE);

      return refused ?? checkManage(trx, imp);
    };

  const procedures: Handlers<'guest-services', { readonly 'guest-services': typeof PUBLIC }> = {
    services: {
      list: async (_input, call) => {
        const from = buildAsk(call, call.signal);

        const refused = await settleBeforeList(from);

        return (
          refused ?? addresses.readListing(call.impID, () => api.listServices(from), call.signal)
        );
      },
      add: async (input, call) => {
        const by = input.port === undefined ? call.by : makeAddressCheck(call);

        const refused = await api.addService(
          { caller: call.caller, ask: { id: call.impID, by } },
          input.service,
          {
            probeManage: makeManageProbe(call),
            port: input.port,
            replace: input.replace === true,
          },
        );

        return refused ?? {};
      },
      remove: async (input, call) => {
        const refused = await api.removeService(
          buildAsk(call),
          input.service,
          makeManageProbe(call),
        );

        return refused ?? {};
      },
      restart: async (input, call) => {
        const refused = await api.restartService(
          buildAsk(call),
          input.service,
          makeManageProbe(call),
        );

        return refused ?? {};
      },
      logs: (input, call) =>
        api.openServiceLogs(buildAsk(call, call.signal), {
          service: input.service,
          lines: input.lines ?? 100,
          follow: input.follow ?? false,
        }),
    },
  };

  const settleSent = async (imp: Imp): Promise<Refused | null> => {
    const open = await addresses.settleReservations(imp.id);

    if (open.length === 0 || imp.state !== 'running' || deps.stopping.aborted) {
      return null;
    }

    const found = await openGuestToList(deps, {
      caller: null,
      ask: { id: imp.id, by: 'impd', signal: deps.stopping },
    });

    if (isRefused(found)) {
      return found;
    }

    if (found.kind === 'asleep') {
      return null;
    }

    const opened = found.opened;

    try {
      if (opened.vmID !== imp.vmID) {
        return null;
      }

      await addresses.settleObserved(
        open,
        async (row) => {
          deps.stopping.throwIfAborted();

          const service = await guest.readAttempt(opened, row.service, row.attempt);

          deps.stopping.throwIfAborted();

          return service;
        },
        opened.vmID,
      );
    } finally {
      opened.end();
    }

    return null;
  };

  const settleAddresses = async (imp: Imp) => {
    const warn = (error: string) => {
      deps.log.warn('could not settle guest service addresses', { imp: imp.id, error });
    };

    if (deps.stopping.aborted) {
      return;
    }

    try {
      const refused = await settleSent(imp);

      if (refused !== null) {
        warn(refused.code);
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';

      warn(name);
    }
  };

  const hooks: StopHooks = {
    beforeStop: (targetImp, notice) => {
      if (notice.to !== 'sleeping') {
        return Promise.resolve(null);
      }

      const id = toTagged<ImpID>(targetImp.id);

      return Promise.resolve(async (joined) => {
        await deps.transact(async (trx) => {
          const slept = await deps.writeImp(trx, { id, by: 'impd' }, {});

          if (isRefused(slept) || slept.state !== 'sleeping') {
            return null;
          }

          const listed = await deps.readCapturedServices(id, trx);

          if (listed === undefined) {
            return null;
          }

          const services = JSON.stringify(
            listed.services.map((entry) => toApiService(entry, guest.formatSignal)),
          );

          await tables.putFor(trx, slept, 'saved_services', { run: buildRun(slept), services });

          return null;
        }, joined);
      });
    },
  };

  const readSnapshotMetadata: ReadSnapshotMetadata = async (dial) => {
    try {
      const listed = await guest.list({ dial }, 1000);

      return { services: deps.encodeSnapshotServices(listed) };
    } catch {
      return {};
    }
  };

  const close = () => {
    api.endLogFollows();
  };

  return {
    name: 'guest-services' as const,
    readSnapshotMetadata,
    procedures,
    hooks,
    holdServicePorts: (id: string, hold: DisposableStack) =>
      store.holdServicePorts(toTagged<ImpID>(id), hold),
    checkMovable: async (id: string): Promise<Refused | null> => {
      const [open] = await listOpenAddresses(toTagged<ImpID>(id));

      return open === undefined
        ? null
        : buildRefused(
            'BUSY',
            'A service address is unsettled. Wake the imp and list its services before moving it.',
          );
    },
    afterImps: async () => {
      const unfollow = deps.followImps('all', (change) => {
        const next = change.after;

        if (
          next?.claim === null &&
          next.state === 'running' &&
          (change.before?.vmID !== next.vmID ||
            change.before?.state !== 'running' ||
            change.before?.claim !== null)
        ) {
          ignoreRejection(settleAddresses(next), 'guest services settle independently of the wake');
        }
      });

      deps.stopping.addEventListener('abort', unfollow, { once: true });

      const open = await tables.select().from('unsettled_addresses').list();

      const affected = new Set(open.map((row) => row.impID));

      if (affected.size === 0) {
        return;
      }

      const imps = await deps.listImps('all');

      for (const imp of imps) {
        if (affected.has(imp.id) && imp.claim === null) {
          ignoreRejection(settleAddresses(imp), 'guest services settle independently of startup');
        }
      }
    },
    open: () => {
      deps.stopping.addEventListener('abort', close, { once: true });

      return Promise.resolve(undefined);
    },
  };
}

function buildRun(imp: Imp): string {
  return [imp.wakes, imp.coldBoots.at(-1)?.bootID, imp.sleptAtMs].join('/');
}

function buildAsk(call: Call, signal?: AbortSignal): ServiceAsk {
  return {
    caller: call.caller,
    ask: { id: call.impID, by: call.by, ...(signal !== undefined && { signal }) },
  };
}
