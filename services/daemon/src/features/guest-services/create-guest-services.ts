import type { JsonValue } from '@bufbuild/protobuf';
import type { ServicesList } from '@impz/agent-protocol';
import { ServiceListSchema } from '@impz/api';
import { ignoreRejection, toTagged } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import type { Call, Handlers } from '../../api/types';
import type { ReadSnapshotMetadata, StopHooks } from '../../core/life/stop/types';
import { isRefused } from '../../core/tables/refused';
import type { ImpID, Log, Trx } from '../../core/tables/types';
import type { Ask } from '../../core/write-imp/ask';
import type { Imp } from '../../core/write-imp/imp';
import { createServiceAddresses } from './create-service-addresses';
import type { PUBLIC } from './public';
import { readRunningAgent } from './read-running-agent';
import { createServiceApi } from './service-api';
import { toApiService } from './to-api-service';
import type {
  AddressDeps,
  GuestEvents,
  GuestRecord,
  ImpTarget,
  Principal,
  ServiceCalls,
  ServiceRuntime,
} from './types';

interface ImpChange {
  readonly before: Imp | null;
  readonly after: Imp | null;
}

interface GuestServiceDeps extends Omit<AddressDeps, 'now' | 'reportReconcileFailure'> {
  readonly runtime: ServiceRuntime;
  readonly events: GuestEvents;
  readonly guest: ServiceCalls;
  readonly encodeSnapshotServices: (listed: ServicesList) => JsonValue;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
  readonly stopping: AbortSignal;
  readonly log: Pick<Log, 'warn'>;
  readonly readLegacyServices: (imp: GuestRecord) => Promise<ServicesList | undefined>;
  readonly readCapturedServices: (id: ImpID, trx: Trx) => Promise<ServicesList | undefined>;
  readonly requireLive: (principal: Principal | undefined) => Promise<void>;
  readonly requireManage: (trx: Trx, principal: Principal, imp: Imp) => Promise<void>;
  readonly probeManage: (trx: Trx, principal: Principal, imp: Imp) => Promise<boolean>;
  readonly followImps: (which: 'all', listener: (change: ImpChange) => void) => () => void;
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

  const waiting = {
    runtime: deps.runtime,
    guest,
    now: deps.clock.now,
    startTimer: deps.clock.schedule,
  };

  const listOpenAddresses = (id: ImpID) =>
    tables.select().from('unsettled_addresses').where('impID', '=', id).list();

  const settleBeforeList = async (id: ImpID, target: ImpTarget) => {
    const [pending] = await listOpenAddresses(id);

    if (pending === undefined) {
      return;
    }

    const found = await readRunningAgent(waiting, target);

    const dial = found.dial;

    if (dial === null) {
      return;
    }

    const open = await addresses.settleReservations(id);

    await addresses.settleObserved(
      open,
      (row) => guest.readAttempt(dial, row.service, row.attempt),
      found.imp.vmId,
    );
  };

  const api = createServiceApi({
    runtime: deps.runtime,
    guest,
    events: deps.events,
    clock: deps.clock,
    addresses,
    requireLive: deps.requireLive,
    readSleptServices: async (record) => {
      const id = toTagged<ImpID>(record.id);

      const saved = await deps.transact(async (trx) => {
        const imp = await deps.readImp(id, trx);

        if (imp?.state !== 'sleeping') {
          return null;
        }

        const [row] = await tables
          .select(trx)
          .from('saved_services')
          .where('impID', '=', id)
          .where('run', '=', buildRun(imp))
          .list();

        if (row === undefined) {
          return null;
        }

        const services: unknown = JSON.parse(row.services);

        return ServiceListSchema.parse({ services, recorded: true }).services;
      });

      if (saved !== null && !isRefused(saved)) {
        return saved;
      }

      const legacy = await deps.readLegacyServices(record);

      return legacy?.services.map((entry) => toApiService(entry, guest.formatSignal));
    },
    readRunningServices: async (_imp, dial) => {
      const listed = await guest.list(dial);

      return {
        services: listed.services.map((entry) => toApiService(entry, guest.formatSignal)),
        recorded: true,
      };
    },
  });

  const probeManage = (call: Call) =>
    deps.transact(async (trx) => {
      const imp = await deps.readImp(call.impID, trx);

      return imp !== null && deps.probeManage(trx, call.caller.principal, imp);
    });

  const checkFor =
    (call: Call, needsManage: boolean): Ask['by'] =>
    async (trx, imp) => {
      const refused = await call.by(trx, imp);

      if (refused !== null) {
        return refused;
      }

      if (needsManage) {
        await deps.requireManage(trx, call.caller.principal, imp);
      }

      return null;
    };

  const procedures: Handlers<'guest-services', { readonly 'guest-services': typeof PUBLIC }> = {
    services: {
      list: async (_input, call) => {
        const target = buildTarget(call, 'read');

        await settleBeforeList(call.impID, target);

        return addresses.readListing(call.impID, () => api.listServices(target), call.signal);
      },
      add: async (input, call) => {
        await api.addService(buildTarget(call, 'exec'), input.service, {
          probeManage: async () => {
            const allowed = await probeManage(call);

            if (input.port !== undefined && allowed !== true) {
              throw guest.buildFailure(
                'FORBIDDEN',
                'Publishing a service address needs manage on the imp.',
              );
            }

            return allowed === true;
          },
          ask: { id: call.impID, by: checkFor(call, input.port !== undefined) },
          port: input.port,
          replace: input.replace === true,
        });

        return {};
      },
      remove: async (input, call) => {
        await api.removeService(buildTarget(call, 'exec'), input.service, {
          probeManage: async () => (await probeManage(call)) === true,
          ask: { id: call.impID, by: call.by },
        });

        return {};
      },
      restart: async (input, call) => {
        await api.restartService(buildTarget(call, 'exec'), input.service, {
          probeManage: async () => (await probeManage(call)) === true,
        });

        return {};
      },
      logs: (input, call) =>
        api.openServiceLogs(buildTarget(call, 'exec'), {
          service: input.service,
          lines: input.lines ?? 100,
          follow: input.follow ?? false,
        }),
    },
  };

  const settleAddresses = async (imp: Imp) => {
    try {
      if (deps.stopping.aborted) {
        return;
      }

      const open = await addresses.settleReservations(imp.id);

      if (open.length === 0 || imp.state !== 'running' || deps.stopping.aborted) {
        return;
      }

      const found = await readRunningAgent(waiting, {
        kind: 'resolved',
        imp,
        signal: deps.stopping,
      });

      if (found.dial === null || found.imp.vmId !== imp.vmID) {
        return;
      }

      const dial = found.dial;

      await addresses.settleObserved(
        open,
        async (row) => {
          deps.stopping.throwIfAborted();

          const service = await guest.readAttempt(dial, row.service, row.attempt);

          deps.stopping.throwIfAborted();

          return service;
        },
        imp.vmID,
      );
    } catch (error) {
      deps.log.warn('could not settle guest service addresses', {
        imp: imp.id,
        error: error instanceof Error ? error.name : 'Error',
      });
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
      const listed = await guest.list(dial, 1000);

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
    requireMovable: async (id: string) => {
      const [open] = await listOpenAddresses(toTagged<ImpID>(id));

      if (open !== undefined) {
        throw guest.buildFailure(
          'BUSY',
          'A service address is unsettled. Wake the imp and list its services before moving it.',
        );
      }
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

function buildTarget(call: Call, scope: 'read' | 'exec'): ImpTarget {
  return {
    kind: 'resolved',
    imp: call.imp,
    caller: call.caller.principal,
    scope,
    signal: call.signal,
  };
}
