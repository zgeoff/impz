import { defineOperation } from '@impz/durable';
import type { OperationDefinition } from '@impz/durable';
import { pickGuestNic } from '../../../host-net/leases/pick-guest-nic';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import type { SlotLease } from '../../../platform/db/slot-lease';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { createMarks } from '../../../platform/process/create-marks';
import { VmSurvivedError } from '../../../vm/imps-contract/vm-survived-error';
import type { BootConfig } from '../../../vm/runtime';
import { BOOT_KIND, BootParamsSchema } from '../../../vm/runtime/boot-params';
import type { BootParams } from '../../../vm/runtime/boot-params';
import { readStepLease } from '../../../vm/runtime/read-step-lease';
import type { ReadLease } from '../../../vm/runtime/read-step-lease';
import type { VmBoots } from '../../../vm/runtime/vm-runtime';

export interface BootOperationDeps {
  // the boot steps of the VM runtime, which is built after this operation
  readonly findVMs: () => VmBoots;
  readonly findAddress: (slot: number) => SlotAddress;

  // the lease that a step attaches its VM to, by its ID, or by slot for a boot that an older impd
  // stored
  readonly readLease: ReadLease;
  readonly admitRecovered: (params: BootParams, signal: AbortSignal) => Promise<void>;

  // resolves when the imp's disk exists; at once when no disk is pending, as after a restart
  readonly awaitDisk: (impId: string) => Promise<unknown>;
}

export interface BootOperation {
  readonly definition: OperationDefinition<BootParams, ImpTransaction>;

  // the host steps of the boot that ran in this process, by operation
  readonly readTimings: (operationId: string) => Readonly<Record<string, number>>;

  // the survivor that a failed undo found, and the error that a step threw, which only this process
  // knows: a boot that a restart cut has neither, and its row says what happened
  readonly findSurvivor: (operationId: string) => VmSurvivedError | undefined;
  readonly findFailure: (operationId: string) => Error | undefined;
  readonly removeRecords: (operationId: string) => void;
}

// Launch is the only step that leaves a VM, so it alone has an undo, and a restart that cuts any
// other step fails the boot. A cold boot holds no memory worth keeping.
export function createBootOperation(deps: Readonly<BootOperationDeps>): BootOperation {
  const timers = new Map<string, ReturnType<typeof createMarks>>();
  const survivors = new Map<string, VmSurvivedError>();
  const failures = new Map<string, Error>();

  const keepFailure = async <T>(operationId: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));

      failures.set(operationId, failure);
      throw error;
    }
  };

  const readTimer = (operationId: string): ReturnType<typeof createMarks> => {
    const found = timers.get(operationId);

    if (found !== undefined) {
      return found;
    }

    const made = createMarks();

    timers.set(operationId, made);

    return made;
  };

  // runs a step on a VM that launched, whose log then says why it failed
  const runStep = async <T>(params: BootParams, run: (vms: VmBoots) => Promise<T>): Promise<T> => {
    const vms = deps.findVMs();

    try {
      return await run(vms);
    } catch (error) {
      throw vms.buildFailure(params.impId, error);
    }
  };

  const definition = defineOperation<BootParams, ImpTransaction>({
    kind: BOOT_KIND,
    parseParams: (value) => BootParamsSchema.parse(value),
    steps: {
      launch: {
        onRestart: 'unknown',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;

            // before the spawn, so an undo finds the group of a launch that a restart cut
            await ctx.writeUndo({ vmId: params.vmId });

            const lease = await readStepLease(deps.readLease, params);

            const nic = pickGuestNic(lease);

            const launched = await deps.findVMs().launch(
              {
                vmId: params.vmId,
                impId: params.impId,
                slot: params.slot,
                cpu: params.cpu,
                memoryMib: params.memoryMib,
                jailUid: params.jailUid,
                readOnlyFiles: params.readOnlyFiles,
                netns: nic.netns,
              },
              () => deps.admitRecovered(params, ctx.signal),
            );

            readTimer(ctx.operationId).addMarks(launched);

            return {};
          }),
        resolve: async (ctx) => {
          const phase = await deps.findVMs().inspect(ctx.params.vmId);

          return phase === 'gone' ? 'rerun' : 'fail';
        },
        undo: async (ctx) => {
          try {
            await deps.findVMs().removeVM(ctx.params.vmId);
          } catch (error) {
            if (error instanceof VmSurvivedError) {
              survivors.set(ctx.operationId, error);
            }

            throw error;
          }
        },
      },
      configureBoot: {
        onRestart: 'fail',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;

            await deps.awaitDisk(params.impId);

            const lease = await readStepLease(deps.readLease, params);

            const config = buildBootConfig(params, deps.findAddress(params.slot), lease);

            await runStep(params, (vms) => vms.configure(params.vmId, config));

            readTimer(ctx.operationId).setMark('configure');

            return {};
          }),
      },
      resume: {
        onRestart: 'fail',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;

            await runStep(params, (vms) => vms.resume(params.vmId));

            readTimer(ctx.operationId).setMark('instanceStart');

            return {};
          }),
      },
      waitForGuest: {
        onRestart: 'fail',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;
            const timer = readTimer(ctx.operationId);

            const guest = await runStep(params, (vms) => vms.waitForGuest(params.vmId));

            timer.addMarks(guest.timings);

            return {
              result: {
                firecrackerVersion: guest.firecrackerVersion,
                agentVersion: guest.agentVersion,
                bootId: guest.bootId ?? null,
                guestSteps: guest.guestSteps ?? null,
                identityReset: guest.identityReset ?? null,
              },
            };
          }),
      },
    },
  });

  return {
    definition,
    readTimings: (operationId) => ({ ...timers.get(operationId)?.marks }),
    findSurvivor: (operationId) => survivors.get(operationId),
    findFailure: (operationId) => failures.get(operationId),
    removeRecords: (operationId) => {
      timers.delete(operationId);
      survivors.delete(operationId);
      failures.delete(operationId);
    },
  };
}

function buildBootConfig(
  params: BootParams,
  address: SlotAddress,
  lease: Readonly<SlotLease>,
): BootConfig {
  return {
    arch: params.arch,
    kernelPath: params.kernelPath,
    systemDrivePath: params.systemDrivePath,
    address,
    tap: pickGuestNic(lease).tap,
    impId: params.impId,
    hostname: params.hostname,
    vcpus: params.vcpus,
    memoryMib: params.memoryMib,
    maxMemoryMib: params.maxMemoryMib,
    ...(params.hugePages !== null && { hugePages: params.hugePages }),
    dns: params.dns,
    isIdentityReset: params.isIdentityReset,
    link: lease.link,
  };
}
