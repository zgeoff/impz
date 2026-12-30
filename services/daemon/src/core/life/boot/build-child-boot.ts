import { rm } from 'node:fs/promises';
import { readOperation } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import type { ImpDatabase } from '../../../platform/db/open-database';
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
import type { SleepMemory } from '../../../vm/sleep/types';
import type { createKernelFaultReader } from '../../state/create-kernel-fault-reader';
import type { ObservedImpFact } from '../../state/types';
import type { HeldRecord } from '../../turns/types';
import { pickChildBoot } from './pick-child-boot';

export interface BootDependencies {
  readonly db: ImpDatabase;
  readonly sleepMemory: Pick<SleepMemory, 'drop' | 'releaseTemplates'>;
  readonly faults: ReturnType<typeof createKernelFaultReader>;
  readonly vms: Pick<VmRuntime, 'readVmPhase' | 'probeVm' | 'probeVmGone'>;
  readonly admission: {
    readonly release: (vmID: string) => void;
    readonly cancelStart: (vmID: string) => boolean;
  };
  readonly findPaths: (id: string) => { readonly snapshotDir: string };
}

interface ChildBootAdmission {
  readonly isResumed: boolean;
  readonly signal?: AbortSignal | undefined;
}

interface ChildBootOptions {
  readonly reason?: string;
  readonly signal?: AbortSignal;
}

export interface ChildVmOps {
  readonly holdChildVm: (imp: HeldRecord, handle: VmHandle) => void;
  readonly haltForRestore: (imp: HeldRecord) => Promise<ObservedImpFact>;
  readonly prepareChildBoot: (
    imp: HeldRecord,
    parent: BootParent,
    skipTemplate: boolean,
    options: ChildBootAdmission,
  ) => Promise<{ readonly vmID: string; readonly launch: () => Promise<RunningVm> }>;
  readonly finishChildBoot: (
    imp: HeldRecord,
    vm: RunningVm,
    cause: 'restore' | 'start' | 'watchdog',
    reason?: string,
  ) => Promise<ObservedImpFact>;
}

export interface ChildBoot {
  readonly boot: (
    imp: HeldRecord,
    parent: BootParent,
    record: unknown,
    options?: ChildBootOptions,
  ) => Promise<ObservedImpFact | null>;
  readonly settleRestoredGuest: (
    imp: HeldRecord,
    reason?: string,
  ) => Promise<ObservedImpFact | null>;
}

export function buildChildBoot(
  context: BootDependencies,
  ops: ChildVmOps,
  isResumed = false,
): ChildBoot {
  return {
    boot: async (imp, parent, record, options) => {
      const watchdogReason = options?.reason;
      const fallback = parent.step === 'boot' ? 'restore' : 'start';
      const cause = watchdogReason === undefined ? fallback : 'watchdog';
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

      const action = pickChildBoot({ state: imp.state, phase, child: evidence });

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

        ops.holdChildVm(imp, handle);

        return ops.finishChildBoot(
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
          watchdogReason,
        );
      }

      const reason = child?.error?.message ?? 'the boot did not leave a running guest';
      const endedVM = saved !== undefined && phase === 'gone' ? vmId : null;

      if (
        action === 'survivor' ||
        (endedVM !== null && !context.vms.probeVmGone(imp.id, endedVM))
      ) {
        invariant(handle !== null);

        ops.holdChildVm(imp, handle);

        return { kind: 'failed', survivor: vmId, error: reason };
      }

      if (endedVM !== null) {
        context.admission.release(endedVM);
      }

      if (action === 'stop') {
        invariant(handle !== null);

        try {
          await ops.haltForRestore(imp);
        } catch (error) {
          ops.holdChildVm(imp, handle);

          return { kind: 'failed', survivor: imp.vmId, error: getErrorMessage(error) };
        }
      }

      // A guest that died before the reply no longer maps the template, even when admission refuses
      // its replacement. A cut before queueing the child can also leave this hold.
      await context.sleepMemory.releaseTemplates(imp.id);

      // The template's undo may have found a kernel fault after its last launch.
      // A retry must obey that observation before attempting a kernel fallback.
      const ended = context.faults.findEnd(imp.id);

      const heldBoot =
        action === 'kernel' && (imp.hasOopsHold || (ended?.kind === 'boot' && ended.vmID === vmId));

      if (action === 'fail' || action === 'refused' || heldBoot) {
        if (action === 'refused') {
          return { kind: 'stopped', error: reason };
        }

        return context.faults.readVMEndFact(imp, { kind: 'failed', survivor: null, error: reason });
      }

      const skipTemplate = action === 'kernel';
      let admitted: Awaited<ReturnType<ChildVmOps['prepareChildBoot']>>;

      try {
        admitted = await ops.prepareChildBoot(imp, parent, skipTemplate, {
          isResumed,
          signal: options?.signal,
        });
      } catch (error) {
        return { kind: 'stopped', error: getErrorMessage(error) };
      }

      let vm: RunningVm;

      try {
        if (parent.step === 'halt') {
          await context.sleepMemory.drop(imp.id);

          await rm(context.findPaths(imp.id).snapshotDir, { recursive: true, force: true });
        }

        vm = await admitted.launch();
      } catch (error) {
        const cancelled = context.admission.cancelStart(admitted.vmID);

        // Boot and template restore record the child on this step before it can launch. A read
        // failure must leave the parent open so it can settle any child that was queued.
        const work = await readOperation(context.db, parent.operationId);

        const step = work?.steps.find((entry) => entry.name === parent.step);

        invariant(step);

        const latest = BootChildSchema.safeParse(step.undoRecord).data;

        if (latest !== undefined && latest.childId !== saved?.childId) {
          throw error;
        }

        if (!cancelled) {
          context.admission.release(admitted.vmID);
        }

        context.faults.sampleKernelFault(imp);

        return context.faults.readVMEndFact(imp, {
          kind: 'failed',
          error: getErrorMessage(error),
          survivor: null,
        });
      }

      return ops.finishChildBoot(imp, vm, cause, watchdogReason);
    },
    settleRestoredGuest: async (
      imp,
      reason = 'the restored guest exited before the restore finished',
    ) => {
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
        ops.holdChildVm(imp, handle);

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
  };
}
