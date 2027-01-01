import { connect } from 'node:net';
import { getErrorMessage } from '@impz/shared';
import { parseSourceAddress } from '@impz/shared/addresses/parse-source-address';
import { ignoreRejection, toTagged } from '@zgeoff/std';
import type { BackgroundWork } from '@zgeoff/std';
import { P, match } from 'ts-pattern';
import type { AttachmentDriver } from '../../../host-net/leases/attachment-driver';
import { pickNamespaceAction } from '../../../host-net/leases/pick-namespace-action';
import type { GuestNetwork } from '../../../host-net/leases/types';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import type { TapDevices } from '../../../host-net/net/tap-devices';
import { readImpById } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../../platform/process/keyed-mutex';
import type { SlotLease } from '../../drivers/network/slot-lease';
import type { ImpID, SavedLease } from '../../drivers/network/types';
import type { StartHookCalls } from '../hooks/types';
import { listSlotLeases } from './list-slot-leases';
import { pickSetupAction } from './pick-setup-action';
import { readSlotLease } from './read-slot-lease';
import { removeSlotLease } from './remove-slot-lease';
import { writeLeaseAttachment } from './write-lease-attachment';
import { writeLeaseState } from './write-lease-state';
import { writeMissingLeases } from './write-missing-leases';
import { writeSlotLease } from './write-slot-lease';

export interface SlotLeasesDeps extends Pick<StartHookCalls, 'runAfterSlotFreed'> {
  readonly db: ImpDatabase;
  readonly taps: TapDevices;
  readonly findAddress: (slot: number) => SlotAddress;
  readonly isJailed: boolean;
  readonly mintLeaseId: () => string;
  readonly background: Pick<BackgroundWork, 'run'>;

  readonly driver: AttachmentDriver;
}

interface SlotRelease {
  // the lease is leaving, and its device is gone
  readonly left: Promise<void>;

  // the slot is free
  readonly freed: Promise<void>;
}

export interface SlotLeases extends GuestNetwork {
  // Takes the network of a removed imp away, and returns once its device is gone. The parts that
  // keep state for the slot let it go in the background, and the slot stays taken until they have.
  readonly leaveSlot: (impId: string) => Promise<void>;

