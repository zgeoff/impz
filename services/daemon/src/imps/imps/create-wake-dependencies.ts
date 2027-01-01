import { readOpenOperations } from '@impz/durable';
import { toTagged } from '@zgeoff/std';
import { findImpHandle } from '../../core/drivers/vm/find-imp-handle';
import { readArtifact } from '../../core/files/artifacts/read-artifact';
import type { LoadCalls } from '../../core/life/load/types';
import { TEMPLATE_RESTORE_KIND } from '../../core/life/load/wake-params';
import { writeMemorySpent } from '../../core/life/load/write-memory-spent';
import { RESTART_KIND } from '../../core/life/restart/create-restart-operation';
import { findElasticPoolMib, getPoolChargeMib } from '../../core/life/start/get-pool-charge-mib';
import { readElasticPoolMib } from '../../core/life/start/read-elastic-pool-mib';
import type { WakeDependencies } from '../../core/life/vms/types';
import { KERNEL_OOPS_TRIGGER, OOM_KILL_TRIGGER } from '../../core/state/constants';
import { hasKernelFault } from '../../core/state/decide-imp-change';
import type { FoundImpFact } from '../../core/state/types';
import { commitImpFact } from '../../core/state/write-imp-fact';
import type { FilesID } from '../../core/tables/types';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import type { ImpContext } from './imp-context';
import { pickSnapshotPoolMib } from './pick-snapshot-pool-mib';

