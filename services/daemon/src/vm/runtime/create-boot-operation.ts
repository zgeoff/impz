import { defineOperation } from '@impz/durable';
import type { OperationDefinition } from '@impz/durable';
import { pickGuestNic } from '../../host-net/leases/pick-guest-nic';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import type { SlotLease } from '../../platform/db/slot-lease';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { JailUser } from '../backends/firecracker/create-jails';
import { createMarks } from '../backends/firecracker/setup-vm';
import type { BootConfig } from '../backends/firecracker/types';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { ImpVmPaths } from '../storage/vm-paths';
import { BOOT_KIND, BootParamsSchema } from './boot-params';
import type { BootParams } from './boot-params';
import type { Group } from './create-group-finder';
import { isLaunchPending } from './create-group-finder';
import { readStepLease } from './read-step-lease';
import type { ReadLease } from './read-step-lease';
import type { VmPlacement } from './vm-runtime';
import type { VmSteps } from './vm-steps';

export interface BootOperationDeps {
  readonly steps: VmSteps;
  readonly groups: GroupIndex;
  readonly firecrackerBin: string;
  readonly findVmPaths: (impId: string) => ImpVmPaths;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly findAddress: (slot: number) => SlotAddress;
  readonly readLease: ReadLease;
  readonly describeFailure: VmRunner['describeFailure'];

  // each step makes the cgroup and the jail again from the params, so a boot that a restart cut
  // can launch without the objects of the process that queued it
  readonly setupCgroup: (placement: VmPlacement) => ImpCgroup | null;
  readonly findJail: (placement: VmPlacement) => JailUser | null;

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

  const readFailure = (params: BootParams, error: unknown): Error => {
    const failure = deps.describeFailure(deps.findVmPaths(params.impId), error, 'boot');

    return new Error(`boot failed: ${failure.reason}\n${failure.logTail}`, { cause: error });
  };

  const runStep = async (params: BootParams, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      throw readFailure(params, error);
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
            const placement = toPlacement(params);

            // before the spawn, so an undo finds the group of a launch that a restart cut
            await ctx.writeUndo({ vmId: params.vmId });

            const lease = await readStepLease(deps.readLease, params);

            const nic = pickGuestNic(lease);

            const launched = await deps.steps.launch({
              vmId: params.vmId,
              impId: params.impId,
              firecrackerBin: deps.firecrackerBin,
              cgroup: deps.setupCgroup(placement),
              jail: deps.findJail(placement),
              readOnlyFiles: params.readOnlyFiles,
              hasPageHandler: false,
              purpose: params.purpose,
              netns: nic.netns,
            });

            readTimer(ctx.operationId).addMarks(launched);

            return {};
          }),
        resolve: async (ctx) => {
          const handle = buildFirecrackerHandle(ctx.params.vmId);

          const phase = await deps.steps.inspect(handle);

          if (
            phase === 'gone' ||
            ((phase === 'launched' || phase === 'unresponsive') &&
              isLaunchPending(deps.findGroup(handle)))
          ) {
            return 'rerun';
          }

          return 'fail';
        },
        undo: async (ctx) => {
          const handle = buildFirecrackerHandle(ctx.params.vmId);
          const group = deps.findGroup(handle);

          if (group === null) {
            return;
          }

          try {
            // the disk stays open until the process is gone, so a stop that fails keeps the record
            await deps.steps.stop(handle, { isGraceful: false });
          } catch (error) {
            if (error instanceof VmSurvivedError) {
              survivors.set(
                ctx.operationId,
                new VmSurvivedError(error.pid, error.message, handle.vmId),
              );
            }

            throw error;
          }

          deps.groups.remove(group.paths, group.record);
        },
      },
      configureBoot: {
        onRestart: 'fail',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;

            await deps.awaitDisk(params.impId);

            const lease = await readStepLease(deps.readLease, params);

            await runStep(params, () =>
              deps.steps.configureBoot(
                buildFirecrackerHandle(params.vmId),
                buildBootConfig(params, deps.findAddress(params.slot), lease),
              ),
            );

            readTimer(ctx.operationId).setMark('configure');

            return {};
          }),
      },
      resume: {
        onRestart: 'fail',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;

            await runStep(params, () => deps.steps.resume(buildFirecrackerHandle(params.vmId)));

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

            const guest = await deps.steps
              .waitForGuest(buildFirecrackerHandle(params.vmId), { kind: 'boot' })
              .catch((error: unknown) => {
                throw readFailure(params, error);
              });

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

function toPlacement(params: BootParams): VmPlacement {
  return {
    impId: params.impId,
    slot: params.slot,
    cpu: params.cpu,
    memoryMib: params.memoryMib,
    jailUid: params.jailUid,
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
