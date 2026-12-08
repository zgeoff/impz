# VM runtime

- **Status:** draft

Read this before you build or change the `vm/` layer of impd, or review the agent's `Reidentify`.

Code outside `vm/` starts, wakes, sleeps and stops VMs through one `VmRuntime`, and holds a
`VmHandle` in place of a pid or a Firecracker path. The runtime holds the logic that every
hypervisor shares, written once: the restore path, the fallback to a fresh boot when a wake can't
use its memory, and adopting running VMs after an impd restart. Each hypervisor is a `VmBackend`
adapter: Firecracker on Linux, and `vz` on macOS. A feature that only some hypervisors have, such as
memory hotplug, is a field that is `null` on a hypervisor without it. The work lands in four
[parts](#parts); parts 2 and 4 change behaviour, and parts 1 and 3 don't.

## Shape

```mermaid
flowchart LR
  ops[imp operations] --> rt[VmRuntime]
  rt --> mem[memory artifacts]
  rt --> net[GuestNetwork lease]
  rt --> be{VmBackend}
  be --> fc[firecracker: jailer, uffd, cgroups]
  be --> vz[vz: one imp-vz helper per VM]
```

## Contracts

```ts
// SlotLease comes from guest-network.md, Artifact from the artifacts design, and
// buildVmSpec is the caller's own mapping from an imp row.
const outcome = await vms.wakeVm({
  memory: await artifacts.readTagged({ scope: { imp: imp.id }, name: 'sleep' }), // Artifact | undefined
  spec: buildVmSpec(imp),
  setUpLease: () => setUpLease(imp), // runs once the wake is admitted; setUpLease is the caller's own
  onUnusableMemory: 'boot', // or 'fail'
});
// → { kind: 'restored', vm: { handle: { vmm: 'firecracker', vmId: 'v_9f2…' }, … } }
//   or { kind: 'booted', vm, fallback: { reason: { code: 'incompatible', part: 'vmmVersion',
//        was: 'v1.16.0', now: 'v1.17.0' }, isMemoryKept: true } }
// The runtime reports isMemoryKept as true here because the check failed before the VM was
// launched. impd drops the memory when the fresh boot is admitted, so its `booted` event says false.
```

```ts
// vm/runtime. The only VM surface outside vm/.
interface VmRuntime {
  readonly traits: VmmTraits;
  readonly bootVm: (spec: VmSpec, lease: SlotLease) => Promise<RunningVm>;
  readonly wakeVm: (request: WakeRequest) => Promise<WakeOutcome>;
  readonly sleepVm: (handle: VmHandle, impId: string) => Promise<Artifact>; // impId names the sleep tag's scope
  readonly stopVm: (handle: VmHandle, options: { readonly isGraceful: boolean }) => Promise<void>; // whole group; throws VmSurvivedError
  readonly adoptVms: () => Promise<readonly AdoptedVm[]>; // after a restart: one entry per group found
  readonly probeVm: (handle: VmHandle) => Promise<boolean>; // the group's owner and its pids' start times
  readonly probeAgent: (handle: VmHandle) => Promise<boolean>;
  readonly dialAgent: (handle: VmHandle) => AgentDial;
  readonly readGuestUptimeMs: (handle: VmHandle) => Promise<number | null>;
  readonly growDisk: (handle: VmHandle, bytes: number) => Promise<void>;
  readonly hotplug: MemoryHotplug | null; // vz: null
  readonly templates: BootTemplates | null; // vz: null
  readonly forks: MemoryForks | null; // a memory artifact from a VM that keeps running; vz: null until a restore onto a disk at another path works and the settling test passes
}

interface VmHandle {
  readonly vmm: Vmm; // 'firecracker' | 'vz'
  readonly vmId: string; // minted once per launch, or once when impd adopts a VM an older impd started; never reused
}

interface AgentDial {
  readonly connect: (port: number) => Promise<Duplex>; // the agent-client functions take this in place of a path
}

interface AdoptedVm {
  readonly handle: VmHandle;
  readonly impId: string; // from the group record
  readonly phase: VmPhase;
}

// Today's StartedVm, with the handle in place of the pid.
type RunningVm = Omit<StartedVm, 'pid'> & { readonly handle: VmHandle };

// What the guest is. A backend maps pages to huge pages or ignores them, maps limits to cgroups
// or reports them kept and not enforced, and adds its jail on its own.
interface VmSpec {
  readonly arch: 'x86_64' | 'arm64';
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly maxMemoryMib: number; // equals memoryMib where hotplug is null
  readonly disk: { readonly path: string; readonly bytes: number };
  readonly system: { readonly kernel: string; readonly drive: string };
  readonly pages: 'host' | 'huge';
  readonly limits: { readonly cpuPercent: number | null; readonly cpuWeight: number | null };
}

// The identity a restored guest takes, set by a wake that carries it. A claim stored with no
// `kind` reads as a `reidentify`.
type GuestClaim =
  | {
      readonly kind: 'reidentify';
      readonly claimId: string; // keys the agent's reidentify, so a repeat after a restart changes nothing
      readonly hostname: string;
      readonly machineId: string;
      readonly isHostKeyReset: boolean; // new SSH host keys, then a restart of the `ssh` or `sshd` service
    }
  | {
      readonly kind: 'template'; // a parked boot template's claim; its ID is the imp's
      readonly hostname: string;
      readonly dns: readonly string[];
      readonly isIdentityReset: boolean;
    };

interface WakeRequest {
  readonly memory: Artifact | undefined; // undefined boots fresh with code 'none'
  readonly spec: VmSpec;
  readonly setUpLease: () => Promise<SlotLease>; // runs once the wake is admitted
  readonly onUnusableMemory: 'boot' | 'fail';
  readonly claim: GuestClaim | null; // non-null runs the wake as `vm.claim-wake`, on a `claiming` lease
}

type WakeOutcome =
  | { readonly kind: 'restored'; readonly vm: RunningVm }
  | { readonly kind: 'booted'; readonly vm: RunningVm; readonly fallback: Fallback };

interface Fallback {
  readonly reason: UnusableMemory;
  readonly atMs: number;
  readonly isMemoryKept: boolean; // true only when resume never started
}

type UnusableMemory =
  | { readonly code: 'none' } // there was no memory artifact; events call this a cold boot
  | {
      readonly code: 'incompatible';
      readonly part: keyof MemoryIdentity;
      readonly was: string;
      readonly now: string;
    }
  | { readonly code: 'no-room'; readonly detail: string } // admission refused the restore's RAM
  | { readonly code: 'load-failed'; readonly detail: string; readonly isOomKill: boolean }
  | { readonly code: 'wrong-guest'; readonly detail: string }; // another agent, or the old boot ID, answered

// With onUnusableMemory: 'fail', wakeVm throws UnusableMemoryError carrying the same Fallback.
```

```ts
// vm/runtime. The steps the lifecycle operations run, from part 2; claimGuest from part 4. Each takes and returns JSON.
// Each comment gives the step's onRestart rule in @impz/durable: rerun runs the step again,
// fail ends the operation and runs its undo, and unknown runs `inspect` and lets its answer decide.
// A step has one rule in each operation it appears in, and the comment names the rule of the wake,
// or of the operation named in it; lifecycle.md has each operation's table.
// Only the lifecycle operations in vm/runtime call these, and an import zone fails any import of
// VmSteps from outside vm/runtime.
interface VmSteps {
  readonly launch: (plan: LaunchPlan) => Promise<void>; // plan carries the vmId; unknown
  readonly inspect: (handle: VmHandle) => Promise<VmPhase>; // a pure read
  readonly configureBoot: (handle: VmHandle, spec: VmSpec) => Promise<void>; // boot: fail
  readonly loadMemory: (handle: VmHandle, memory: string) => Promise<void>; // unknown
  readonly resume: (handle: VmHandle) => Promise<void>; // wake: unknown; boot: fail; a no-op when running
  readonly waitForGuest: (handle: VmHandle, expect: GuestExpectation) => Promise<RunningVm>; // wake: rerun; boot: fail
  readonly claimGuest: (handle: VmHandle, identity: Reidentity) => Promise<ReidentifiedGuest>; // vm.claim-wake: rerun by claimId
  readonly pause: (handle: VmHandle) => Promise<void>; // rerun
  readonly writeMemory: (handle: VmHandle, impId: string) => Promise<string>; // fail; undo drops the artifact
  readonly stop: (handle: VmHandle, options: { readonly isGraceful: boolean }) => Promise<void>; // rerun
}

type VmPhase = 'gone' | 'launched' | 'loaded' | 'running' | 'paused' | 'unresponsive';
```

```ts
// vm/backends. What one hypervisor does. Jail, uffd, cgroups and Firecracker's state names stay
// inside backends/firecracker; the imp-vz protocol stays inside backends/vz.
interface VmBackend {
  readonly traits: VmmTraits;
  readonly readHostIdentity: () => MemoryIdentity; // the host half
  readonly findIncompatibility: (
    memory: MemoryIdentity,
    host: MemoryIdentity,
  ) => UnusableMemory | null;
  readonly buildBootArgs: (spec: VmSpec, link: GuestLink) => string;
  readonly launch: (plan: LaunchPlan) => Promise<ProcessGroup>; // writes the group record before it spawns
  readonly configureBoot: (group: ProcessGroup, spec: VmSpec) => Promise<void>;
  readonly loadMemory: (
    group: ProcessGroup,
    files: MemoryFiles,
    attachment: NetAttachment,
  ) => Promise<void>;
  readonly resume: (group: ProcessGroup) => Promise<void>; // firecracker seals the jail first
  readonly pause: (group: ProcessGroup) => Promise<void>;
  readonly writeMemory: (
    group: ProcessGroup,
    files: MemoryFiles,
    mode: 'full' | 'diff',
  ) => Promise<void>;
  readonly stop: (
    group: ProcessGroup,
    options: { readonly isGraceful: boolean },
  ) => Promise<boolean>; // false: a process survived
  readonly readPhase: (group: ProcessGroup) => Promise<VmPhase>;
  readonly listGroups: () => readonly ProcessGroup[]; // owner proved
  readonly dialAgent: (group: ProcessGroup) => AgentDial;
  readonly hotplug: ((group: ProcessGroup, mib: number) => Promise<void>) | null;
}

// Facts with no method behind them. A feature with methods, such as hotplug, is a null field
// instead of a trait.
interface VmmTraits {
  readonly vmm: Vmm;
  readonly hasDiffMemory: boolean;
  readonly hasHugePages: boolean;
  readonly hasJail: boolean;
  readonly isRestoreStrict: boolean; // vz: an incompatible config fails the restore outright
}

// The backend's record of a VM's processes, in imps/<impId>/run/group.json. Never leaves vm/.
// firecracker: { impId, vmId, jailUid, vmm: { pid, startTicks }, jailer, pageHandler, apiSocket }
// vz: { impId, vmId, controlSocket, helper: { pid, pidVersion } | null, guest: { pid, pidVersion } | null } // imp-vz fills both
type ProcessGroup = JsonValue & { readonly impId: string; readonly vmId: string };

// What a restore must match, stored as the memory artifact's meta. A memory file written before
// this change reads as vmm 'firecracker', arch 'x86_64' and cpuTemplate 'none'.
interface MemoryIdentity {
  readonly vmm: Vmm;
  readonly arch: 'x86_64' | 'arm64';
  readonly vmmVersion: string; // was firecrackerVersion
  readonly formatVersion: string; // Firecracker snapshot version; vz: the save file's version
  readonly hostBuild: string; // the Linux release; vz: the macOS build and the Mac's hardware UUID, since a save restores only on its own Mac
  readonly cpuTemplate: string; // a Firecracker CPU template or custom template hash; vz: 'host'
  readonly cpu: { readonly model: string; readonly flags: string };
  readonly guestKernel: string;
  readonly systemDrive: string; // the drive's hash
  readonly systemDrivePath: string; // the drive the guest booted with
  readonly agentVersion: string;
  readonly pages: 'host' | 'huge' | 'transparent';
}
```

The agent protocol gains one request,
`Reidentify { claimId, hostname, machineId, resetHostKeys, seed }`, and answers it with
`Reidentified { bootId }`. The agent refuses a bad request with `BAD_REQUEST` before it changes
anything. A request is bad when its `claimId` is empty, its `hostname` is empty, over 64 bytes or
holds a space, a control character or a byte that is not UTF-8 (the boot path takes the other names,
such as `node_1` and `web-förk`), its `machineId` is not 32 lower-case hex digits, or its `seed` is
under 32 bytes. After that it does the steps below in order, so a repeat after a failure is safe.

1. It ends every named session and every exec of the old boot, and closes the reverse-forward
   listeners, as a guest that lost its host would. A command that ignores the hangup gets a kill
   after two seconds, and the agent goes on only once every one of them has exited. A command whose
   host stream closed first and that ignored the hangup still counts: the agent tracks it until it
   exits. A session, exec or listener that a request is starting when this step begins is ended too,
   and a request that starts one after that waits until the agent has published the new boot ID in
   step 7, so no session of the new boot carries the old one.
2. It destroys every established inet TCP socket, IPv4 and IPv6, with `SOCK_DESTROY` over
   `NETLINK_SOCK_DIAG`, in its own network namespace and in every other one that a process of the
   guest holds, so a connection from a Docker container in the guest fails at once too. Listening
   sockets stay. The agent logs and skips a namespace that no process of it lets the agent enter. A
   failed read of `/proc`, or a dump that ends with an error, fails the step.
3. It reseeds the entropy pool from `seed`, as a claim does.
4. It sets the hostname in the kernel, in `/etc/hostname` and in `/etc/hosts`, as boot does.
5. It writes `machineId` to the files boot writes.
6. When `resetHostKeys` is set, it makes new SSH host keys as boot's identity reset does. It then
   restarts each service of the guest's `services.d` named `ssh` or `sshd` that is running, as the
   last step before the new boot ID. A failed restart is logged and doesn't stop the new identity.
   An sshd under another name, or started any other way, serves its old host keys until it restarts.
   The shipped images run no sshd.
7. It draws a new boot ID and reports it from then on, in the ping, in session info, in output and
   in the `NO_SESSION` data, because the kernel's `boot_id` can't change in a running guest.

The agent keeps only the last `claimId` with its answer, in memory, which is where a fork's identity
lives. The same `claimId` as the last one returns that answer and changes nothing. Any other
`claimId` runs every step again, a fork of a fork included, and so does an earlier `claimId` after a
later one: claims A, B, then A run the steps three times and answer three boot IDs. A request that
fails records nothing and answers `INTERNAL`, so the caller sends it again. The agent runs one
`Reidentify` at a time, and a `ping` during one reports the old boot ID. A parked boot template
answers `UNKNOWN_OP`, as it does to every request but `ping` and `claim`.

The agent caches no identity token and no broker credential, because impd mints both and keys them
by lease. `Reidentify` has none to drop: a token already in the guest lives out its lifetime, and
the source's broker state fails in the fork because its lease differs.

## Constraints

### One restore path

- A wake, a boot template restore, a pool claim and a fork restore all run the same steps: `launch`,
  `loadMemory`, `resume` and `waitForGuest`, then `claimGuest` when the restore takes a new
  identity. With a claim, `waitForGuest` does not commit the row. A `reidentify` claim's
  `claimGuest` commits it. A `template` claim's `claimGuest` commits none, and the caller of
  `wakeVm` writes the imp's boot record.
- `bootVm`, `wakeVm` and `sleepVm` each run their `VmSteps` in a fixed order. No code outside
  `vm/runtime` calls the backend.
- A restore that takes a new identity gets a lease in `claiming`, which admits only the agent's
  vsock. A wake with a `claim` runs as the operation `vm.claim-wake`, and a wake with none runs as
  `vm.wake`. `claimGuest` sends the agent's `Reidentify` and pings, and the operation checks that
  the boot ID changed from the one `waitForGuest` saw. It then opens the lease, and only then
  commits the imp row to running, and records the new boot ID in the same transaction. An agent that
  predates `Reidentify` or answers it with an unknown op, an answer with no boot ID, or a boot ID
  that did not change, fails the claim as `wrong-guest` with the lease still `claiming`, and the
  wake falls back as any failed wake does. A claim that fails after it opened the lease shuts it
  again in its undo, and a lease that a release took mid-claim is a lost lease, which boots nothing
  fresh. The memory is spent, because `resume` has started. Broker credentials in the guest's memory
  name the source lease, so they fail.
- A boot template restore runs as the operation `vm.template-restore`, with the same five steps as
  the claim wake and the code that they share. Only `waitForGuest` and `claimGuest` branch on the
  claim's `kind`. Each step fails at a restart, `launch` too, because a parked agent takes its claim
  once and nobody commits a restore that a restart cut. `launch` also fails when no disk is pending
  for the imp, so a recovery that finds the operation queued starts no VM. `waitForGuest` waits for
  the parked agent and sends it no version request and no `resumed`. A `template` claim's
  `claimGuest` waits for the imp's disk, moves the guest's root drive to it, sends `claim`, writes
  its undo and opens the lease as the claim answers, then waits for the claimed agent. A
  `reidentify` claim's `claimGuest` is the claim wake's, and commits the imp row. A template restore
  writes no row, so the caller of `wakeVm` does. A restore that succeeded before its row committed
  is a cold boot that no row names, and a restart stops it. A template restore has no memory to
  check, so it skips the compatibility, agent version and `reidentify` checks. It needs namespaces,
  because it runs in the guest's namespace on a `claiming` lease.
- When a template restore's `operations.run` throws, or the read of the finished operation or of its
  result does, `makeWakeVm` shuts the lease that the claim opened, stops the restored VM, and throws
  the error. The caller boots no kernel after that error. A VM that does not stop fails the restore
  as the survivor, whether or not the lease closed. Otherwise a lease that does not close fails the
  restore with both errors, and the imp's next setup closes that lease. `startColdVm` lets go of the
  imp's hold on the template after every failed restore except a survivor, which keeps the hold
  until the stop that ends it.
- `makeWakeVm` refuses a claim over a lease that is not `claiming`, and a wake with no claim over a
  `claiming` lease, before it queues any operation.
- `stopVm` stops the whole process group and removes its jail: VMM, jailer and page handler on
  Firecracker, the helper on vz. When the backend's `stop` returns `false`, `stopVm` throws
  `VmSurvivedError`.

### Wake fallback

- `wakeVm` with `onUnusableMemory: 'boot'` boots fresh from disk for every `UnusableMemory` code and
  returns `booted` with the `Fallback`. With `'fail'`, it throws `UnusableMemoryError` and boots
  nothing.
- Before the `resume` step calls the backend, impd records in the durable step table that the step
  started, and in the same transaction drops the imp's `sleep` tag from that memory. The wake's
  `imp:` holder keeps the artifact until the next sleep commits. impd keeps the memory only when
  `resume` never started. Once `resume` has started, the guest may have written its disk, so impd
  never resumes that imp's sleep memory again, even when the VM is `gone` by the time impd looks. A
  boot template's memory stays usable, because each restore from it gets a disk of its own.
- A VM that won't stop is never a fallback. Its error goes to the caller, and the imp goes to
  `error`, because the group may still hold the disk.
- impd writes the `Fallback` into the `booted` event that ends the wake and into the imp's status,
  and `explain` shows it.
- `wakeVm` never boots fresh in any other case.
- `findIncompatibility` never compares `guestKernel`, because the kernel lives in the memory image.
  It skips `systemDrive` when the drive at `systemDrivePath` still exists, and the wake reopens that
  drive, as a Linux wake does today.

### Memory forks

- `forks.forkVm` runs the durable operation `vm.fork-memory` on a running source: `checkMemory`,
  `copyMemoryBase`, `pause`, `writeMemory`, `cloneDisk`, `resume` and `commit`. It writes a snapshot
  of the source's memory into a `sleep` artifact of the new imp, clones the source's disk for it,
  and resumes the source. The new imp's `creating` row becomes `sleeping` in the `commit` step's
  transaction. `commitStaged` runs in a transaction of its own, so a restart after it replays the
  step, and the replay finds the artifact and goes on.
- impd refuses a memory fork before it changes anything when the source is not `running`
  (`INVALID_STATE`), when its lease is not an open namespace lease on the shared guest link
  (`PRECONDITION_FAILED`), when its agent predates `reidentify` (`AGENT_OUTDATED`), or when the disk
  has no room for the memory file (`DISK_FULL`).
- A snapshot clears Firecracker's dirty page log, even when it succeeds, so a source that tracks
  dirty pages gets the `mem.base-lost` marker before `writeMemory` runs, and impd never clears it:
  the next snapshot of that source, a second fork or its sleep, is a full one. A source on 2 MiB
  pages tracks none and takes a diff.
- A snapshot sends the guest a vsock transport reset. The source loses its exec streams, sessions
  and reverse forwards, as it does on a sleep. Firecracker resets only the guest's side of each
  connection, so impd closes the host's side of every agent connection it holds to the source, and
  drops its cached inner agent. Its TCP connections survive, because the guest never stops running.
- The fork's artifact meta carries `fork: { machineId, sourceDiskPath }`. The memory names the
  source's disk, so the first wake of the fork holds an empty file at that path in the jail, sends
  `vsock_override` with the load so the guest talks on the fork's own socket, and patches the rootfs
  drive to the fork's own disk before it resumes. The wake is a claim wake on a `claiming` lease,
  with the imp's name as the hostname and a new machine ID and host keys. Every later wake is a
  plain wake.
- A first wake on a host whose jail or namespaces are off boots fresh and never loads the memory.
  The launch step checks the jail and the namespace again, and the load checks that the launched
  VM's group record names a jail, never the current setting. A wake that a restart resumed under new
  settings fails before it loads the memory.
- The fork reserves disk room for the memory file until the snapshot is written, and the new imp
  owns the artifact for its disk usage, because it holds the artifact's `sleep` tag.
- A fork that fails after the snapshot resumes the source and closes its agent connections. A source
  that Firecracker refuses to resume twice is stopped, and its imp stops, or goes to `error` with
  the VM's ID when the VM will not die.
- A fork whose undo fails after a restart, such as one that cannot remove the new disk, stays open
  with its `creating` row and files, and the next restart's recovery retries the undo. Its source
  goes to `error` only when its VM is not running; a source that runs keeps running.
- The claim step of the fork's first wake commits the running row and clears the imp's pending
  identity reset in one transaction, so a restart after it never resets the identity a second time.
- The fork's `creating` row carries a memory fork flag until the `commit` step makes it `sleeping`.
  A restart that finds the flag on a `creating` row with no open fork operation removes the row, its
  slot and its files, so a death before the operation queued leaves no imp that holds the name.
- A warm move of a fork whose first wake has not run is refused; `impz move --stop` moves it cold.
- A wake whose lease is lost after its `resume` started ends the imp `stopped` with the cause
  `wake_fallback`, and drops the memory, because a guest ran from it.

### Memory

- `sleepVm` writes a new sleep artifact through the [artifact service](./artifacts.md) and moves the
  imp's `sleep` tag to it.
- Firecracker maps the memory file private, so a running guest never writes to it.

### Handles and adopt

- The imps table gains `vm_id`, and `update-imp-state` compares `{ state, vmId }` where it compares
  `{ state, pid }` today. The `pid` column goes at the end of part 1.
- The backend writes the group record into the imp's run directory before it spawns a process. An
  imp has at most one group, and its jail and jail uid stay per imp.
- `adoptVms` lists every imp's run directory, so it finds a VM whose imp row never committed. It
  proves each group's owner from its record: Firecracker's by the jail uid, as `isImpVm` does today,
  and `vz`'s by the helper's pid and pid version.
- After an impd restart, an operation cut during `launch` or `loadMemory` resolves through
  `inspect`: `gone` reruns the step, `launched` reruns `loadMemory`, `loaded` or `paused` goes on to
  `resume`, and `unresponsive` stops the group and then counts as `gone`.
- The startup reconcile stops every group whose `vmId` no imp row and no running operation holds.
- A VM that an older impd started has a pid file and no record. The first start of the new impd
  writes a record with a new `vmId`, then writes that `vmId` into the imp row. A second start finds
  the record and reuses its `vmId`.

### Outside `vm/`

- No code outside `vm/` holds a pid, an API socket, a vsock path or a jail path. `ImpPaths` keeps
  the disk and snapshot paths, and the rest move inside `vm/`.
- SSH agent forwarding keys a boot on `vmId`, in place of a pid. The broker's per-guest state keys
  on `leaseId`, as [identity](./identity.md#guest-attribution) says.
- Code outside `vm/` logs the `vmId`; only `vm/` logs pids.
- Every host reading outside `vm/` goes through `HostResources`, which takes a `VmHandle`. Its
  definition and its readers are in [macOS: host resources](./macos/host-resources.md).
- The move status schema keeps sending `firecrackerVersion` until the next major version, and
  `OutdatedPart`'s `'firecracker'` value stands for `vmmVersion`.

## Parts

1. **Handles and host readings.** `VmHandle`, `vm_id`, the group record, `adoptVms`,
   `HostResources`, and today's Firecracker code moved into `backends/firecracker`. `bootVm`,
   `wakeVm` and `sleepVm` take today's `VmPlan` and `WakePlan` without paths, jail, cgroup or
   binaries, plus the slot number. `wakeVm` returns a `RunningVm`, `sleepVm` keeps its target
   `SnapshotPaths`, and the cold-boot fallback stays where it is. The schema changes, and the
   behaviour doesn't.
2. **Durable lifecycle.** Boot, wake and sleep become durable operations over `VmSteps`, and adopt
   runs through the step table. This part changes behaviour: it adds `MemoryIdentity`, read from
   today's snapshot metadata, the `Fallback` and the kept-memory rule.
3. **Memory as artifacts.** Once the artifact service exists, `sleepVm` returns an artifact, and
   `MemoryIdentity` moves into the memory artifact's meta, in place of today's snapshot metadata and
   `firecrackerVersion`.
4. **New identities.** Once the [guest network](./guest-network.md) exists, `bootVm` and `wakeVm`
   take a lease and read it again by its ID in each step ([Builder decides](#builder-decides)), and
   `claimGuest` runs in `vm.claim-wake`; forks and pools use it.

Today's `VmRunner` calls from outside `vm/` move as follows.

| `VmRunner` call today                                                                       | In part 1                                     |
| ------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `startVm`, `wakeVm`, `sleepVm`                                                              | `bootVm`, `wakeVm`, `sleepVm`                 |
| `stopVm`, `releaseVm`, `removeJail`                                                         | `stopVm`                                      |
| `probeVmAlive`, `readPid`, `readVmOwner`                                                    | `probeVm`                                     |
| `probeAgentReady`, `readGuestUptimeMs`, `growDrive`                                         | `probeAgent`, `readGuestUptimeMs`, `growDisk` |
| `listVms`, `readVmState`, `resumeVm`, `finishWake`, `watchUffdHandler`, `removeOrphanJails` | inside `adoptVms`                             |
| `createTemplateVm`                                                                          | `templates`                                   |
| `readGuestMemory`, `requestPluggedMib`                                                      | `hotplug`                                     |

## Decisions

- **A runtime over adapters, not one runner per hypervisor.** The fallback, adopt and the durable
  steps are written once, and a third hypervisor is one folder.
- **A missing feature is a `null` field.** A caller must check for `null` before it calls hotplug,
  templates or forks.
- **Memory snapshots are artifacts.** The [artifact service](./artifacts.md) owns their rows,
  references and removal.
- **No run record.** impd reads which step ran from the durable operation's step table, and where
  the VM is from `inspect`.
- **A memory fork needs a jail, namespaces and the `IMP_MEMORY_FORKS` setting, which is on by
  default.** With any of them off, `VmRuntime.forks` is `null` and `imps.fork` with `memory: true`
  fails with `PRECONDITION_FAILED`. The end-to-end journey `memory-forks` settled the claim: a TCP
  listener in the fork accepts a new connection, and a connection open across the fork fails at
  once.

## Builder decides

- The names and layout inside `vm/runtime`, `vm/backends/firecracker` and `vm/backends/vz`, and
  their place in the `daemon-vm-folder-*` order: backends below runtime. Today's `vm/vmm` becomes
  `backends/firecracker`. `memory`, `sleep`, `templates`, `watchdog`, `agent-client` and
  `guest-channels` stay and call the runtime. `files`, `storage`, `imps-contract` and `vm-config.ts`
  don't change.
- How `VmSpec` is built from an imp row. `VmSpec` stays a sketch: the code keeps the plan types
  `BootPlan` and `WakeRequest` with their names, and `bootVm(plan, lease)` and
  `WakeRequest.setUpLease` carry the lease as the sketches above show, the wake's by a callback.
  `sleepVm` takes no lease, because a sleep attaches nothing.
- **The lease says which NIC a VM gets.** The params of a boot and of a wake carry `leaseId`, and
  each step that needs the NIC reads the lease row by that ID and takes the tap, the namespace and
  the link from it. The step fails, and the operation undoes as it does for any failed step, when
  the lease is gone, is `retiring`, or has another `impId` or `slot` than the params. So a restart
  never attaches a VM to a lease that another imp took. Params stored before `leaseId` existed read
  the lease by slot and imp ID. The caller sets the lease up before it calls `bootVm`, and a wake
  asks for it through `setUpLease` once it is admitted, so a wake that boots fresh at once sets
  nothing up twice. A step reads a lease and never sets one up. The resume step reads the lease
  again before it takes the `sleep` tag off the memory, so a wake that a restart cut after its load
  never resumes a guest whose lease went. A read of the lease that fails counts as a lost lease.
  With namespaces off, impd's start makes the host tap of each cut wake again before any operation
  resumes. A boot takes the lease its setup ends with, and the fallback boot of a wake runs that
  setup too, so it never reuses the lease the wake was given.
- **A step that fails on its lease is not unusable memory.** The wake then fails and boots nothing
  fresh, even with `onUnusableMemory: 'boot'`. It keeps its `sleep` tag and its memory only when
  `resume` never started.
- Whether `@impz/testing` keeps its pid-based stand-ins behind its current API, or takes a major
  version.

## Out of scope

- The `vz` backend itself: [macOS: the vz runner](./macos/vz-runner.md).
- Pools of ready VMs. A pool takes a boot template or a fork, restores it into a `claiming` lease,
  and hands it over with `claimGuest`. It needs no new backend call.

## Code placement

```text
packages/daemon/src/vm/
  runtime/     VmRuntime, VmSteps, wake fallback, adopt
  backends/    VmBackend; firecracker/ (jailer, uffd, cgroups, client) and vz/ (helper client)
  host/        HostResources: Linux and macOS readers
```

## Chaos and explain

- Run a kill round before and after the commit of every `VmSteps` call. After each restart, every
  imp has exactly one process group or none, and no memory artifact that a guest resumed from still
  holds a `sleep` tag.
- Run a chaos case that kills impd after `launch` spawns and before the imp row commits. After the
  restart, `adoptVms` finds the group, and the reconcile stops it.
- `explain` shows the last boot's cause and, for a fallback, its `UnusableMemory` code. It also
  names a restore that took a new identity: a fork's first wake and a boot template's restore carry
  `restoredFrom` (`fork` or `template`) in the detail of their event.

## Open questions

- **Does a Firecracker CPU template change a restore's speed on a production host?** Run a bench
  with and without the template to settle it. Until then, `cpuTemplate` is recorded and compared,
  and the default stays `none`.
