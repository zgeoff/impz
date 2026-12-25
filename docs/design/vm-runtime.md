# Shared VM runtime

Where this page and the [driver interfaces](./core/drivers.md) differ, the driver interfaces win.

impd runs lifecycle steps through the Firecracker runner and uses the backend contract (`VmBackend`)
for host snapshot identity and compatibility checks.

Add VM operations to `VmBackend` so impd can share lifecycle code across Firecracker and
Virtualization.framework. Move the Linux calls first, then use the contract for the
[`vz` adapter](./macos/vz-runner.md).

For sleep, wake, fallback and restart recovery, see the
[imp lifecycle](../architecture/guests/lifecycle.md). See
[guest boot](../architecture/guests/boot.md) for kernel boot and template restores, and
[artifacts](../architecture/storage/artifacts.md) for snapshot ownership.

## Shape

```mermaid
flowchart LR
  ops[Imp operations] --> runtime[VM runtime]
  runtime --> steps[Durable lifecycle steps]
  steps --> backend[VM backend]
  backend --> fc[Firecracker adapter]
  backend --> vz[vz adapter]
```

## Contracts

```ts
// A fresh wake uses the recorded VM ID and the lease read by each step.
const { group } = await backend.launch(launchPlan);
await backend.loadMemory(group, restorePlan, lease.attachment);
const phase = await backend.readPhase(vmId);
// 'loaded'
await backend.resume(group, replacementDisk);
```

```ts
// VM backend. Adapters are Firecracker and vz.
interface VmBackend {
  // …existing fields
  readonly traits: VmmTraits;
  readonly launch: (plan: LaunchPlan) => Promise<{ group: ProcessGroup; spawnMs: number }>;
  readonly findGroup: (vmId: string) => ProcessGroup | null;
  readonly listGroups: () => readonly ProcessGroup[]; // Prove ownership of each live group.
  readonly readPhase: (vmId: string) => Promise<VmPhase>; // 'gone' when no live group exists.
  readonly configureBoot: (group: ProcessGroup, plan: GuestBoot, lease: SlotLease) => Promise<void>;
  readonly loadMemory: (
    group: ProcessGroup,
    plan: RestorePlan,
    attachment: NetAttachment,
  ) => Promise<void>;
  readonly resume: (group: ProcessGroup, replacementDisk?: Disk) => Promise<void>;
  readonly attachDisk: (group: ProcessGroup, disk: Disk) => Promise<void>; // For a parked guest.
  readonly pause: (group: ProcessGroup) => Promise<void>;
  readonly writeMemory: (group: ProcessGroup, target: SnapshotTarget) => Promise<void>;
  readonly stop: (group: ProcessGroup, options: { readonly isGraceful: boolean }) => Promise<void>;
  readonly dialAgent: (group: ProcessGroup) => AgentDial;
  readonly growDisk: (group: ProcessGroup, bytes: number) => Promise<void>;
}

// VM runtime. Translate existing durable step inputs into these plans at the backend boundary.
type Placement = Pick<VmPlacement, 'impId' | 'slot' | 'cpu' | 'memoryMib'>;
type LaunchPlan = Placement & {
  readonly vmId: string;
  readonly lease: SlotLease;
  readonly readOnlyFiles: readonly string[];
  readonly pages: 'host' | 'huge' | 'transparent';
} & ({ readonly kind: 'boot' } | { readonly kind: 'restore'; readonly restore: RestorePlan });
type GuestBoot = Pick<
  BootPlan,
  | 'arch'
  | 'kernelPath'
  | 'systemDrivePath'
  | 'hostname'
  | 'vcpus'
  | 'memoryMib'
  | 'maxMemoryMib'
  | 'dns'
  | 'isIdentityReset'
>;
type Disk = { readonly path: string; readonly bytes: number };
type RestorePlan = {
  readonly files: SnapshotPaths;
  readonly sourceDiskPath?: string; // A fork snapshot still names the source disk.
  readonly placeholderPath?: string; // A template still uses its placeholder at launch.
  readonly isVsockOverridden: boolean;
};
type SnapshotTarget = { readonly files: SnapshotPaths; readonly mode: 'full' | 'diff' };

// VM backend. Each adapter owns the rest of its group record.
interface ProcessGroup {
  readonly impId: string;
  readonly vmId: string;
}
```

