import { OOM_KILL_TRIGGER } from '../../core/state/constants';
import { commitImpFact } from '../../core/state/write-imp-fact';
import { readImpById } from '../../platform/db/list-imps';
import type { WakeDependencies } from '../../vm/runtime/types';
import { usedMemoryFile } from '../../vm/sleep/used-memory-file';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { findImpHandle } from './find-imp-handle';
import { findElasticPoolMib, getPoolChargeMib } from './get-pool-charge-mib';
import type { ImpContext } from './imp-context';
import { pickSnapshotPoolMib } from './pick-snapshot-pool-mib';
import { readElasticPoolMib } from './read-elastic-pool-mib';
import { readKernelFault } from './read-kernel-fault';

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

      // the VM of a resume is what it reports, where the memory it woke from may be long stale
      const handle = options.handle ?? findImpHandle(imp);

      const elasticPoolMib =
        handle === null
          ? findElasticPoolMib(imp, options.hugePages, meta?.pluggedMib)
          : await readElasticPoolMib(context, imp, options.hugePages, handle);

      await context.admission.admit({
        id: imp.id,
        name: imp.name,
        reserveMib: Math.max(meta?.ramMib ?? 0, context.config.wakeReserveMib),
        memoryMib: imp.maxMemoryMib,
        hugePagesMib: getPoolChargeMib(imp, options.hugePages),
        ...(elasticPoolMib !== undefined && { elasticPoolMib }),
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
    commitSnapshotPool: async (impId) => {
      const imp = await requireImp(impId);

      const hugePages = readVmIdentity(context.findPaths(impId))?.hugePages;
      const wholeMib = findElasticPoolMib(imp, hugePages, undefined);
      const handle = findImpHandle(imp);

      if (wholeMib === undefined || handle === null) {
        return;
      }

      const memory = await context.vms.hotplug?.readGuestMemory(handle).catch(() => null);

      // a guest with nothing plugged has no plugged slot to read
      if (memory?.pluggedMib === 0 && memory.requestedMib === 0) {
        return;
      }

      const mappedMib = await context.host.hugePages?.readMappedMib(handle);

      await context.admission.commitPool({
        id: imp.id,
        name: imp.name,
        mib: pickSnapshotPoolMib({
          wholeMib,
          baseMib: imp.memoryMib,
          memory: memory ?? null,
          mappedMib: mappedMib ?? null,
        }),
      });
    },
    probeRunningVm: async (impId, vmId) => {
      const imp = await readImpById(context.db, impId);

      return imp?.state === 'running' && imp.vmId === vmId;
    },
    stopOomKilledImp: async (impId, vmId) => {
      const stopped = await commitImpFact(
        context.db,
        { id: impId, state: 'running', vmId },
        { kind: 'stopped', oom: true, trigger: OOM_KILL_TRIGGER, fault: readKernelFault(context) },
      );

      if (stopped === null) {
        return;
      }

      await context.sleepMemory.drop(impId);

      context.admission.release(impId);
    },
    readKernelFault: () => readKernelFault(context),
    readOomKills: (impId) => context.host.cgroups?.readOomKills(impId) ?? null,
    probeMemoryKept: async (impId) => (await context.sleepMemory.read(impId)) !== null,
    releaseMemory: (impId) => context.sleepMemory.release(impId),
    spendMemory: (impId, artifactId) => context.sleepMemory.spend(impId, artifactId),
    writeMemoryUsed: (memFile) => {
      usedMemoryFile.write(memFile);

      return Promise.resolve();
    },
    restoreMemory: (impId, artifactId) => context.sleepMemory.restore(impId, artifactId),
  };
}
