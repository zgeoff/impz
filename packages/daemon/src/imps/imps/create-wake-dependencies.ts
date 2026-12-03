import { pickWakeLink } from '../../host-net/leases/pick-wake-link';
import { shouldSetUpSlot } from '../../host-net/leases/should-set-up-slot';
import { readImpById } from '../../platform/db/list-imps';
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

      const lease = await context.guestNetwork.readImpLease(impId);

      if (!shouldSetUpSlot(context.config.guestNetns !== null, lease)) {
        return;
      }

      const storedLink = await readGuestLink(context.db, impId);

      await context.guestNetwork.setupSlot({
        slot,
        impId,
        link: pickWakeLink(lease, storedLink, context.findAddress(slot)),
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