  // Returns once each release under way has ended, freed or not.
  readonly waitForReleases: () => Promise<void>;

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

export function createSlotLeases(deps: Readonly<SlotLeasesDeps>): SlotLeases {
  // One attempt at a time runs a lease's release, so a retry never frees a slot while an earlier
  // attempt still works on it.
  const releases = new Map<string, SlotRelease>();

  // One setup or release of a slot at a time: two setups of one imp would each remove the other's
  // devices before building, and a release that came during a setup would find its lease cached
  // as open again.
  const slotLocks = buildKeyedMutex();

  // the open leases, loaded at impd's start and kept by each call that changes one
  const openLeases = new Map<string, SlotLease>();

  const driver = deps.driver;

  const readDevice = async (row: SlotLease): Promise<SavedLease> => {
    const imp = await readImpById(deps.db, row.impId);

    const uid = deps.isJailed ? imp?.jailUid : null;

    const lease = {
      slot: row.slot,
      impID: toTagged<ImpID>(row.impId),
      leaseID: row.leaseId,
      address: row.outsideIp,
      address6: row.outsideIp6,
      gateway: row.link.gateway,
      attachment: row.attachment,
      guestLink: { ...row.link },
      owner: uid === null || uid === undefined ? null : { uid, gid: uid },
      isRunning: imp?.state === 'running',
    };

    return {
      lease,
      state: match(row.state)
        .with('open', () => 'open' as const)
        .with('retiring', () => 'leaving' as const)
        .with('claiming', () => 'shut' as const)
        .exhaustive(),
    };
  };

  const readCurrentLease = async (handle: SlotLease) => {
    const row = await readSlotLease(deps.db, { slot: handle.slot });

    return row?.leaseId === handle.leaseId && row.impId === handle.impId ? row : null;
  };

  // Returns the lease that is leaving, or null when it is gone already.
  const runLeave = async (handle: SlotLease): Promise<SlotLease | null> => {
    const lease = await readCurrentLease(handle);

    if (lease === null) {
      return null;
    }

    openLeases.delete(lease.leaseId);

    const isHeld = await writeLeaseState(deps.db, lease.leaseId, 'retiring');

    if (!isHeld) {
      return null;
    }

    const current = await readDevice({ ...lease, state: 'retiring' });

    const target = {
      leaseID: handle.leaseId,
      impID: toTagged<ImpID>(handle.impId),
      slot: handle.slot,
    };

    await driver.removeDevice(target, current);

    return lease;
  };

  const runFree = async (lease: SlotLease | null): Promise<void> => {
    if (lease === null) {
      return;
    }

    const silent = await deps.runAfterSlotFreed(lease);

    if (silent.length > 0) {
      throw new Error(
        `slot ${String(lease.slot)} stays taken: no answer from ${silent.join(', ')}`,
      );
    }

    await removeSlotLease(deps.db, lease.leaseId);
  };

  const runRelease = async (handle: SlotLease): Promise<void> => {
    const lease = await runLeave(handle);

    await runFree(lease);
  };

  // A caller that comes while a release of the lease runs gets that one.
  const startRelease = (handle: SlotLease): SlotRelease => {
    const key = JSON.stringify([handle.leaseId, handle.impId, handle.slot]);
    const current = releases.get(key);

    if (current !== undefined) {
      return current;
    }

    const left = Promise.withResolvers<void>();

    const free = async () => {
      try {
        await slotLocks.runExclusive(String(handle.slot), async () => {
          const lease = await runLeave(handle);

          left.resolve();

          await runFree(lease);
        });
      } catch (error) {
        left.reject(error);
        throw error;
      } finally {
        releases.delete(key);
      }
    };

    ignoreRejection(left.promise, 'whoever waits for the slot gets the same error');

    const started = { left: left.promise, freed: free() };

    releases.set(key, started);

    return started;
  };

  // A lease that this call wrote has no devices yet, so when its setup fails the lease goes: a
  // retry must not find it open and skip the setup.
  const runSetup = async (lease: SlotLease, isNew: boolean): Promise<SlotLease> => {
    try {
      const saved = await readDevice(lease);

      const state = lease.state === 'open' ? 'open' : 'shut';

      await driver.setUp(saved.lease, state);

      return lease;
    } catch (error) {
      openLeases.delete(lease.leaseId);

      if (isNew) {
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
    writeMissingLeases: () =>
      writeMissingLeases({
        db: deps.db,
        findAddress: deps.findAddress,
        mintLeaseId: deps.mintLeaseId,
        readTapMac: deps.taps.readMac,
      }),

    removeStrayTap: (slot) =>
      slotLocks.runExclusive(String(slot), async () => {
        const held = await readSlotLease(deps.db, { slot });

        if (held === null) {
          await deps.taps.removeTap(deps.findAddress(slot).tap);
        }
      }),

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
        const written = await deps.db.transaction().execute(async (trx) => {
          const bySlot = await readSlotLease(trx, { slot: claim.slot });
          const byImp = await readSlotLease(trx, { impId: claim.impId });

          const action = pickSetupAction({ claim, bySlot, byImp });

          if (action.kind === 'refuse') {
            throw new Error(action.reason);
          }

          if (action.kind === 'reuse') {
            if (driver.canClose && pickNamespaceAction(action.lease.attachment, false) === 'move') {
              const attachment = driver.buildAttachment(claim.slot);

              const held = await writeLeaseAttachment(trx, action.lease.leaseId, attachment);

              if (!held) {
                throw new Error(`the lease of slot ${String(claim.slot)} is gone`);
              }

              return { lease: { ...action.lease, attachment }, isNew: false };
            }

            return { lease: action.lease, isNew: false };
          }

          const address = driver.buildLease(
            deps.mintLeaseId(),
            toTagged<ImpID>(claim.impId),
            claim.slot,
          );

          const lease: SlotLease = {
            slot: claim.slot,
            impId: claim.impId,
            leaseId: address.leaseID,
            state: claim.state,
            outsideIp: address.address,
            outsideIp6: address.address6,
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

      const saved: SavedLease[] = [];

      for (const lease of leases) {
        const entry = await readDevice(lease);

        saved.push(entry);
      }

      await driver.restoreAll(saved);
    },

    releaseSlot: (lease) => {
      const cached = openLeases.get(lease.leaseId);

      if (cached?.impId === lease.impId && cached.slot === lease.slot) {
        openLeases.delete(lease.leaseId);
      }

      return startRelease(lease).freed;
    },

    leaveSlot: async (impId) => {
      const lease = await readSlotLease(deps.db, { impId });

      if (lease === null) {
        return;
      }

      const release = startRelease(lease);

      deps.background.run(`free slot ${String(lease.slot)}`, () => release.freed);

      await release.left;
    },

    waitForReleases: async () => {
      await Promise.allSettled([...releases.values()].map((release) => release.freed));
    },

    // Loads the open table first and writes the row second. A failed row write throws, and like a
    // stop between the two leaves a claiming row behind the open table: the caller stops the guest,
    // and a second call or any setup or restore of the lease loads the table its row asks for.
    openLease: (lease) =>
      slotLocks.runExclusive(String(lease.slot), async () => {
        const current = await readCurrentLease(lease);

        if (current === null) {
          throw new Error(`the lease of slot ${String(lease.slot)} is gone`);
        }

        if (current.state === 'retiring') {
          throw new Error(`the lease of slot ${String(lease.slot)} is retiring`);
        }

        const opened: SlotLease = { ...current, state: 'open' };

        if (current.state === 'claiming') {
          const saved = await readDevice(current);

          await driver.openLease(saved.lease);

          const isHeld = await writeLeaseState(deps.db, lease.leaseId, 'open');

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
        const current = await readCurrentLease(lease);

        if (current === null || current.state === 'retiring') {
          return;
        }

        if (current.attachment.kind === 'host-tap') {
          throw new Error("a host tap cannot close the guest's network");
        }

        openLeases.delete(current.leaseId);

        if (current.state === 'open') {
          await deps.db
            .transaction()
            .execute((trx) => writeLeaseState(trx, lease.leaseId, 'claiming'));
        }

        const saved = await readDevice(current);

        await driver.shutLease(saved.lease);
      }),

    findLease: (by) => {
      const leases = [...openLeases.values()];

      return (
        match(by)
          .with({ slot: P.number }, (found) => leases.find((lease) => lease.slot === found.slot))
          .with({ leaseId: P.string }, (found) =>
            leases.find((lease) => lease.leaseId === found.leaseId),
          )
          .with({ outsideIp: P.any }, (found) => {
            const source = parseSourceAddress(found.outsideIp ?? '');

            return source === null
              ? null
              : leases.find((lease) => lease.outsideIp === source || lease.outsideIp6 === source);
          })
          .exhaustive() ?? null
      );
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
