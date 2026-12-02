import { connect } from 'node:net';
import { getErrorMessage } from '@impz/shared';
import { readImpById } from '../../platform/db/list-imps';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readSlotLease } from '../../platform/db/read-slot-lease';
import { removeSlotLease } from '../../platform/db/remove-slot-lease';
import type { SlotLease } from '../../platform/db/slot-lease';
import { writeLeaseState } from '../../platform/db/write-lease-state';
import { writeSlotLease } from '../../platform/db/write-slot-lease';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { StartTimer } from '../../platform/process/start-timer';
import type { SlotAddress } from '../net/derive-slot-address';
import type { TapDevices } from '../net/tap-devices';
import { canDeleteLease } from './can-delete-lease';
import type { DrainOutcome } from './can-delete-lease';
import { pickSetupAction } from './pick-setup-action';
import type { GuestNetwork, LeaseDrain } from './types';

const DRAIN_TIMEOUT_MS = 10_000;

export interface HostTapGuestNetworkDeps {
  readonly db: ImpDatabase;
  readonly taps: TapDevices;
  readonly findAddress: (slot: number) => SlotAddress;
  readonly isJailed: boolean;
  readonly startTimer: StartTimer;
  readonly mintLeaseId: () => string;
  readonly drainTimeoutMs?: number;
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

  // The leases whose release is not finished, for impd's start and its reconciler.
  readonly listRetiringLeases: () => Promise<SlotLease[]>;
}

// The Linux adapter while namespaces are off: a lease's guest NIC is a host tap.
export function createHostTapGuestNetwork(
  deps: Readonly<HostTapGuestNetworkDeps>,
): HostTapGuestNetwork {
  const drains: LeaseDrain[] = [];
  const drainTimeoutMs = deps.drainTimeoutMs ?? DRAIN_TIMEOUT_MS;

  const readOwner = async (impId: string) => {
    const imp = await readImpById(deps.db, impId);

    if (!deps.isJailed || imp?.jailUid === null || imp === undefined) {
      return null;
    }

    return { uid: imp.jailUid, gid: imp.jailUid };
  };

  const setupTap = async (lease: SlotLease): Promise<void> => {
    const owner = await readOwner(lease.impId);

    await deps.taps.setupTap(deps.findAddress(lease.slot), owner);
  };

  const runDrain = async (drain: LeaseDrain, lease: SlotLease): Promise<DrainOutcome> => {
    const timedOut = Promise.withResolvers<DrainOutcome>();

    const stopTimer = deps.startTimer(() => {
      timedOut.resolve({ name: drain.name, status: 'timed-out' });
    }, drainTimeoutMs);

    const outcome = await Promise.race([finishDrain(drain, lease), timedOut.promise]);

    stopTimer();

    return outcome;
  };

  return {
    registerDrain: (drain) => {
      drains.push(drain);
    },

    removeStrayTap: (slot) => deps.taps.removeTap(deps.findAddress(slot).tap),

    readImpLease: (impId) => readSlotLease(deps.db, { impId }),

    listRetiringLeases: async () => {
      const leases = await listSlotLeases(deps.db);

      return leases.filter((lease) => lease.state === 'retiring');
    },

    setupSlot: async (claim) => {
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
          attachment: { kind: 'host-tap', tap: address.tap },
        };

        await writeSlotLease(trx, lease);

        return { lease, isNew: true };
      });

      await setupTap(written.lease);

      return written.lease;
    },

    ensureSlots: async () => {
      for (const lease of await listSlotLeases(deps.db)) {
        const imp = await readImpById(deps.db, lease.impId);

        if (lease.state === 'open' && imp?.state === 'running') {
          await setupTap(lease);
        }
      }
    },

    releaseSlot: async (lease) => {
      const isHeld = await writeLeaseState(deps.db, lease.leaseId, 'retiring');

      if (!isHeld) {
        return;
      }

      if (lease.attachment.kind !== 'host-tap') {
        throw new Error(`the host-tap network cannot release a ${lease.attachment.kind} lease`);
      }

      await deps.taps.removeTap(lease.attachment.tap);

      const outcomes = await Promise.all(drains.map((drain) => runDrain(drain, lease)));

      if (!canDeleteLease(outcomes)) {
        const failed = outcomes
          .filter((outcome) => outcome.status !== 'done')
          .map((outcome) => `${outcome.name} ${outcome.status}`);

        throw new Error(`slot ${String(lease.slot)} stays retiring: drain ${failed.join(', ')}`);
      }

      await removeSlotLease(deps.db, lease.leaseId);
    },

    openLease: async (lease) => {
      await deps.db
        .updateTable('slot_leases')
        .set({ state: 'open' })
        .where('lease_id', '=', lease.leaseId)
        .where('state', '=', 'claiming')
        .execute();
    },

    findLease: async (by) => {
      const lease = await readSlotLease(deps.db, by);

      return lease?.state === 'open' ? lease : null;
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
