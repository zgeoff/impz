import { rm } from 'node:fs/promises';
import { readOperation } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildImpDiskHolder } from '../../../platform/db/build-imp-disk-holder';
import { readDiskHeldArtifactIds } from '../../../platform/db/checkpoint-record';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import {
  BootChildSchema,
  BootParamsSchema,
  BootResultSchema,
  RESTORE_BOOT_KIND,
} from '../../../vm/runtime/boot-params';
import type { BootParent } from '../../../vm/runtime/types';
import type { RunningVm, VmRuntime } from '../../../vm/runtime/vm-runtime';
import {
  TEMPLATE_RESTORE_KIND,
  WakeParamsSchema,
  WakeResultSchema,
} from '../../../vm/runtime/wake-params';
import { buildSleepTag } from '../../../vm/sleep/build-sleep-tag';
import type { SleepMemory } from '../../../vm/sleep/types';
import { readHeldArtifacts } from '../../../vm/storage/artifacts/read-held-artifacts';
import type { ArtifactService } from '../../../vm/storage/artifacts/types';
import type { DiskOperations } from '../../drivers/disk/types';
import type { createKernelFaultReader } from '../../state/create-kernel-fault-reader';
import type { ObservedImpFact } from '../../state/types';
import type { FilesID } from '../../tables/types';
import type { HeldRecord } from '../../turns/types';
import type { RestoreCalls } from './create-restore-operation';
import { pickRestoreBoot } from './pick-restore-boot';

interface RestoreDependencies extends Pick<RestoreCalls, 'db' | 'now'> {
  readonly sleepMemory: Pick<SleepMemory, 'drop' | 'releaseTemplates'>;
  readonly faults: ReturnType<typeof createKernelFaultReader>;
  readonly disk: DiskOperations;
  readonly artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact' | 'readTagged'>;
  readonly vms: Pick<VmRuntime, 'readVmPhase' | 'probeVm'>;
  readonly admission: { readonly release: (id: string) => void };
  readonly findPaths: (id: string) => { readonly snapshotDir: string };
}

export interface RestoreVmOps {
  readonly holdRestoreVm: (imp: HeldRecord, handle: VmHandle) => void;
  readonly haltForRestore: (imp: HeldRecord) => Promise<ObservedImpFact>;
  readonly prepareRestoreBoot: (
    imp: HeldRecord,
    parent: BootParent,
    skipTemplate: boolean,
  ) => Promise<() => Promise<RunningVm>>;
  readonly finishRestoreBoot: (
    imp: HeldRecord,
    vm: RunningVm,
    cause: 'restore' | 'start',
  ) => Promise<ObservedImpFact>;
}

