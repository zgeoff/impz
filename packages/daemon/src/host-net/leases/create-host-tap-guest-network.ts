import { connect } from 'node:net';
import { getErrorMessage } from '@impz/shared';
import { P, match } from 'ts-pattern';
import { readImpById } from '../../platform/db/list-imps';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readSlotLease } from '../../platform/db/read-slot-lease';
import { removeSlotLease } from '../../platform/db/remove-slot-lease';
import type { SlotLease } from '../../platform/db/slot-lease';
import { writeLeaseState } from '../../platform/db/write-lease-state';
import { writeSlotLease } from '../../platform/db/write-slot-lease';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import type { StartTimer } from '../../platform/process/start-timer';
import type { SlotAddress } from '../net/derive-slot-address';
import type { TapDevices } from '../net/tap-devices';
import type { AttachmentDriver } from './attachment-driver';
import { canDeleteLease } from './can-delete-lease';
import type { DrainOutcome } from './can-delete-lease';
import { createHostTapDriver } from './create-host-tap-driver';
import { pickSetupAction } from './pick-setup-action';
import type { GuestNetwork, LeaseDrain } from './types';
import { writeMissingLeases } from './write-missing-leases';

const DRAIN_TIMEOUT_MS = 10_000;

type ImpOwnerReader = (
  impId: string,
) => Promise<{ readonly uid: number; readonly gid: number } | null>;

export interface HostTapGuestNetworkDeps {
  readonly db: ImpDatabase;
  readonly taps: TapDevices;
  readonly findAddress: (slot: number) => SlotAddress;
  readonly isJailed: boolean;
  readonly startTimer: StartTimer;
  readonly mintLeaseId: () => string;
  readonly drainTimeoutMs?: number;

  // what a lease's devices are; host taps when left out
  readonly makeDriver?: (readOwner: ImpOwnerReader) => AttachmentDriver;
}

export interface HostTapGuestNetwork extends GuestNetwork {
  // Network services register at composition; a drain registered later runs on later releases.
  readonly registerDrain: (drain: LeaseDrain) => void;

  // Removes a tap that a failed removal left in a slot no lease holds, so a guest that lands there
  // knows its gateway by the slot's MAC.
  readonly removeStrayTap: (slot: number) => Promise<void>;

  // The imp's lease in any state, so a destroy releases a lease that a failed release left
  // retiring.
  readonly readImpLease: (impId: string) => Promise<SlotLease | null>;

  // Gives each imp from before slot leases a lease on its tap, and returns how many it wrote.
  readonly writeMissingLeases: () => Promise<number>;

  // The leases whose release is not finished, for impd's start and its reconciler.
  readonly listRetiringLeases: () => Promise<SlotLease[]>;
}

