# VM backends: lifecycle

- **Status:** draft

`VmRunner` stays the one interface through which impd starts, sleeps, wakes, stops and adopts a VM.
This part gives it `VmmTraits`, which say what a backend can do, a `VmState` with no Firecracker
wording, and a `NetAttachment` in place of the tap name. It lands on Firecracker with no change in
behaviour. The `vz` runner builds on it, through one `imp-vz` helper process per VM, and gets a
design of its own once the [save and restore spike](./README.md#open-questions) passes.

## Shape

```mermaid
flowchart LR
  ops[imp operations] -->|"VmRunner + traits"| runner{backend}
  runner --> fc[Firecracker runner]
  runner -.->|after the spike| vzr[vz runner]
  fc --> firecracker[firecracker + jailer]
  vzr -.-> helper[imp-vz, one per VM]
```

## Contracts

```ts
const vms = createVmRunner(jails, { readFile });
vms.traits;
// → { vmm: 'firecracker', hasDiffSnapshots: true, hasHugePages: true, hasMemoryHotplug: true,
//     hasBootTemplates: true, hasJail: true }
const started = await vms.startVm({
  ...plan, // …existing VmPlan fields
  network: { kind: 'tap', tap: 'imp7', guestMac: '06:00:0a:42:00:1e' },
});
// → { pid: 4120, vmm: 'firecracker', firecrackerVersion: 'v1.17.0', agentVersion: '7.12.0', ... }
```

```ts
// vm/vmm. Adapters: createVmRunner (Firecracker), and buildStubVmm in @impz/testing.
interface VmRunner {
  readonly traits: VmmTraits;
  readonly readVmState: (paths: ImpPaths) => Promise<VmState | null>; // was InstanceState
  // …existing members
}

// What the backend can do at all. Host config, such as IMP_JAILER=false or a missing uffd handler,
// still turns a feature off, and callers keep those checks.
interface VmmTraits {
  readonly vmm: Vmm;
  readonly hasDiffSnapshots: boolean;
  readonly hasHugePages: boolean;
  readonly hasMemoryHotplug: boolean;
  readonly hasBootTemplates: boolean;
  readonly hasJail: boolean;
}

type Vmm = 'firecracker' | 'vz';

// 'stopped' means the guest never ran in this process, so its disk is untouched.
// The Firecracker runner maps 'Not started' to it, inside readVmState.
type VmState = 'stopped' | 'running' | 'paused';

// Built from the imp's SlotAddress, so its MAC is always address.guestMac. GuestNetwork.setupSlot
// returns it once the networking part lands.
type NetAttachment =
  | { readonly kind: 'tap'; readonly tap: string; readonly guestMac: string }
  | {
      readonly kind: 'datagram';
      readonly slot: number;
      readonly attachSocket: string; // where the VM process fetches its socketpair end
      readonly guestMac: string;
    };

interface StartedVm {
  readonly vmm: Vmm; // from the runner's traits
  // …existing fields
}
```

- `VmPlan` keeps `address: SlotAddress`, which `buildBootArgs` reads, and gains `network`.
  `WakePlan` gains `network` too. On a wake Firecracker reads only its kind, because the snapshot
  holds the slot's tap.
- The Firecracker runner throws a plain `Error` on a `datagram` attachment, in a wake plan too.
- The boot template plans keep their fields: `TemplateBuildPlan` its `tap` and `guestMac`, and
  `TemplateRestorePlan` its `tap`, with the slot's MAC in the guest claim. Only Firecracker has boot
  templates.

| Member                               | Its caller checks  | When the trait is false                                    |
| ------------------------------------ | ------------------ | ---------------------------------------------------------- |
| `requestPluggedMib`                  | `hasMemoryHotplug` | throws; no controller, no shrink on sleep                  |
| `createTemplateVm`, `loadTemplateVm` | `hasBootTemplates` | throw; checked at each call, injected stores included      |
| `readGuestMemory`                    | nothing            | returns balloon figures, `pluggedMib` and `requestedMib` 0 |
| `watchUffdHandler`                   | nothing            | does nothing, so the reconciler calls it on every adopt    |
| `removeJail`, `removeOrphanJails`    | nothing            | do nothing, and `removeOrphanJails` returns `[]`           |

- A throw from a member behind a false trait is a plain `Error`. It marks a bug in the caller, and
  it never reaches an API client.
- `hasDiffSnapshots`, `hasHugePages` and `hasJail` join every config check that picks dirty page
  tracking, a diff snapshot, a huge page mode (2 MiB, transparent, or the pool fallback on a wake)
  or a jail. Each check reads `trait && config`.
- `buildStubVmm` takes an optional `traits`, defaulting to Firecracker's, and reports them. Its
  public `readState` and `spawnOrphan` keep the `InstanceState` values, and its `readVmState` maps
  them to `VmState`. `@impz/testing` takes a minor release.

## Constraints

- On Firecracker this part changes no behaviour. Every e2e suite passes unchanged, and no boot
  template is rebuilt.
- Unit tests change only where they build a plan, read `readVmState`, or construct the fake VMM.
- No stored file, database column or wire field changes in this part.

## Decisions

- **Traits state what a backend can do, not what the host allows.** A Firecracker host with
  `IMP_JAILER=false` still reports `hasJail: true`, and its config check turns the jail off.
- **No CPU-limit trait.** `limits.cgroups.isEnforced` in
  [host resources](./host-resources.md#contracts) shows whether limits apply.
- **Stored and wire names wait for the `vz` runner.** Renaming `firecrackerVersion` in snapshots,
  the database, the event log and the move protocol only pays off once a second backend writes them.
  Until then it costs a migration and a compatibility window for no reader.
- **One helper process per VM on `vz`.** A Virtualization.framework VM dies with the process that
  made it. A helper per VM keeps an impd restart from killing every imp, as on Firecracker.
- **The helper copies Firecracker's vsock handshake.** The client writes `CONNECT <port>\n` and the
  helper answers `OK <n>\n`, so the agent client stays the same on both backends.

## Builder decides

- Where `VmmTraits`, `Vmm`, `VmState` and `NetAttachment` live inside `vm/vmm`.
- Whether the fake VMM takes `vz` traits through a preset or a parameter.

## Out of scope

The `vz` runner's design covers these, after the spike:

- `IMP_VMM`, and how impd picks the runner.
- The `imp-vz` helper: how it starts, proves its pid, reports its version, stops, and behaves when
  impd dies mid-save or mid-restore. Also what `growDrive`, `listVms` and `readVmOwner` do on `vz`.
- Stored and wire names: `vmm` and a backend-neutral version in `meta.json`, `vm.json`, the `imps`
  table, the event log, system info and the warm move protocol, and a refusal to move an imp between
  backends. Equal backends don't prove a move restores: a save file may be bound to the Mac that
  wrote it.
- A sleep with no `mem` file, and every reader that expects one, `readSnapshotMeta` included.
- The `vz` command line, which leaves out `imp.ip6` and `imp.gw6`.
- Boot templates and elastic memory on `vz`. Apple's docs require a restore's configuration to be
  compatible with the saved one, and whether a changed MAC passes is unverified. The balloon resizes
  a guest only up to its configured size, so `requestPluggedMib` has no `vz` equivalent.
- What a helper's exit proves. Apple gives no timeline for freeing a crashed VM's memory, so the
  `vz` runner can't take a helper's exit as proof that its RAM is free.