export function buildRestoreCalls(
  context: RestoreDependencies,
  ops: RestoreVmOps,
  prepareRestart: RestoreCalls['prepareRestart'],
): RestoreCalls {
  const artifacts = context.artifacts;

  return {
    db: context.db,
    disk: context.disk,
    now: context.now,
    prepareRestart,
    halt: ops.haltForRestore,
    boot: async (imp, parent, record) => {
      const cause = parent.step === 'boot' ? 'restore' : 'start';
      const saved = record === null ? undefined : BootChildSchema.parse(record);
      const child = saved === undefined ? null : await readOperation(context.db, saved.childId);
      const vmId = saved?.record.vmId ?? imp.vmId;
      const handle = vmId === null ? null : buildFirecrackerHandle(vmId);
      const phase = handle === null ? null : await context.vms.readVmPhase(handle);
      const template = child?.kind === TEMPLATE_RESTORE_KIND;

      if (child !== null) {
        invariant(
          child.parentId === parent.operationId &&
            child.targetId === imp.id &&
            (template || child.kind === RESTORE_BOOT_KIND),
        );

        const params = (template ? WakeParamsSchema : BootParamsSchema).parse(child.params);

        invariant(params.vmId === vmId && params.impId === imp.id);
      }

      const evidence =
        saved === undefined
          ? null
          : {
              state: child?.state ?? ('missing' as const),
              template,
              code: child?.error?.code ?? null,
            };

      const action = pickRestoreBoot({ state: imp.state, phase, child: evidence });

      if (action === 'wait') {
        throw new Error('the boot has not ended');
      }

      if (action === 'keep') {
        const operation = await readOperation(context.db, parent.operationId);

        const failure = operation?.steps.find((step) => step.name === 'halt')?.error;

        if (failure) {
          return {
            kind: 'failed',
            survivor: imp.vmId,
            error: `could not stop: ${failure.message}`,
          };
        }

        return null;
      }

      if (action === 'adopt') {
        invariant(handle !== null && child !== null);

        const params = (template ? WakeParamsSchema : BootParamsSchema).parse(child.params);
        const guest = (template ? WakeResultSchema : BootResultSchema).parse(child.result);

        ops.holdRestoreVm(imp, handle);

        return ops.finishRestoreBoot(
          imp,
          {
            handle,
            hugePages: params.hugePages ?? 'None',
            firecrackerVersion: guest.firecrackerVersion,
            agentVersion: guest.agentVersion,
            timings: {},
            guestSteps: guest.guestSteps ?? undefined,
            bootId: guest.bootId ?? undefined,
            identityReset: guest.identityReset ?? undefined,
            ...(template && { restoredFrom: 'template' }),
          },
          cause,
        );
      }

      const reason = child?.error?.message ?? 'the boot did not leave a running guest';

      if (action === 'survivor') {
        invariant(handle !== null);

        ops.holdRestoreVm(imp, handle);

        return { kind: 'failed', survivor: vmId, error: reason };
      }

      if (action === 'stop') {
        invariant(handle !== null);

        try {
          await ops.haltForRestore(imp);
        } catch (error) {
          ops.holdRestoreVm(imp, handle);

          return { kind: 'failed', survivor: imp.vmId, error: getErrorMessage(error) };
        }
      }

      // A guest that died before the reply no longer maps the template, even when admission refuses
      // its replacement. A cut before queueing the child can also leave this hold.
      await context.sleepMemory.releaseTemplates(imp.id);

      if (action === 'fail' || action === 'refused') {
        context.admission.release(imp.id);

        if (action === 'refused') {
          return { kind: 'stopped', error: reason };
        }

        return context.faults.readVMEndFact(imp, { kind: 'failed', survivor: null, error: reason });
      }

      const skipTemplate = action === 'kernel';
      let launch: () => Promise<RunningVm>;

      try {
        launch = await ops.prepareRestoreBoot(imp, parent, skipTemplate);
      } catch (error) {
        return { kind: 'stopped', error: getErrorMessage(error) };
      }

      let vm: RunningVm;

      try {
        if (parent.step === 'halt') {
          await context.sleepMemory.drop(imp.id);

          await rm(context.findPaths(imp.id).snapshotDir, { recursive: true, force: true });
        }

        vm = await launch();
      } catch (error) {
        // The result read can fail after the VM launched. Reread the durable child before deciding
        // whether a guest still holds the disk. A read failure must leave the parent open.
        const work = await readOperation(context.db, parent.operationId);

        const step = work?.steps.find((entry) => entry.name === parent.step);

        invariant(step);

        const latest = BootChildSchema.safeParse(step.undoRecord).data;

        if (latest !== undefined && latest.childId !== saved?.childId) {
          throw error;
        }

        context.admission.release(imp.id);
        context.faults.sampleKernelFault(imp);

        return context.faults.readVMEndFact(imp, {
          kind: 'failed',
          error: getErrorMessage(error),
          survivor: null,
        });
      }

      return ops.finishRestoreBoot(imp, vm, cause);
    },
    settleRestoredGuest: async (imp) => {
      const reason = 'the restored guest exited before the restore finished';

      if (imp.state === 'error') {
        return null;
      }

      if (imp.vmId === null) {
        return context.faults.readVMEndFact(imp, { kind: 'failed', survivor: null, error: reason });
      }

      const handle = buildFirecrackerHandle(imp.vmId);

      const alive = await context.vms.probeVm(handle);

      if (alive) {
        return null;
      }

      // A stray may still hold the disk after the guest exited. Stop its group before releasing
      // memory and clear the handle only when the stop confirms it is gone.
      try {
        await ops.haltForRestore(imp);
      } catch (error) {
        ops.holdRestoreVm(imp, handle);

        return {
          kind: 'failed',
          survivor: imp.vmId,
          error: `${reason}. ${getErrorMessage(error)}`,
        };
      }

      await context.sleepMemory.releaseTemplates(imp.id);

      return context.faults.readVMEndFact(imp, {
        kind: 'failed',
        error: reason,
        survivor: null,
        unexpected: true,
      });
    },
    readUnusedMemory: async (id) => {
      const tagged = await artifacts.readTagged(buildSleepTag(id));

      if (tagged !== undefined) {
        const files = toTagged<FilesID>(tagged.storageKey);

        if (!(await context.disk.isMemoryUsed(files))) {
          return files;
        }
      }

      return null;
    },
    writeHolds: async (trx, id, needs) => {
      const holder = buildImpDiskHolder(id);

      if (needs !== null) {
        const held = await artifacts.holdArtifact(needs, { holder }, trx);

        invariant(held.kind === 'held', 'the restored disk needs its checkpoint');
      }

      for (const previous of await readDiskHeldArtifactIds(trx, id)) {
        if (previous !== needs) {
          await artifacts.releaseArtifact(previous, { holder }, trx);
        }
      }

      const tag = buildSleepTag(id);

      const tagged = await artifacts.readTagged(tag, trx);

      if (tagged !== undefined) {
        await artifacts.releaseArtifact(tagged.id, { tag }, trx);
      }

      for (const kind of ['sleep', 'boot-template'] as const) {
        for (const held of await readHeldArtifacts(trx, `imp:${id}`, kind)) {
          await artifacts.releaseArtifact(held.id, { holder: `imp:${id}` }, trx);
        }
      }
    },
    clearMemory: (id) => rm(context.findPaths(id).snapshotDir, { recursive: true, force: true }),
  };
}
