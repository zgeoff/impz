# What the core asks of its drivers

A driver makes one outside system do what the core has decided: start this process, clone that disk.
This page settles what the four interfaces between the core and its drivers ask, and what a driver
must never decide. The types are in the contract:
[`VmDriver`](../../../services/daemon/src/core/drivers/vm/types.ts),
[`DiskDriver`](../../../services/daemon/src/core/drivers/disk/types.ts),
[`NetworkDriver`](../../../services/daemon/src/core/drivers/network/types.ts) and
[`HostDriver`](../../../services/daemon/src/core/drivers/host/types.ts).

The core holds the order of the steps, the recovery and every rule about an imp, so a second kind of
VM or disk needs only calls of its own.

| Driver          | On Linux                     | On macOS                                   |
| --------------- | ---------------------------- | ------------------------------------------ |
| `VmDriver`      | Firecracker                  | Virtualization.framework, through a helper |
| `DiskDriver`    | XFS, ZFS                     | APFS                                       |
| `NetworkDriver` | a tap in a network namespace | `imp-net`                                  |
| `HostDriver`    | `/proc`, cgroups             | the helper's readings                      |

macOS needs a fifth driver, for enforcing egress. It belongs to the
[network policy](../services/network-policy.md) service, since the core never knows a policy.

## One start, as the drivers see it

```ts
const lease = leases.record(imp.id, imp.slot, notes.guestLink);
await network.setUp(lease, 'shut');
const plan = {
  ...placement, // the imp, its slot, vCPU share, memory and jail user
  vmId,
  readOnlyFiles: [notes.systemDrivePath],
  memory: { vmstate, memFile },
  fork: { sourceDiskPath: notes.diskPath }, // memory that another imp wrote
  hugePages: null,
  template: null,
};
await vm.wakes.launch(plan, lease);
await vm.wakes.loadMemory(plan, lease);
await vm.wakes.resume(plan);
vm.wakes.applyLimit(plan); // the launch lifted the CPU limit for the load
await vm.wakes.waitForGuest(plan); // { bootId: '0f3c…', agentVersion: '9.0.0', … }
await vm.wakes.claimGuest(plan, { claimId, hostname: 'web-2', machineId, … });
await network.openLease(lease);
```

