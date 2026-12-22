import { readImpById } from '../../platform/db/list-imps';
import { updateImpState } from '../../platform/db/update-imp-state';
import type { WakeDependencies } from '../../vm/runtime/types';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { getPoolChargeMib } from './get-pool-charge-mib';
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
    admitImp: async (impId, options) => {
      const imp = await requireImp(impId);
      const memory = await context.sleepMemory.readLoaded(impId);

      const meta = memory?.meta;

      await context.admission.admit({
        id: imp.id,
        name: imp.name,
        reserveMib: Math.max(meta?.ramMib ?? 0, context.config.wakeReserveMib),
        memoryMib: imp.maxMemoryMib,
        hugePagesMib: getPoolChargeMib(imp, options.hugePages),
        maySleepImps: options.maySleepImps,
        ...(options.handle !== undefined && { handle: options.handle }),
      });
    },
    readHugePages: (impId) => readVmIdentity(context.findPaths(impId))?.hugePages ?? null,
    limitGuestMemory: async (impId, pluggedMib) => {
      const imp = await requireImp(impId);
      const memory = await context.sleepMemory.readLoaded(impId);

      const meta = memory?.meta;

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
      await context.sleepMemory.drop(impId);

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
    probeMemoryKept: async (impId) => (await context.sleepMemory.read(impId)) !== null,
    releaseMemory: (impId) => context.sleepMemory.release(impId),
    spendMemory: (impId, artifactId) => context.sleepMemory.spend(impId, artifactId),
    restoreMemory: (impId, artifactId) => context.sleepMemory.restore(impId, artifactId),
  };
}
