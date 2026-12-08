import { resolve } from 'node:path';
import type { StepDefinition, StepOutput } from '@impz/durable';
import invariant from 'tiny-invariant';
import { pickGuestNic } from '../../host-net/leases/pick-guest-nic';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { createMarks } from '../backends/firecracker/setup-vm';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { GroupStopper } from './create-group-stopper';
import type { WakeOperationDeps } from './create-wake-operation';
import { readStepLease } from './read-step-lease';
import { requireWakeMemory } from './require-wake-memory';
import type { WakeParams } from './wake-params';

export type WakeStep = StepDefinition<WakeParams, ImpTransaction>;

// the agent asks for at least 32 bytes of seed
const CLAIM_SEED_BYTES = 64;

interface TemplateRestoreDeps {
  readonly operation: WakeOperationDeps;

  // what the wake's steps share with these: how a failure is kept, read and wrapped, the timer of
  // the operation, the stop of a group, and the undo of a claim that opened its lease
  readonly keepFailure: <T>(operationId: string, run: () => Promise<T>) => Promise<T>;
  readonly readTimer: (operationId: string) => ReturnType<typeof createMarks>;
  readonly runStep: <T>(params: WakeParams, run: () => Promise<T>) => Promise<T>;
  readonly readFailure: (params: WakeParams, error: unknown) => Error;
  readonly stopGroup: GroupStopper['stopGroup'];
  readonly undoClaim: GroupStopper['undoClaim'];
  readonly keepCgroup: (operationId: string, cgroup: ImpCgroup | null) => void;
}

