import { readImpById } from '../../platform/db/list-imps';
import { readSpentMemoryAt } from '../../platform/db/read-spent-memory-at';
import type { WakeDependencies } from '../../vm/runtime/types';
import { readSnapshotMeta } from '../../vm/sleep/snapshot-meta';
import type { ImpContext } from './imp-context';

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
    prepareNetwork: async (impId, slot, jailUid) => {
      // A container restart takes the taps with it.
      await context.egress.requireImp(impId);

      const owner =
        context.config.jailerBin === null || jailUid === null
          ? null
          : { uid: jailUid, gid: jailUid };

      await context.taps.setupTap(context.findAddress(slot), owner);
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
    readOomKills: (impId) => context.host.cgroups?.readOomKills(impId) ?? null,
    readSpentMemoryAt: (impId) => readSpentMemoryAt(context.db, impId),
  };
}