The core records the lease before the work is stored. The rest runs inside the steps of a stored
operation: [an imp's life](./life.md#the-kinds-of-work) says in which step, what each one undoes,
and what happens after a kill.

## What a driver never does

- It never reads or writes impd's database. It is told the names it needs, such as `LiveNames`.
- It never takes a turn, asks for memory, checks a caller or calls a feature.
- It never starts, retries or replaces a VM by itself. It may kill a VM that can't go on, such as
  one whose page handler died. The core finds it `gone` and decides what that means.
- It never picks another way without saying so. When a disk can't be cloned, the call fails. It
  never copies instead.
- It gives `null` for what it can't do, and the caller must check. `hotplug`, `templates`,
  `streams`, `measureUse`, `readPoolMib` and `capPoolMib` may be `null`.

## Every call may come twice

impd can die between a driver's work and the commit that records it. So for each call:

- it names its target by an ID that is never used twice: a VM ID, a lease ID, a `WorkID`, a
  `FilesID`;
- a second call with the same IDs finds the result of the first and succeeds, except for the two
  calls for [templates](#the-vm-driver);
- an error says that the outcome is unknown, unless the interface has a value for it;
- it ends. Each driver sets a limit for each call, and the core sets none on top. `waitForGuest` has
  15 s, a graceful stop 10 s, and a write of memory 120 s.

The core sends each of the two calls for templates once for a VM, and so does the suite of driver
tests.

## The VM driver

- The calls sit in three groups, `boots`, `wakes` and `sleeps`, one for each kind of work that runs
  on a VM. The core hands each kind of work only its own group.
- Each call is passed its plan, and the driver keeps no plan between two calls. After a restart, the
  step that goes on runs in an impd that didn't launch the VM, and it has the plan in its stored
  parameters. The driver looks nothing up. The core reads the notes of the saved memory, and puts
  what the driver needs of them in the plan.
- `launch` writes a record that names the VM and its imp before it starts a process. The record is
  the last thing that goes, so a cut launch and a cut stop are both found again. `records` reads
  what a record says, stops the VM that it names, and removes it.
- `adoptVms` finds every VM that an earlier impd left, from those records and from the processes
  that run, even when no row names them. It resumes nothing. A VM that doesn't answer has the phase
  `unresponsive`, unless its record shows that it was paused. A process that it can't match to an
  imp stays out. A failed scan throws.
- Give an unrecorded process a temporary VM ID that the host driver can measure. On adoption, return
  `previousVMID` with the adopted VM only when the PID and start time prove the same process changed
  IDs. A socket alone cannot join two records. Keep distinct sightings separate until verified.
- `inspect` tells `loaded` from `paused`: the first has never run since its memory was read.
- `resume` starts a VM that is launched, loaded or paused, and does nothing to one that runs. For
  the memory of a fork, which names its parent's disk, it attaches the imp's own disk first. When
  the VM hasn't run since its launch or its load, the driver also takes back everything that the VM
  could have written on the host, and refuses when it finds something planted.
- A stop throws `VmSurvivedError` when a process won't die. **Nothing may boot on that disk.** The
  record and the charge stay, and each later stop tries again.
- `createMemoryFiles` says whether the next snapshot can be a diff on the memory that the guest woke
  from. The core copies that memory, and `useMemoryBase` then makes the snapshot a diff. Until that
  call it is a full one, so a restart that cuts the copy leaves no diff on half a file.
- `claimGuest` may come again with the same `claimId`, and the guest gives its first answer.
- `dialAgent` reaches the guest's agent, with one connection for one request. The core freezes and
  thaws a guest through it: a freeze ends by itself after 10 s, and a thaw always succeeds and says
  whether the freeze had held.
- `setupCgroup` makes the cgroup of an imp's next launch, or of a VM that sleeps. A wake calls it
  before it asks for memory, so a wake that can have no cgroup is refused before other imps sleep
  for it. The driver keeps the cgroup until a launch takes it or the core calls `forgetCgroup`.
- `hotplug` sets a guest's memory while it runs, and reads what the guest has and could spare.

**What stays inside the Firecracker driver:** jails and their users, the page handler and its watch,
the wrapper that lets the kernel merge equal pages, placing the process in its cgroup, and reading
memory ahead of the next wake. The driver reads the records that older releases left, such as a PID
file with no record of the VM's process.

**The core keeps the boot templates.** It decides when to build one, asks for its memory in the
background, and holds its files. `listMemoryVMs` gives the VM of a build with no imp. Through
`VmDriver.templates`, the driver builds one in a single call, with a link and an empty disk of its
own, and gives a waiting guest its disk and its identity. The guest booted with another link, so
`claim` takes the imp's network settings too. Neither call may come twice, because a second `build`
would write over the files of the first, and a guest takes one `claim`. When one was cut, the core
stops that VM, and the work that asked decides what comes next. When the
[VM won't die](./life.md#the-kinds-of-work), nothing takes its place.

## The disk driver

[Saved files](./files-and-checkpoints.md) says when a stage is made, committed or cleared.

- `sweep` lists the storage, then calls `readLive` once, then removes.
- `openStage` gets the imp whose VM writes there, since a jailed VM reaches only its own imp's
  folder.
- `streams` is ZFS's own form for sending whole files.
  [Saved files](./files-and-checkpoints.md#sending-files-to-another-host) says when it is used.
- `start` refuses a data folder that another kind of driver wrote, or a system that can't clone.
- `captureDisk` never waits for a sweep, a removal or a swap: the guest is frozen meanwhile. On ZFS
  it has a lane of its own.
- `swapDisk` is the one call whose failure can leave no disk in place. XFS renames once, so its disk
  is the old or the new one. ZFS renames twice.

| ZFS finds                                                       | `swapDisk` does                    | Answer                        |
| --------------------------------------------------------------- | ---------------------------------- | ----------------------------- |
| the old disk in place, and the stage                            | both renames                       | `swapped`                     |
| no disk in place, and the stage                                 | the second rename                  | `swapped`                     |
| the disk with the stage's mark in place, and no stage           | nothing: it was swapped before     | `swapped`                     |
| another disk in place, and no stage                             | nothing: the stage was lost        | `unchanged`                   |
| no disk in place, and no stage                                  | nothing                            | `unsettled`                   |
| the old disk in place, and a rename that failed before it moved | nothing                            | `unchanged`                   |
| no disk in place, and a rename that fails                       | puts the old disk back when it can | `unchanged`, else `unsettled` |

- `stageDisk` answers with a mark: the file's inode number on XFS, and the dataset's `guid` on ZFS.
  A rename keeps it. The core stores it with the end of the step, and passes it to `swapDisk`. So a
  stage that got lost is never taken for a swap that was done.
- The file in a stage gets the name that an imp's disk has, whatever it is called in the saved
  files. Files that another host made may use another name.
- The old disk is removed only after the swap is recorded, by `dropStage`. Until then it lies under
  a name with the `WorkID`, and `start` leaves it alone while that work is open.
- After `unsettled` the imp stays held and has no VM. Each later call reads the table again.
- `markMemoryUsed` puts a file beside saved memory before a guest runs from it, `isMemoryUsed` looks
  for it, and `clearMemoryMark` removes it for a guest that never ran.
  [Life](./life.md#the-kinds-of-work) says why.
- `readDiskBytes` answers `null` for a disk that is missing.
- `openFiles` gives paths that can't be written. With a `folder`, the paths are the same at each
  call.

## The network driver

- The core keeps each lease in its table `slot_leases`. It stores the one that `buildLease` gives
  before any `beforeStart`, so the firewall knows the address first. The lease is shut when the
  guest's memory came from another imp or a boot template. Any other is open at once: no guest runs
  on it yet, and to open it later costs each wake a call to the host's firewall.
- Pass the attachment, guest link, device owner and running state with each lease. For removal, hold
  the slot lock and pass the current row with the requested lease ID, imp ID and slot. Remove the
  device only when all three match and the lease is leaving.
- `setUp` makes the device, and never touches another imp's. With `'shut'`, the guest can send
  nothing.
- `guestLink` is the guest's end of the link, from the notes of saved memory. A cold boot passes
  `null`.
- The core calls `openLease` and then stores `open`. It stores `shut` and then calls `shutLease`. So
  a kill between the two leaves the guest shut.
- An imp keeps its lease while it sleeps, while it is stopped, and when its start is refused.
  `removeDevice` comes after the VM is gone. The core stores `leaving` before it calls
  `removeDevice`. It deletes the row, and the slot is free, only when every feature's
  `afterSlotFreed` has returned. Each start of impd asks that hook again for every `leaving` row.
- `Imps.findLease` answers from the core's memory: by address only for an open lease, by imp for
  any.
- `restoreAll` gets the saved leases at start, before any cut wake goes on. It may be repeated.

## The host driver

- It reads and limits. [Host memory](./host-memory.md) decides.
- A reading belongs to a VM ID. When that VM is gone, or its process now belongs to another one, the
  answer is `null`.
- `readVmMemory` is `cheap` for a tick. `exact` leaves out the pages that VMs share, and costs more.
- For `setLimits` and `capPoolMib`, check the expected VM ID and keep ownership exclusive through
  the write. Before launch, the reserved cgroup must belong to that start alone. Never change a
  shared limit for one VM. Raise a limit before growth and lower it only after shrinkage settles.
- A start that requires a limit fails if the write fails. For an optional pool cap, `capPoolMib`
  returns `false` if it cannot enforce the cap. Admission must then fit the
  [full pool charge](../../architecture/guests/memory.md#the-cap-on-pool-pages). Passing `null`
  lifts only that VM's cap.
- `readBootID` gives another ID after each boot of the host.
- `readKernelFault` answers from memory at once, because the core asks it inside a commit. The
  driver looks at the kernel's log every 5 s, since the owner of a killed thread can be found only
  while its VM lives. It names those VMs, or says `unknown`.
- `readOomKills` counts since the VM started. The core stores the count before a snapshot, so a kill
  that came during a restart can still be told.

## Where the types live

`VmDriver`, `DiskDriver`, `NetworkDriver`, `HostDriver` and their values are declared in the core,
which owns them, and each driver implements one. Only impd's composition root imports a driver. An
import check enforces both rules, and a test plants a forbidden import.

## When something arrives in the middle

| Event                       | What the driver leaves                                                                   |
| --------------------------- | ---------------------------------------------------------------------------------------- |
| impd is killed              | VMs, page handlers and network devices go on. The next impd finds them by their records. |
| host reboot                 | no VM and no device. Disks and stages are there, and `start` mounts them.                |
| a guest or its process dies | `inspect` says `gone`. Nothing is restarted.                                             |
| a driver call never ends    | its own limit ends it with an error, and the stored step asks `inspect` or runs again    |
| destroy during a start      | the core waits for the turn. The driver sees only `stop`.                                |
| the disk is full            | the call fails, and the stage goes                                                       |
| an upgrade                  | no VM, since each imp was put to sleep first. Disks and saved memory are there.          |

## What stays as it is, and what changes

| Behaviour                                             | Here                                                                     | Test                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Nothing boots beside a VM that won't die              | kept                                                                     | the runtime's survivor tests, run against the answer `survived`  |
| A restored disk is staged before the guest stops      | kept                                                                     | `it restores the bytes of an older checkpoint over later writes` |
| A ZFS restore cut by a crash is finished at start     | changed: the stored work finishes it, and `start` leaves its stage alone | `it finishes at the next start a restore that a crash cut short` |
| A capture never waits for a removal                   | kept                                                                     | the ZFS driver's test of its two lanes                           |
| The VM layer writes an imp's state for sleep and wake | dropped: the core writes it                                              | the builder moves those tests to the core                        |
| The VM layer calls back into the imps                 | dropped: a driver has no callback                                        | the import check                                                 |

## Designer's calls and assumptions

- Templates get calls on `VmDriver`, and not a driver of their own, since a template is a VM. The
  alternative hides them in the driver, which would then have to ask for memory and hold files.
- An unknown process is reported and never killed at once. The core knows the rows and decides.
- Assumed: a paused VM on macOS takes a new network attachment. Check it with the release helper
  first. When it fails, a wake there boots cold.

## Builder decides

- how each driver keeps its records, runs its commands and shares code with another
- the limits of calls that this page doesn't name
- whether a driver is one package or a folder

## Open questions

- **Does a CPU template make a restore on Firecracker faster?** Measure restores with and without
  one on a production host. Until then, impd boots with none, and compares `cpuTemplate` when it
  checks saved memory.

## Build steps

1. Move the writes of an imp's state out of the VM layer, and its callbacks with them.
2. Declare the interfaces in the core, and wrap what exists, changing nothing. Both belong to
   [step 7 of the route](../route.md#7-one-writer-of-an-imps-state).
3. Name stages for their work in both disk drivers, and answer `Swap`. Drop the old stage name in
   the [last step](../route.md#18-clear-out).
4. Move the steps of a start, a wake and a sleep from `vm/runtime` to the core.
5. Put the templates behind `VmDriver.templates`. `vm` then holds only the code of these drivers.

## Done when

A ticked line names the test that proves it. A struck line gives the reason. Each path starts in
`services/daemon/src/`, except those in `scripts/`.

- [x] One suite runs against the network driver and its stand-in, and one against the host driver
      and its stand-in, with every call twice and every call after a kill, but for those that the
      struck line below names:
      `it restores isolation and keeps the replacement after a kill %s each device change` in
      `drivers/network/create-linux-network-driver.test.ts`,
      `it restores isolation and keeps the replacement after a kill before each Linux device change`,
      and the same after it, in `drivers/network/create-linux-network-driver.host.test.ts`, and
      `it restores limits and rejects a reused PID after a kill before the stub write`, and the same
      after it and on Linux, in `drivers/host/create-linux-host-driver.test.ts` and
      `drivers/host/create-linux-host-driver.host.test.ts`
- [x] The suite of the VM driver covers `survived`:
      `it retries stop against a surviving process before allowing new disk access` in
      `drivers/vm/create-vm-driver.test.ts`
- [x] One suite runs against the XFS and ZFS drivers and their stand-ins, and makes each call that
      changes a disk or saved files again after a kill. Each row of the ZFS table has a test. The
      suite takes in the removal of a disk, the stage of a sleep, a start and a sweep:
      `it repeats disk removal after a kill and keeps the files it was cloned from on %s`,
      `it finds the files of an open sleep stage again after a kill on %s`,
      `it keeps the disk, the saved files and open work through a start that follows a kill on %s`
      and `it repeats a sweep after a kill and keeps every live name on %s` in
      `drivers/disk/create-disk-driver.test.ts`, and the same on XFS in
      `drivers/disk/create-disk-driver.small-fs.test.ts` and on ZFS in
      `vm/storage/zfs/zfs-backend.test.ts`
- [x] A disk that arrives as a ZFS stream is received again after a kill. Only ZFS has the call, so
      the shared suite leaves it out:
      `#streams.receive takes the whole disk again when impd dies after the first receive` in
      `vm/storage/zfs/zfs-backend.test.ts`
- [x] A boot, a wake and a sleep are killed before and after each commit, in place of a kill in the
      VM suite:
      `it leaves a stopped imp stopped with no VM when impd dies in write $stop $moment of its start, and the next start boots it once`
      in `core/life/start/create-starts.test.ts`,
      `it wakes an imp once, from its memory, when impd dies in write $stop $moment of its wake` in
      `core/life/wake/create-wakes.test.ts` and
      `it leaves the imp $state with $vms VMs when impd dies in write $stop $moment of a sleep with force $force, and its guest lives through the next wake, sleep and wake`
      in `core/life/sleep/create-sleeps.test.ts`
- ~~The suites also make these calls twice and after a kill.~~ Each is struck for its own reason:
  - `buildLease` of the network, `readHeadroomMib` and `readFlag` of the host, and `measureUse`,
    `estimateBytes` and `openSend` of the disk change nothing, so a kill leaves nothing behind.
  - `openFiles` of the disk leaves views, which the next start removes, and a base snapshot that
    belongs to the saved files and that the next call finds again. The removal of the views has a
    test: `#start drops the clones and copies of a backup run a crash cut short` in
    `vm/storage/zfs/zfs-backend.test.ts`.
  - `templates.build` of the VM never [comes twice](#every-call-may-come-twice).
- [x] Nothing boots on the disk of a VM that survived its stop:
      `it retries stop against a surviving process before allowing new disk access` in
      `drivers/vm/create-vm-driver.test.ts` and
      `it leaves an imp in error with its snapshot, and boots nothing cold, when the VM of a failed wake will not die`
      in `imps/imps/imp-vm-ops.test.ts`
- [x] The stage and the old disk of open work stay through a start:
      `#start keeps a partial replacement and the old disk of open work through an orphan sweep` in
      `vm/storage/create-xfs-backend.test.ts` and
      `#start keeps both disks, their descendants and snapshots between the two swap renames` in
      `vm/storage/zfs/zfs-backend.test.ts`
- [x] A VM whose launch was cut before its imp was recorded is listed:
      `it finds a launch cut before any imp row exists and reuses the process` in
      `drivers/vm/create-vm-driver.test.ts`
- [x] A guest stays shut when a kill cuts `openLease` or `shutLease`:
      `it restores isolation and keeps the replacement after a kill %s each device change` in
      `drivers/network/create-linux-network-driver.test.ts`
- [x] A disk is captured while a long removal runs, on XFS and on ZFS:
      `it captures a frozen guest while another removal waits on XFS` in
      `drivers/disk/create-disk-driver.small-fs.test.ts` and
      `it captures a frozen guest while another removal waits on ZFS` in
      `vm/storage/zfs/zfs-backend.test.ts`
- [x] The network and host drivers can't import the database, a feature or the core's inside:
      `it refuses an import of $target from $file` in
      `scripts/src/test-utils/read-import-zone-failures.test.ts`
- [x] The disk and VM drivers can't import them either: `it refuses an import of $target from $file`
      in `scripts/src/test-utils/read-import-zone-failures.test.ts`
- [x] On a host with KVM: Firecracker passes the VM suite:
      `it recovers Firecracker processes when the VM driver dies before or after each call` in
      `services/daemon/e2e/runtime-vm-driver.test.ts`
- [x] On a host with KVM: impd is killed after a real process starts and before the commit that
      records it. After the restart, each imp has at most one VM, and a VM that resumed from its
      saved memory has no sleep tag left:
      `it stops the VM of a create that impd died in, and boots the imp again in one new VM` and
      `it ends a wake that impd died in with one VM, the memory kept and no sleep tag` in
      `services/daemon/e2e/recover-chaos.test.ts`, which runs when a dispatch of the Main workflow
      names `e2e-chaos`
- [x] On a host with KVM: after such a kill, a VM that no imp's row names is stopped:
      `it stops the VM of a create that impd died in, and boots the imp again in one new VM` in
      `services/daemon/e2e/recover-chaos.test.ts`, under the same dispatch
- ~~On a host with KVM: after such a kill, a VM that no row names at all is stopped, or kept with
  its record when it won't die.~~ This is struck because no kill of impd leaves such a VM. The row
  of a boot holds the VM's ID before the process starts. A VM won't die only when the kernel holds
  its process through `SIGKILL`, or when impd can't prove that the process is the VM's, and a test
  could get either only by damaging the host. The stand-ins prove both halves in
  `core/life/match/create-matching.test.ts`:
  `it stops a VM whose ID no imp row and no open operation holds` and
  `it writes the surviving VM into the row of an imp in error after a second restart, so a stop kills it`.
- [x] On a host with a pool, ZFS passes the disk suite: each test whose name ends in `on ZFS` in
      `vm/storage/zfs/zfs-backend.test.ts`, such as
      `it keeps the first disk clone across a kill without sharing later writes on ZFS`
- [x] On a host with a pool, ZFS keeps the old disk when the first rename of a swap fails, and
      renames a disk file that came under another name:
      `it remounts the old disk after the first rename fails on ZFS` and
      `it repeats filename normalization on replay on ZFS` in `vm/storage/zfs/zfs-backend.test.ts`
- [x] The answer is `unchanged` when the stage was lost and the old disk is in place:
      `it leaves the disk unchanged after losing a stage on %s` in
      `drivers/disk/create-disk-driver.test.ts`,
      `it leaves the disk unchanged after losing a stage on XFS` in
      `drivers/disk/create-disk-driver.small-fs.test.ts`, and
      `it leaves the disk unchanged after losing a stage on ZFS` in
      `vm/storage/zfs/zfs-backend.test.ts`