// The Linux adapter while namespaces are off: a lease's guest NIC is a host tap.
export function createHostTapGuestNetwork(
  deps: Readonly<HostTapGuestNetworkDeps>,
): HostTapGuestNetwork {
  const drains: LeaseDrain[] = [];

  // One attempt at a time runs a lease's release, and one run of a drain at a time, so a retry
  // never frees a slot while an earlier attempt still works on it.
  const releases = new Map<string, Promise<void>>();
  const runningDrains = new Map<string, Promise<DrainOutcome>>();

  // One setup or release of a slot at a time: two setups of one imp would each remove the other's
  // devices before building, and a release that came during a setup would find its lease cached
  // as open again.
  const slotLocks = buildKeyedMutex();

  // the open leases, loaded at impd's start and kept by each call that changes one
  const openLeases = new Map<string, SlotLease>();

  const drainTimeoutMs = deps.drainTimeoutMs ?? DRAIN_TIMEOUT_MS;

  const readOwner = async (impId: string) => {
    const imp = await readImpById(deps.db, impId);

    if (!deps.isJailed || imp?.jailUid === null || imp === undefined) {
      return null;
    }

    return { uid: imp.jailUid, gid: imp.jailUid };
  };

  const driver = (
    deps.makeDriver ?? ((owner) => createHostTapDriver({ ...deps, readOwner: owner }))
  )(readOwner);

  const runDrain = async (drain: LeaseDrain, lease: SlotLease): Promise<DrainOutcome> => {
    const timedOut = Promise.withResolvers<DrainOutcome>();

    const stopTimer = deps.startTimer(() => {
      timedOut.resolve({ name: drain.name, status: 'timed-out' });
    }, drainTimeoutMs);

    const outcome = await Promise.race([startDrain(drain, lease), timedOut.promise]);

    stopTimer();

    return outcome;
  };

  const startDrain = (drain: LeaseDrain, lease: SlotLease): Promise<DrainOutcome> =>
    runOnce(runningDrains, `${lease.leaseId}/${drain.name}`, () => finishDrain(drain, lease));

  const runRelease = async (lease: SlotLease): Promise<void> => {
    const isHeld = await writeLeaseState(deps.db, lease.leaseId, 'retiring');

    if (!isHeld) {
      return;
    }

    await driver.remove(lease);

    const outcomes = await Promise.all(drains.map((drain) => runDrain(drain, lease)));

    if (!canDeleteLease(outcomes)) {
      const failed = outcomes
        .filter((outcome) => outcome.status !== 'done')
        .map((outcome) => `${outcome.name} ${outcome.status}`);

      throw new Error(`slot ${String(lease.slot)} stays retiring: drain ${failed.join(', ')}`);
    }

    await removeSlotLease(deps.db, lease.leaseId);
  };

  // A lease that this call wrote has no devices yet, so when its setup fails the lease goes: a
  // retry must not find it open and skip the setup.
  const runSetup = async (lease: SlotLease, isNew: boolean): Promise<SlotLease> => {
    try {
      return await driver.setup(lease);
    } catch (error) {
      if (isNew) {
        openLeases.delete(lease.leaseId);

        try {
          await runRelease(lease);
        } catch (releaseError) {
          getImpdLogger('imps').warning(
            'slot {slot} kept its lease after a failed setup: {error}',
            {
              slot: String(lease.slot),
              error: getErrorMessage(releaseError),
            },
          );
        }
      }

      throw error;
    }
  };

  return {
    registerDrain: (drain) => {
      drains.push(drain);
    },

    writeMissingLeases: () =>
      writeMissingLeases({
        db: deps.db,
        findAddress: deps.findAddress,
        mintLeaseId: deps.mintLeaseId,
        readTapMac: deps.taps.readMac,
      }),

    removeStrayTap: (slot) => deps.taps.removeTap(deps.findAddress(slot).tap),

    readImpLease: (impId) => readSlotLease(deps.db, { impId }),

    listRetiringLeases: async () => {
      const leases = await listSlotLeases(deps.db);

      return leases.filter((lease) => lease.state === 'retiring');
    },

    setupSlot: (claim) => {
      if (claim.state === 'claiming' && !driver.canClose) {
        return Promise.reject(
          new Error(
            `slot ${String(claim.slot)} cannot be claimed: a host tap cannot close the guest's network`,
          ),
        );
      }

      return slotLocks.runExclusive(String(claim.slot), async () => {
        const address = deps.findAddress(claim.slot);

        const written = await deps.db.transaction().execute(async (trx) => {
          const bySlot = await readSlotLease(trx, { slot: claim.slot });
          const byImp = await readSlotLease(trx, { impId: claim.impId });

          const action = pickSetupAction({ claim, bySlot, byImp });

          if (action.kind === 'refuse') {
            throw new Error(action.reason);
          }

          if (action.kind === 'reuse') {
            return { lease: action.lease, isNew: false };
          }

          const lease: SlotLease = {
            slot: claim.slot,
            impId: claim.impId,
            leaseId: deps.mintLeaseId(),
            state: claim.state,
            outsideIp: address.guestIp,
            outsideIp6: address.guestIp6,
            link: claim.link,
            attachment: driver.buildAttachment(claim.slot),
          };

          await writeSlotLease(trx, lease);

          return { lease, isNew: true };
        });

        if (written.lease.state === 'open') {
          openLeases.set(written.lease.leaseId, written.lease);
        }

        const ready = await runSetup(written.lease, written.isNew);

        if (ready.state === 'open') {
          openLeases.set(ready.leaseId, ready);
        }

        return ready;
      });
    },

    ensureSlots: async () => {
      const leases = await listSlotLeases(deps.db);

      openLeases.clear();

      for (const lease of leases) {
        if (lease.state === 'open') {
          openLeases.set(lease.leaseId, lease);
        }
      }

      for (const lease of leases) {
        const imp = await readImpById(deps.db, lease.impId);

        await driver.restore(lease, imp?.state === 'running');
      }
    },

    releaseSlot: (lease) => {
      // from here on, findLease does not return it
      openLeases.delete(lease.leaseId);

      return runOnce(releases, lease.leaseId, () =>
        slotLocks.runExclusive(String(lease.slot), () => {
          // a setup that ran first has cached it again
          openLeases.delete(lease.leaseId);

          return runRelease(lease);
        }),
      );
    },

    // Loads the open table first and writes the row second: a stop between the two leaves a
    // claiming row, and the call again opens it. A row write that fails loads the closed table
    // again; if that fails too, the error carries both, and closeLease can load it once more.
    openLease: (lease) =>
      slotLocks.runExclusive(String(lease.slot), async () => {
        const current = await readSlotLease(deps.db, { leaseId: lease.leaseId });

        if (current === null) {
          throw new Error(`the lease of slot ${String(lease.slot)} is gone`);
        }

        if (current.state === 'retiring') {
          throw new Error(`the lease of slot ${String(lease.slot)} is retiring`);
        }

        const opened: SlotLease = { ...current, state: 'open' };

        if (current.state === 'claiming') {
          await driver.open(opened);

          const isHeld = await deps.db
            .transaction()
            .execute((trx) => writeLeaseState(trx, lease.leaseId, 'open'))
            .catch(async (error: unknown) => {
              await driver.open(current).catch((rollbackError: unknown) => {
                throw new AggregateError(
                  [error, rollbackError],
                  `the lease of slot ${String(lease.slot)} stays open: its row write failed, and so did loading the closed table`,
                );
              });

              throw error;
            });

          if (!isHeld) {
            throw new Error(`the lease of slot ${String(lease.slot)} is gone`);
          }
        }

        openLeases.set(opened.leaseId, opened);
      }),

    // Writes the row first and loads the closed table second: a stop between the two leaves a
    // claiming row behind an open table, which the start loads the closed table for.
    closeLease: (lease) =>
      slotLocks.runExclusive(String(lease.slot), async () => {
        const current = await readSlotLease(deps.db, {
          leaseId: lease.leaseId,
        });

        if (current === null || current.state === 'retiring') {
          return;
        }

        openLeases.delete(current.leaseId);

        if (current.state === 'open') {
          await deps.db
            .transaction()
            .execute((trx) => writeLeaseState(trx, lease.leaseId, 'claiming'));
        }

        await driver.open({ ...current, state: 'claiming' });
      }),

    findLease: (by) => {
      const isHeldBy = (lease: SlotLease): boolean =>
        match(by)
          .with({ slot: P.number }, (found) => lease.slot === found.slot)
          .with(
            { outsideIp: P.string },
            (found) => lease.outsideIp === found.outsideIp || lease.outsideIp6 === found.outsideIp,
          )
          .with({ leaseId: P.string }, (found) => lease.leaseId === found.leaseId)
          .exhaustive();

      for (const lease of openLeases.values()) {
        if (isHeldBy(lease)) {
          return lease;
        }
      }

      return null;
    },

    dialGuest: (lease, port) =>
      new Promise((resolve, reject) => {
        const socket = connect({ host: lease.outsideIp, port });

        socket.once('connect', () => {
          socket.off('error', reject);

          resolve(socket);
        });

        socket.once('error', reject);
      }),
  };
}

// A caller that comes while a run of the key is in flight gets that run, and a later caller starts
// a new one.
function runOnce<T>(
  running: Map<string, Promise<T>>,
  key: string,
  start: () => Promise<T>,
): Promise<T> {
  const current = running.get(key);

  if (current !== undefined) {
    return current;
  }

  const started = (async () => {
    try {
      return await start();
    } finally {
      running.delete(key);
    }
  })();

  running.set(key, started);

  return started;
}

async function finishDrain(drain: LeaseDrain, lease: SlotLease): Promise<DrainOutcome> {
  try {
    await drain.drain(lease);

    return { name: drain.name, status: 'done' };
  } catch (error) {
    getImpdLogger('imps').warning('drain {drain} of slot {slot} failed: {error}', {
      drain: drain.name,
      slot: String(lease.slot),
      error: getErrorMessage(error),
    });

    return { name: drain.name, status: 'failed' };
  }
}
