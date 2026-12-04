import { pickWakeLink } from '../../host-net/leases/pick-wake-link';
import { shouldReplaceWakeLease } from '../../host-net/leases/should-replace-wake-lease';
import { shouldSetUpSlot } from '../../host-net/leases/should-set-up-slot';
import { readImpById, updateImpAddress } from '../../platform/db/list-imps';
import { readGuestLink } from '../../platform/db/read-guest-link';
import { readSpentMemoryAt } from '../../platform/db/read-spent-memory-at';
import { updateImpState } from '../../platform/db/update-imp-state';
import type { WakeDependencies } from '../../vm/runtime/types';
import { readSnapshotMeta, removeSnapshot } from '../../vm/sleep/snapshot-meta';
import type { ImpContext } from './imp-context';
import { OOM_KILL_TRIGGER } from './oom-kill-trigger';

// What a wake's steps ask of impd, by imp ID: the durable wake runs them for a wake that this
// process queued and for one that a restart cut.
export function createWakeDependencies(context: ImpContext): WakeDependencies {
  const requireImp = async (impId: string) => {
    const imp = await readImpById(context.db, impId);

    if (imp === undefined) {
      throw new Error(`imp ${impId} is gone`);
    }

    return imp;
  };

  return {
    prepareNetwork: async (impId, slot) => {
      // A container restart takes the taps with it.
      await context.egress.requireImp(impId);

      const isNetnsOn = context.config.guestNetns !== null;
      const address = context.findAddress(slot);

      const lease = await context.guestNetwork.readImpLease(impId);
      const imp = await requireImp(impId);

      const isReplaced = shouldReplaceWakeLease(isNetnsOn, lease, address);

      if (isReplaced && lease !== null) {
        await context.guestNetwork.releaseSlot(lease);
      }

      // The host's egress rules read the row's address, which a changed IMP_SUBNET left behind.
      const hasOldAddress = imp.ip !== address.guestIp;

      if (hasOldAddress) {
        await updateImpAddress(context.db, impId, address.guestIp);
      }

      const keptLease = isReplaced ? null : lease;

      // The drains clear the slot's egress rules, so the slot's firewall goes up again. A slot with
      // no lease may be one whose earlier wake released it and failed before this write.
      if (keptLease === null || hasOldAddress) {
        await context.egress.addSlot(slot);
      }

      if (!shouldSetUpSlot(isNetnsOn, keptLease)) {
        return;
      }

      // The released lease's link is the one the guest's memory holds, and the row keeps it.
      const storedLink = await readGuestLink(context.db, impId);

      await context.guestNetwork.setupSlot({
        slot,
        impId,
        link: pickWakeLink(keptLease, storedLink, address),
        state: 'open',
      });
    },
    admitImp: async (impId, options) => {
      const imp = await requireImp(impId);

      const meta = readSnapshotMeta(context.findPaths(impId));

      await context.admission.admit({
        id: imp.id,
        name: imp.name,
        reserveMib: Math.max(meta?.ramMib ?? 0, context.config.wakeReserveMib),
        memoryMib: imp.maxMemoryMib,
        hugePagesMib: options.hugePages === '2M' ? imp.memoryMib : 0,
        maySleepImps: options.maySleepImps,
      });
    },
    limitGuestMemory: async (impId, pluggedMib) => {
      const imp = await requireImp(impId);

      const meta = readSnapshotMeta(context.findPaths(impId));

      // The load restores what the guest held plugged, so the host limit allows it first.
      const plugged = pluggedMib ?? meta?.pluggedMib;

      context.host.memoryLimit?.setGuestMib(impId, imp.memoryMib + (plugged ?? 0));

      if (plugged !== undefined) {
        context.pluggedSizes.write(impId, plugged);
      }
    },
    probeRunningVm: async (impId, vmId) => {
      const imp = await readImpById(context.db, impId);

      return imp?.state === 'running' && imp.vmId === vmId;
    },
    stopOomKilledImp: async (impId, vmId) => {
      removeSnapshot(context.findPaths(impId));

      context.admission.release(impId);

      await updateImpState(
        context.db,
        impId,
        {
          reason: 'stopped',
          detail: { trigger: OOM_KILL_TRIGGER },
          state: 'stopped',
          vmId: null,
          error: OOM_KILL_TRIGGER,
        },
        { state: 'running', vmId },
      );
    },
    readOomKills: (impId) => context.host.cgroups?.readOomKills(impId) ?? null,
    readSpentMemoryAt: (impId) => readSpentMemoryAt(context.db, impId),
  };
}