Keep artifact holds and publication, lease reads, the agent handshake and guest identity claims in
shared code. Schedule disk replacement in the runtime. In the backend, attach the fork's disk before
resume. Attach the template guest's disk after resume and before the parked agent takes its claim.
Give the backend restore inputs at launch so Firecracker can start its page handler.

## Constraints

- Route process discovery, legacy adoption, orphan cleanup and VM operations through the backend.
  Give the backend the existing orphan jail cleanup, boot arguments, cgroup placement, snapshot
  preparation and diagnostics. Preserve readiness checks and lifecycle timing data. Keep host
  resource readers behind their separate interface. Choose the additional adapter calls for these
  paths as you move the Linux code.
- Carry guest resource requests and lease data into the backend. Pass the launch lease for placement
  and read the attachment again for load. Resolve Firecracker paths, page handler settings and
  cgroup handles in the Firecracker adapter. On Linux, read the jail UID from stored inputs when
  recovering old steps.
- Write the group record before spawn. Look it up by VM ID even when the imp row has no VM ID. Prove
  the owner and process identity before probing, adopting or stopping a live group. When the backend
  cannot prove that a recorded process belongs to the group or that it exited, fail discovery for
  that group, keep its record and resource charge, and block fallback.
- Preserve the distinction between a launched group that still needs a load and a group that can
  resume. Keep the current recovery rules for each step. Stop an unresponsive group before retrying
  its launch. Leave a running VM alone on resume.
- When a process survives stop, raise `VmSurvivedError` with its details and keep the group record
  for retry. Block fallback while the group survives. Report independent cleanup failures.
- Keep durable operation names, step names and stored inputs and outputs readable across the Linux
  cutover. Check recovery with stored records from before the cutover, including legacy groups with
  PID files and rows that predate VM IDs.
- Preserve Linux behaviour through the cutover. Kill impd before and after each durable step
  commits, including after spawn and before the imp row commits. After restart, check that each imp
  has at most one group and that resumed sleep memory has no sleep tag. Reconcile orphan groups
  using the same stop rules. Use Firecracker when killing impd after spawn to check real process
  discovery.
- Keep `firecrackerVersion` in warm move metadata and `firecracker` in `OutdatedPart` through the
  current major version.

## Decisions

- Keep one runtime for lifecycle order, recovery and fallback. Choose the backend in the impd
  composition root.
- Represent unavailable features with `null` on `VmRuntime`. Leave `hotplug` and `templates`
  unavailable on `vz`. Use adapter calls to expose supported fields on `VmRuntime`.

## Memory forks

Leave `forks` unavailable on `vz` until a restore onto a cloned disk at another path works and the
[restart checks](#constraints) pass. See
[memory forks in the imp lifecycle](../architecture/guests/lifecycle.md#forks-and-checkpoint-rollback)
for the current implementation.

## Builder decides

- Choose the adapter functions for the existing Firecracker-only housekeeping calls and the format
  for new group records. Preserve reads of existing Firecracker records.
- Decide how to adapt the pid-based stand-ins in `@impz/testing` or release a major version if their
  API must change.

## Out of scope

- See the separate designs for the [vz helper and adapter](./macos/vz-runner.md) and the shared
  [host resource readers](./macos/host-resources.md).
- Use the existing claim path for a pool of ready VMs. The pool needs no new backend call.

## Open questions

- **Does a Firecracker CPU template change restore speed on a production host?** Run a benchmark
  with and without a template. Until then, keep comparing `cpuTemplate` in snapshot compatibility
  checks and use `none` for Firecracker.