// The steps that restore a boot template into a new imp. Every step fails at recovery: the parked
// agent's claim cannot be sent twice, and nobody would commit a restore that a restart cut. The
// caller writes the imp's row.
export function createTemplateRestoreSteps(
  deps: Readonly<TemplateRestoreDeps>,
): Record<'launch' | 'loadMemory' | 'resume' | 'waitForGuest' | 'claimGuest', WakeStep> {
  const operation = deps.operation;

  const launch: WakeStep = {
    onRestart: 'fail',
    run: (ctx) =>
      deps.keepFailure(ctx.operationId, async () => {
        const params = ctx.params;
        const memory = requireWakeMemory(params);
        const template = params.template;

        invariant(template !== null, 'a template restore names its placeholder drive');

        const placement = {
          impId: params.impId,
          slot: params.slot,
          cpu: params.cpu,
          memoryMib: params.memoryMib,
          jailUid: params.jailUid,
        };

        // before the spawn, so an undo finds the group of a launch that a restart cut
        await ctx.writeUndo({ vmId: params.vmId });

        const lease = await readStepLease(operation.readLease, params);

        const nic = pickGuestNic(lease);

        requireNamespace(nic.netns, params.impId);

        const cgroup = operation.setupCgroup(placement);

        deps.keepCgroup(ctx.operationId, cgroup);

        try {
          const launched = await operation.steps.launch({
            vmId: params.vmId,
            impId: params.impId,
            firecrackerBin: operation.firecrackerBin,
            cgroup,
            jail: operation.findJail(placement),
            readOnlyFiles: [...params.readOnlyFiles, memory.vmstate, memory.memFile],
            hasPageHandler: params.hugePages === '2M',
            purpose: 'restore',
            netns: nic.netns,
            template: { placeholderPath: template.placeholderPath, memFile: memory.memFile },
          });

          deps.readTimer(ctx.operationId).addMarks(launched);
        } catch (error) {
          // a launch that spawned and then failed left processes that its undo cleans up, and the
          // failure says why they failed; one that never spawned left nothing
          const group = operation.findGroup(buildFirecrackerHandle(params.vmId));

          throw group !== null && group.pid !== null ? deps.readFailure(params, error) : error;
        }

        return {};
      }),
    undo: (ctx) => deps.stopGroup(buildFirecrackerHandle(ctx.params.vmId), ctx.operationId),
  };

  const loadMemory: WakeStep = {
    onRestart: 'fail',
    run: (ctx) =>
      deps.keepFailure(ctx.operationId, async () => {
        const params = ctx.params;
        const memory = requireWakeMemory(params);

        const lease = await readStepLease(operation.readLease, params);

        const nic = pickGuestNic(lease);

        requireNamespace(nic.netns, params.impId);

        // The snapshot names the template's tap and socket, so the load moves the NIC to the
        // namespace's tap and the vsock to the imp's own. Only a 2 MiB template loads through the
        // page handler, and a template tracks no dirty pages.
        const plan = {
          vmstate: memory.vmstate,
          memFile: memory.memFile,
          tap: nic.tap,
          vsockPath: operation.findVmPaths(params.impId).vsockSocket,
          hasDirtyTracking: false,
          ...(params.hugePages === '2M' && { hugePages: '2M' as const }),
        };

        await deps.runStep(params, () =>
          operation.steps.loadMemory(buildFirecrackerHandle(params.vmId), plan),
        );

        deps.readTimer(ctx.operationId).setMark('load');

        return {};
      }),
  };

  const resume: WakeStep = {
    onRestart: 'fail',
    run: (ctx) =>
      deps.keepFailure(ctx.operationId, async () => {
        const params = ctx.params;

        await readStepLease(operation.readLease, params);

        await deps.runStep(params, () =>
          operation.steps.resume(buildFirecrackerHandle(params.vmId)),
        );

        deps.readTimer(ctx.operationId).setMark('resume');

        return {};
      }),
  };

  const waitForGuest: WakeStep = {
    onRestart: 'fail',
    run: (ctx) =>
      deps.keepFailure(ctx.operationId, async () => {
        const params = ctx.params;

        const guest = await deps.runStep(params, () =>
          operation.steps.waitForGuest(buildFirecrackerHandle(params.vmId), { kind: 'parked' }),
        );

        deps.readTimer(ctx.operationId).addMarks(guest.timings);

        return {};
      }),
  };

  // Opens the lease once the claim answers, before the wait for the claimed agent: from the answer
  // on, the guest brings up its network and starts its services, and a closed lease would drop
  // their first packets. A parked template held no other imp's identity and opened no socket.
  const claimGuest: WakeStep = {
    onRestart: 'fail',
    run: (ctx) =>
      deps.keepFailure(ctx.operationId, async (): Promise<StepOutput<ImpTransaction>> => {
        const params = ctx.params;
        const claim = params.claim;

        invariant(claim?.kind === 'template', 'a template restore carries a template claim');

        const handle = buildFirecrackerHandle(params.vmId);
        const timer = deps.readTimer(ctx.operationId);

        const lease = await readStepLease(operation.readLease, params);

        // none is pending after a restart, which fails the step
        const diskBytes = await operation.awaitDisk(params.impId);

        timer.setMark('disk');

        const timings = await deps.runStep(params, () =>
          operation.steps.claimParkedGuest(handle, {
            claim: {
              id: params.impId,
              hostname: claim.hostname,
              ip: lease.link.ip,
              gw: lease.link.gateway,
              ip6: lease.link.ip6,
              gw6: lease.link.gateway6,
              dns: claim.dns,
              mac: lease.link.mac,
              seed: crypto.getRandomValues(new Uint8Array(CLAIM_SEED_BYTES)),
              isIdentityReset: claim.isIdentityReset,
            },
            diskPath: resolve(operation.findVmPaths(params.impId).disk),
            diskBytes,
          }),
        );

        timer.addMarks(timings);

        // before the lease opens, so an undo shuts a lease that this step opened
        await ctx.writeUndo({});

        // a release that won after the read above is a lost lease, which boots no kernel
        await operation.openLease(lease).catch(async (error: unknown) => {
          await readStepLease(operation.readLease, params);

          throw error;
        });

        const claimed = await deps.runStep(params, () =>
          operation.steps.waitForGuest(handle, { kind: 'claimed' }),
        );

        timer.addMarks(claimed.timings);

        return {
          result: {
            firecrackerVersion: claimed.firecrackerVersion,
            agentVersion: claimed.agentVersion,
            bootId: claimed.bootId ?? null,
            guestSteps: claimed.guestSteps ?? null,
            identityReset: claimed.identityReset ?? null,
          },
        };
      }),
    undo: (ctx) => deps.undoClaim(ctx),
  };

  return { launch, loadMemory, resume, waitForGuest, claimGuest };
}

// a boot template restores only in a namespace, which its claim needs a lease of
function requireNamespace(netns: string | null, impId: string): string {
  invariant(netns !== null, `imp ${impId} has no namespace for a boot template to restore in`);

  return netns;
}