// What the steps of a start, a sleep and a capture ask of impd, by imp ID: durable work runs them
// for a step that this process queued and for one that a restart cut.
export function createWakeDependencies(context: ImpContext): LoadCalls & WakeDependencies {
  const requireImp = async (impId: string) => {
    const imp = await readImpById(context.db, impId);

    if (imp === undefined) {
      throw new Error(`imp ${impId} is gone`);
    }

    return imp;
  };

  // the row takes over the grant of a VM that it names
  const endStart = (imp: ImpRecord | undefined, vmID: string): void => {
    if (imp?.vmId !== vmID) {
      context.admission.endStart(vmID);
    }
  };

  return {
    hasGrant: (vmID) => context.admission.hasGrant(vmID),
    releaseGrant: async (impID, vmID) => {
      if (context.admission.hasGrant(vmID)) {
        const imp = await readImpById(context.db, impID);

        endStart(imp, vmID);
      }
    },
    admitImp: async (impId, options) => {
      const imp = await requireImp(impId);
      const memory = await context.sleepMemory.readLoaded(impId);

      const meta = memory?.meta;

      // the VM of a resume is what it reports, where the memory it woke from may be long stale
      const handle = options.handle;

      const elasticPoolMib =
        options.isBeforeLaunch === true
          ? findElasticPoolMib(imp, options.hugePages, meta?.pluggedMib)
          : await readElasticPoolMib(context, imp, options.hugePages, handle);

      await context.admission.admit({
        vmId: handle.vmId,
        id: imp.id,
        name: imp.name,
        reserveMib: Math.max(meta?.ramMib ?? 0, context.config.wakeReserveMib),
        memoryMib: imp.maxMemoryMib,
        hugePagesMib: getPoolChargeMib(imp, options.hugePages),
        ...(elasticPoolMib !== undefined && { elasticPoolMib }),
        maySleepImps: false,
        ...(options.isBeforeLaunch !== true && { handle }),
        ...(options.signal !== undefined && { signal: options.signal }),
      });
    },
    requireStart: async (impId, signal) => {
      const imp = await requireImp(impId);

      await context.startHooks.requireStart(imp, signal);
    },
    readHugePages: (impId) => readVmIdentity(context.findPaths(impId))?.hugePages ?? null,
    limitGuestMemory: async (impId, vmID, pluggedMib, isStart) => {
      const imp = await requireImp(impId);
      const memory = await context.sleepMemory.readLoaded(impId);

      const meta = memory?.meta;

      // The load restores what the guest held plugged, so the host limit allows it first.
      const plugged = pluggedMib ?? meta?.pluggedMib;

      context.host.memoryLimit?.setGuestMib(impId, imp.memoryMib + (plugged ?? 0), vmID, isStart);

      if (plugged !== undefined) {
        context.pluggedSizes.write(impId, plugged);
      }
    },
    commitSnapshotPool: async (impId, vmID) => {
      const imp = await requireImp(impId);

      const hugePages = readVmIdentity(context.findPaths(impId))?.hugePages;
      const wholeMib = findElasticPoolMib(imp, hugePages, undefined);
      const handle = findImpHandle(imp);

      if (wholeMib === undefined || handle?.vmId !== vmID) {
        return;
      }

      const memory = await context.vms.hotplug?.readGuestMemory(handle).catch(() => null);

      // a guest with nothing plugged has no plugged slot to read
      if (memory?.pluggedMib === 0 && memory.requestedMib === 0) {
        return;
      }

      const mappedMib = await context.host.hugePages?.readMappedMib(handle);

      await context.admission.commitPool({
        vmId: handle.vmId,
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
    probeBootTemplate: async (impID: string, vmID: string) => {
      const template = await context.db
        .selectFrom('operations')
        .select('id')
        .where('state', '=', 'running')
        .where('target_id', '=', impID)
        .where('kind', '=', TEMPLATE_RESTORE_KIND)
        .where((eb) => eb(eb.fn<string>('json_extract', ['params', eb.val('$.vmId')]), '=', vmID))
        .limit(1)
        .executeTakeFirst();

      return template !== undefined;
    },

    probeVmHeld: async (id) => {
      const imp = await readImpById(context.db, id);

      if (imp?.hasOopsHold !== true || context.kernelOops.readFlag() === 'clear') {
        return false;
      }

      const current = context.kernelOops.readCurrentBootId();

      return current === null || imp.oopsBootId === null || current === imp.oopsBootId;
    },
    recordVmLaunch: (impID, vmID) => {
      context.admission.observeLaunch(vmID);
      context.faults.recordLaunch(impID, vmID, context.kernelOops.readFlag() === 'set');
    },
    writeVmEnd: async (end) => {
      const unexpected = end.how === 'lost';
      const source = end.kind === 'sleep' || end.kind === 'capture';
      const replacedVM = end.kind === 'boot' ? end.replacedVM : undefined;

      const imp = await readImpById(context.db, end.impID);

      const keepsGrant = end.isRelaunching === true && context.admission.hasGrant(end.vmID);

      if (!source && !keepsGrant) {
        endStart(imp, end.vmID);
      }

      if (
        !imp ||
        (source && (imp.state !== 'running' || imp.vmId !== end.vmID)) ||
        (!source &&
          imp.vmId !== null &&
          (end.recovered ||
            imp.state !== 'error' ||
            (imp.vmId !== end.vmID && imp.vmId !== replacedVM)))
      ) {
        return false;
      }

      context.faults.sampleKernelFault(imp, end.vmID);

      const fault = context.faults.readVMFault(imp, end.vmID, end);
      const held = hasKernelFault(fault, end.vmID, unexpected, imp.awakeSince);
      const observed = { vmID: end.vmID, rowVMID: imp.vmId, kind: end.kind, unexpected, fault };

      // An unsuccessful launch can still have run a guest before its VM reached the imp row.
      if (end.kind === 'boot' && !held && imp.vmId === null) {
        await commitImpFact(context.db, imp, { kind: 'disk-written' });
      }

      if (!end.recovered && !(end.kind === 'wake' && held)) {
        if (held || source || end.kind === 'wake') {
          context.faults.rememberEnd(imp.id, observed);
        }

        return held;
      }

      if (source && end.kind === 'sleep') {
        const restarts = await readOpenOperations(context.db, { kind: RESTART_KIND });

        if (restarts.some((work) => work.targetId === imp.id)) {
          // The restart owns the stopped fact and commits it with the hook writes.
          context.faults.rememberEnd(imp.id, observed);

          return held;
        }
      }

      if (imp.hasOopsHold) {
        return true;
      }

      if (!fault) {
        return false;
      }

      if (source) {
        if (unexpected && !held) {
          return false;
        }

        const writeDrop = await context.sleepMemory.prepareDrop(imp.id);

        const stopped = await commitImpFact(
          context.db,
          imp,
          { kind: 'stopped', fault, unexpected },
          writeDrop,
        );

        return stopped?.hasOopsHold ?? false;
      }

      if (end.kind === 'wake' && imp.state === 'sleeping') {
        const keepMemory = (await context.sleepMemory.read(imp.id)) !== null;

        if (keepMemory && !held) {
          return false;
        }

        const ended = { vmID: end.vmID, unexpected, fault };
        const writeDrop = keepMemory ? undefined : await context.sleepMemory.prepareDrop(imp.id);

        const fact: FoundImpFact = keepMemory
          ? { kind: 'sleeping', how: 'memory-kept', ...ended }
          : { kind: 'stopped', how: 'memory-gone', ...ended };

        const changed = await commitImpFact(context.db, imp, fact, writeDrop);

        if (!end.recovered && changed !== null) {
          context.faults.rememberEnd(imp.id, { ...observed, committed: changed });
        }

        return changed?.hasOopsHold ?? false;
      }

      if (!held) {
        return false;
      }

      const failed = await commitImpFact(context.db, imp, {
        kind: 'failed',
        survivor: null,
        endedVM: end.vmID,
        error: KERNEL_OOPS_TRIGGER,
        fault,
        unexpected,
      });

      return failed?.hasOopsHold ?? false;
    },
    stopOomKilledImp: async (impId, vmId) => {
      const current = await readImpById(context.db, impId);

      if (current?.state !== 'running' || current.vmId !== vmId) {
        return;
      }

      const writeDrop = await context.sleepMemory.prepareDrop(impId);

      context.faults.sampleKernelFault();

      await commitImpFact(
        context.db,
        current,
        {
          kind: 'stopped',
          oom: true,
          trigger: OOM_KILL_TRIGGER,
          fault: context.faults.readKernelFault(undefined, true),
        },
        writeDrop,
      );
    },
    sampleKernelFault: () => {
      context.faults.sampleKernelFault();
    },
    readKernelFault: (recovered) => context.faults.readKernelFault(undefined, recovered),
    readOomKills: (impId) => context.host.cgroups?.readOomKills(impId) ?? null,
    probeMemoryKept: async (impId) => (await context.sleepMemory.read(impId)) !== null,
    releaseMemory: (impId) => context.sleepMemory.release(impId),
    spendMemory: (impID, artifactID) =>
      withImpTransaction(context.db, (trx, at) => writeMemorySpent(trx, { impID, artifactID, at })),
    writeMemoryUsed: async (memFile, artifactId) => {
      const artifact = await readArtifact(context.db, artifactId);

      if (
        artifact === undefined ||
        (await context.storage.openPart(artifact.storageKey, 'mem')) !== memFile
      ) {
        throw new Error(`the saved memory of ${artifactId} changed during wake`);
      }

      await context.disk.markMemoryUsed(toTagged<FilesID>(artifact.storageKey));
    },
    probeMemoryUsed: async (artifactId) => {
      const artifact = await readArtifact(context.db, artifactId);

      return (
        artifact !== undefined && context.disk.isMemoryUsed(toTagged<FilesID>(artifact.storageKey))
      );
    },
    restoreMemory: async (impId, artifactId) => {
      const imp = await requireImp(impId);
      const writeRestore = await context.sleepMemory.prepareRestore(impId, artifactId);

      await commitImpFact(context.db, imp, { kind: 'sleeping', how: 'memory-back' }, writeRestore);
    },
  };
}
