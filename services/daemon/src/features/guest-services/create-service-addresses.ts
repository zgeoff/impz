import { isDeepStrictEqual } from 'node:util';
import type { Service } from '@impz/api';
import { isRecord, toSettledResult } from '@zgeoff/std';
import type { Refused } from '../../core/tables/refused';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID, Trx } from '../../core/tables/types';
import type { Ask } from '../../core/write-imp/ask';
import type { Imp } from '../../core/write-imp/imp';
import { GENERATED_TABLES } from './generated-tables';
import type { Rows } from './generated-tables';
import { pickServiceAddressSettlement } from './pick-service-address-settlement';
import type { Settlement } from './pick-service-address-settlement';
import { SERVICE_LIST_WAIT_MS } from './read-running-agent';
import type { AddressDeps, AddressWork, PendingAddress, ServiceAddresses } from './types';

interface AddressChange {
  readonly service: string;
  readonly port: number | undefined;
  readonly kind: 'add' | 'remove';
}

interface Observation {
  readonly vmId?: string | null;
  readonly skipActive: boolean;
}

export function createServiceAddresses(deps: AddressDeps) {
  const tables = deps.openTables<Rows>(GENERATED_TABLES);

  const active = new Set<string>();
  const forkHolds = new Map<ImpID, number>();
  const listingReaders = new Map<ImpID, { count: number; revision: number }>();

  const markAddressChange = (id: ImpID) => {
    const readers = listingReaders.get(id);

    if (readers !== undefined) {
      readers.revision += 1;
    }
  };

  const readPending = async (id: ImpID, name: string, trx?: Trx) => {
    const [row] = await tables
      .select(trx)
      .from('unsettled_addresses')
      .where('impID', '=', id)
      .where('service', '=', name)
      .list();

    return row;
  };

  const settle = (row: PendingAddress, action: Settlement, observed?: Observation) =>
    deps.transact(async (trx) => {
      const open = await readPending(row.impID, row.service, trx);

      if (
        open?.attempt !== row.attempt ||
        open.mayHaveSent !== row.mayHaveSent ||
        (observed?.skipActive === true && active.has(buildKey(row.impID, row.service)))
      ) {
        return null;
      }

      const imp = await deps.writeImp(trx, { id: row.impID, by: 'impd' }, {});

      if (isRefused(imp)) {
        return imp;
      }

      if (observed?.vmId !== undefined && (imp.state !== 'running' || imp.vmID !== observed.vmId)) {
        return buildRefused('BUSY', 'The guest changed while settling its service address.');
      }

      const previous = action === 'drop' ? null : row.formerPort;

      if (action !== 'keep' && previous !== findPort(imp.servicePorts, row.service)) {
        const ports = buildPorts(imp.servicePorts, row.service, previous);

        const changed = await deps.writeServicePorts(trx, imp, ports);

        if (isRefused(changed)) {
          return changed;
        }
      }

      await tables.removeFor(trx, imp, 'unsettled_addresses', { service: row.service });

      markAddressChange(imp.id);

      return null;
    });

  const take = (ask: Ask, change: AddressChange) =>
    deps.transact(async (trx) => {
      const imp = await deps.writeImp(trx, ask, {});

      if (isRefused(imp)) {
        return imp;
      }

      const service = change.service;
      const port = change.port;
      const kind = change.kind;
      const formerPort = findPort(imp.servicePorts, service);

      if (port === undefined && (kind === 'add' || formerPort === null)) {
        return null;
      }

      if (forkHolds.has(imp.id)) {
        return buildRefused(
          'BUSY',
          'The imp is being forked. Retry the service address change after the copy finishes.',
        );
      }

      if (port !== undefined) {
        const servicePorts = buildPorts(imp.servicePorts, service, port);

        const named = await deps.writeServicePorts(trx, imp, servicePorts);

        if (isRefused(named)) {
          if (named.code === 'CONFLICT' || named.code === 'BAD_REQUEST') {
            await deps.checkAddress(trx, servicePorts, imp);
          }

          return named;
        }
      }

      const row: Omit<PendingAddress, 'impID'> = {
        service,
        attempt: crypto.randomUUID(),
        formerPort,
        kind,
        mayHaveSent: 0,
      };

      await tables.putFor(trx, imp, 'unsettled_addresses', row);

      markAddressChange(imp.id);

      return { ...row, impID: ask.id };
    });

  const markDispatched = (ask: Ask, row: PendingAddress, vmId: string | null) =>
    deps.transact(async (trx) => {
      const imp = await deps.writeImp(trx, ask, {});

      if (isRefused(imp)) {
        return imp;
      }

      const open = await readPending(ask.id, row.service, trx);

      if (
        open?.attempt !== row.attempt ||
        open.mayHaveSent !== 0 ||
        imp.state !== 'running' ||
        imp.vmID !== vmId
      ) {
        return buildRefused('BUSY', 'The guest or service reservation changed before dispatch.');
      }

      const { impID, ...reservation } = open;
      const marked = { ...reservation, mayHaveSent: 1 };

      await tables.putFor(trx, imp, 'unsettled_addresses', marked);

      markAddressChange(imp.id);

      return { ...marked, impID };
    });

  const settleReservations: ServiceAddresses['settleReservations'] = async (id) => {
    const open = await tables.select().from('unsettled_addresses').where('impID', '=', id).list();

    const sent: PendingAddress[] = [];

    for (const row of open) {
      if (!active.has(buildKey(id, row.service))) {
        if (row.mayHaveSent === 0) {
          await settle(row, 'put back', { skipActive: true });
        } else {
          sent.push(row);
        }
      }
    }

    return sent;
  };

  const requireResult = <T>(result: T | Refused): T => {
    if (isRefused(result)) {
      throw deps.guest.buildFailure(result.code, result.message, result.data);
    }

    return result;
  };

  const settleBefore = async (row: PendingAddress, readGuest: AddressWork['readGuest']) => {
    if (row.mayHaveSent === 0) {
      return settle(row, 'put back');
    }

    const listed = await readGuest(row);

    const action = pickServiceAddressSettlement(row, listed.service);

    return settle(row, action, { vmId: listed.vmId, skipActive: false });
  };

  const withAddress = async (ask: Ask, change: AddressChange, work: AddressWork) => {
    const name = change.service;
    const kind = change.kind;
    const key = buildKey(ask.id, name);

    await deps.inOrder(key, async () => {
      active.add(key);

      try {
        const pending = await readPending(ask.id, name);

        if (pending !== undefined) {
          // The wake can see this row while its caller holds the queue.
          const authorized = await deps.transact((trx) => deps.writeImp(trx, ask, {}));

          requireResult(authorized);

          const settled = await settleBefore(pending, work.readGuest);

          requireResult(settled);
        }

        const taken = await take(ask, change);

        const reservation = requireResult(taken);

        if (reservation === null) {
          await work.send({ attempt: undefined, beforeSend: () => Promise.resolve() });

          return;
        }

        let row = reservation;

        try {
          await work.send({
            attempt: row.attempt,
            beforeSend: async (vmId) => {
              const marked = await markDispatched(ask, reservation, vmId);

              row = requireResult(marked);
            },
          });
        } catch (error) {
          if (row.mayHaveSent !== 0 && kind === 'remove' && hasErrorCode(error, 'NOT_FOUND')) {
            await settle(row, 'drop');

            return;
          }

          if (row.mayHaveSent === 0 || isDefinitiveRefusal(deps.guest, error)) {
            await settle(row, 'put back');
          }

          throw error;
        }

        const action = kind === 'remove' ? 'drop' : 'keep';

        await settle(row, action);
      } finally {
        active.delete(key);
      }
    });
  };

  const readAddressState = async (id: ImpID) => {
    const snapshot = await deps.transact(async (trx) => {
      const imp = await deps.readImp(id, trx);

      const rows = await tables
        .select(trx)
        .from('unsettled_addresses')
        .where('impID', '=', id)
        .list();

      return {
        state: imp?.state,
        vmId: imp?.vmID,
        wakes: imp?.wakes,
        sleptAtMs: imp?.sleptAtMs,
        ports: imp?.servicePorts ?? {},
        rows: rows.toSorted((left, right) => left.service.localeCompare(right.service)),
      };
    });

    return requireResult(snapshot);
  };

  const addresses: ServiceAddresses = {
    runAdd: (ask, service, port, work) => withAddress(ask, { service, port, kind: 'add' }, work),
    runRemove: (ask, service, work) =>
      withAddress(ask, { service, port: undefined, kind: 'remove' }, work),
    settleReservations,
    settleObserved: async (open, readService, vmId) => {
      for (const row of open) {
        if (!active.has(buildKey(row.impID, row.service))) {
          const observed = await toSettledResult(readService(row));

          if (observed.status === 'rejected') {
            deps.reportReconcileFailure(row, observed.reason);
            continue;
          }

          await settle(row, pickServiceAddressSettlement(row, observed.value), {
            vmId,
            skipActive: true,
          });
        }
      }
    },
    readListing: async (id, readList, signal) => {
      const deadline = deps.now() + SERVICE_LIST_WAIT_MS;
      const readers = listingReaders.get(id) ?? { count: 0, revision: 0 };

      listingReaders.set(id, readers);

      readers.count += 1;

      try {
        for (;;) {
          signal.throwIfAborted();

          const revision = readers.revision;

          const before = await readAddressState(id);
          const list = await readList();
          const after = await readAddressState(id);

          if (readers.revision === revision && isDeepStrictEqual(before, after)) {
            const pending = new Set(after.rows.map((row) => row.service));
            const names = new Set(list.services.map((entry) => entry.name));

            const ports = list.recorded ? after.ports : {};

            const addressesWithoutService = Object.entries(ports)
              .filter(([name]) => !names.has(name))
              .map(([name, port]) =>
                pending.has(name) ? { name, port, isUnsettled: true as const } : { name, port },
              );

            const services: Service[] = [];

            for (const entry of list.services) {
              const service = pending.has(entry.name)
                ? { ...entry, isUnsettled: true as const }
                : entry;

              services.push(service);
            }

            return {
              ...list,
              services,
              ...(addressesWithoutService.length > 0 && { addressesWithoutService }),
            };
          }

          if (deps.now() >= deadline && after.state !== undefined) {
            throw deps.guest.buildFailure(
              'INVALID_STATE',
              'The imp’s service addresses kept changing while it was being listed. List its services again.',
              { state: after.state, allowed: ['running', 'sleeping'] },
            );
          }
        }
      } finally {
        readers.count -= 1;

        if (readers.count === 0) {
          listingReaders.delete(id);
        }
      }
    },
  };

  const holdServicePorts = async (id: ImpID, hold: DisposableStack) => {
    const result = await deps.transact(async (trx) => {
      const [open] = await tables
        .select(trx)
        .from('unsettled_addresses')
        .where('impID', '=', id)
        .list();

      if (open !== undefined) {
        return buildRefused(
          'BUSY',
          'A service address is unsettled. Use impz start for a stopped source or impz wake for a sleeping source. Once the source is running, list its services and retry after settlement.',
        );
      }

      const imp = await deps.readImp(id, trx);

      if (imp === null) {
        return buildRefused('NOT_FOUND', 'The source imp no longer exists.');
      }

      forkHolds.set(id, (forkHolds.get(id) ?? 0) + 1);

      hold.defer(() => {
        const remaining = (forkHolds.get(id) ?? 1) - 1;

        if (remaining === 0) {
          forkHolds.delete(id);
        } else {
          forkHolds.set(id, remaining);
        }
      });

      return imp.servicePorts;
    });

    return requireResult(result);
  };

  return { addresses, tables, holdServicePorts };
}

function buildKey(id: ImpID, service: string): string {
  return JSON.stringify([id, service]);
}

function findPort(ports: Imp['servicePorts'], service: string): number | null {
  return Object.hasOwn(ports, service) ? (ports[service] ?? null) : null;
}

function buildPorts(ports: Imp['servicePorts'], service: string, port: number | null) {
  const next = new Map(Object.entries(ports));

  if (port === null) {
    next.delete(service);
  } else {
    next.set(service, port);
  }

  return Object.fromEntries(next);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error['code'] === code;
}

function isDefinitiveRefusal(guest: AddressDeps['guest'], error: unknown): boolean {
  return (
    hasErrorCode(error, 'CONFLICT') ||
    hasErrorCode(error, 'BAD_REQUEST') ||
    hasErrorCode(error, 'FORBIDDEN') ||
    guest.findFailure(error)?.code === 'POWERING_OFF'
  );
}
