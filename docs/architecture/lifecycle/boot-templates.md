# Boot templates

A cold boot spends most of its time in the guest kernel's boot before the agent answers. A boot
template skips that: impd boots one guest per shape, parks its agent before it touches any user
disk, and snapshots it. A later cold boot of that shape restores the snapshot while the template is
there, and the agent takes the imp's own values from a `claim`. The cold boot boots the kernel
instead when the imp is elastic, when the template was evicted or turned off after failures, when
the owner turned templates off, or when the host runs without guest namespaces
(`IMP_GUEST_NETNS=false`), because a restore claims inside the guest's namespace. impd logs that
last reason once at start, and `impz explain` gives it as the reason of the boot. A create that
restores a template writes `restoredFrom: 'template'` in the detail of its `booted` event, and
`impz explain` says the last boot restored from a boot template. A boot template is unrelated to a
template image, which is an image made from an imp's disk
([images](../storage/images.md#template-images)).

## The key

A template is reused only where a restore inherits what a cold boot would have, apart from the
kernel state in [accepted risks](#accepted-risks). Its key is a hash of the guest kernel and the
system drive, the Firecracker version and snapshot format, the host kernel, the CPU model and its
flags, the template's kernel command line, the devices, and the vCPU count and memory size, and
whether the guest runs on [huge pages](./huge-pages.md). The image is not in the key, because a
template never opens a user disk.

The key holds no guest address, gateway or MAC. The claim sets them, so a template serves a guest on
any inside link, and a change of link, such as the fixed link of a
[namespace](../network/networking.md#the-inside-link), rebuilds nothing.

An elastic imp never restores a template: its guest needs a hot-plug region from its boot on, and a
template has none ([elastic memory](./elastic-memory.md#limits)). At start, impd removes every
template whose key this host no longer makes, and whatever a build left half done.

## Build

A shape's first cold boot boots the kernel. Its second starts the template's build in the
background, so no create waits for it, and a shape booted once costs nothing. Builds run one at a
time, because they share one tap.

1. The build holds disk room for the whole memory. The governor admits it only into free room, so it
   never sleeps an imp ([the RAM governor](./ram-governor.md#admission)).
2. impd boots a VM with nothing on its command line that names an imp, and a small placeholder disk
   at a path every template shares, since a snapshot records its drive's path.
3. The agent mounts its own filesystems, makes the inner container's cgroup, reads its own binary
   through, and parks. The read leaves the binary's pages in the guest's page cache, so a restored
   guest runs the code it never ran before the snapshot without decompressing it from the system
   drive again. A parked agent answers only `ping` and `claim`, and opens no network socket, so the
   kernel has made no TCP secrets yet.
4. impd waits until the guest is old enough for a fast wake
   ([young guests](./sleep-and-wake.md#young-guests)), pauses it, and writes the snapshot into a
   staging folder. It digs holes in the memory file and makes the folder a `boot-template` artifact,
   with the VM state and the memory as its parts and the shape and the build's ID as its `meta`. The
   artifact carries the tag `boot/<key>` ([artifacts](../storage/artifacts.md)).

A rebuild always writes a new artifact. A restored VM maps the template's memory file privately, so
impd never changes a memory file a VM may have mapped. Each restore holds the artifact for its imp
until the imp's next sleep or stop commits, so a template that impd removes lives on until its last
VM exits.

## Restore

A restore is the durable operation `vm.template-restore`, which runs the steps of a wake
([one restore path](../../design/vm-runtime.md#one-restore-path)). When the shape has a template,
impd takes a `claiming` lease for the imp, so its network admits only the agent's vsock. It starts
Firecracker in the imp's cgroup and jail, loads the template's snapshot paused with the imp's tap
and vsock socket in place of the template's and no dirty tracking, seals the jail and resumes the
VM. A restart fails every step of a restore, so a cut restore is undone and never relaunched. A
template on huge pages loads through a page handler that serves the template's memory file
([huge pages](./huge-pages.md#the-page-handler)). Meanwhile impd readies the imp's disk. Once the
parked agent answers and the disk is ready, impd points the guest's root drive at the imp's disk,
which also tells the guest its new size, and sends `claim`. The lease opens as the claim answers,
and impd waits for the claimed agent.

The claim carries the imp's id, hostname, the addresses, gateway and MAC of its inside link, DNS
servers, the host's clock and a random seed. The agent sets the clock first, so nothing after it
stamps the template's time. It credits the seed to the entropy pool and reseeds the kernel's random
generator at once, sets its MAC, waits for the disk to report the claimed size, and goes on as a
cold boot does, in the same process. It never reads the kernel command line again, since a restored
guest's is the template's.

From there the imp is an ordinary cold-booted imp. When the lease for the template cannot be set up,
impd lets the template go and boots the kernel on a lease of its own. When the load, the resume or
the parked ping fails, impd removes that build of the template and boots the kernel, and a later
cold boot of the shape builds it again. A failure from the claim on is the imp's own, and the
template stays. A VM that survives its undo, or a lease that a release took, boots no kernel. impd
backs off after failed builds and failed restores, and turns off a key that keeps failing until it
restarts. It keeps a small number of templates, and past that it takes the tag off the least
recently restored one. Retention removes the files once no restored imp holds the artifact.

At start, before the storage sweep runs, impd turns each template folder that an older impd left in
`templates/` into a `boot-template` artifact where the folder lies, with no copy, when its
`meta.json` is whole. It removes a folder without one. The sweep then finds a row for every folder
that import kept, so it treats a `templates/` folder with no row as an orphan
([the sweep](../storage/disk-space.md#the-sweep)).

To see what slowed a restore, read its `restored boot template` line in the host's journal. The line
holds impd's steps, then the guest's steps after `; guest`, then the host stall after
`; host stall`. The host stall holds these figures, in milliseconds. impd counts each one from just
before it sets up the imp's network until it writes the line:

- `cpu`, `io` and `memory`: how long at least one task on the host waited for that resource, from
  `/proc/pressure`.
- `steal`: how long the hypervisor under the host ran other work on the host's CPUs, from
  `/proc/stat`. It adds up every CPU, so it can exceed the restore's own time.

On a kernel without pressure-stall information, the host stall holds only `steal`. When impd boots
the kernel in place of a restore, the `booted pid` line it writes to the journal ends with the same
host stall.

## RAM

The governor counts a restored VM as it counts every VM, without its clean file pages. The pages a
guest only reads stay clean pages of the template's memory file, which the host's page cache shares
across every imp restored from it, and a page the guest writes becomes its own anonymous page. So a
restored imp costs less than a cold-booted one at first.

A restore reads its guest's memory from the host's page cache, one page fault at a time, so a
restore after the host reclaimed those pages waits on storage for each one and takes seconds. impd
therefore locks each kept template's data pages in the page cache: once a build finishes, and for
every kept template at start. The build digs holes where the guest's memory was zero, and the lock
skips the holes, so it holds only the pages that a boot left non-zero.

The governor counts locked template pages as used RAM from the moment the lock starts to read them
in, because no sleep frees them. impd keeps the locks to a tenth of the RAM budget, so on a small
host they leave the imps room to boot and grow. It leaves a template unlocked when its lock would
pass that share. impd releases a template's lock when it removes the template, and a lock that
finishes after a rebuild of its template releases itself. A lock that fails, such as over the
container's locked-memory limit, leaves the template unlocked and logged, and its restores still
work at the speed of whatever the host still caches.

## Accepted risks

Every imp restored from one template shares what its kernel made before the snapshot:

- **The boot ID** is the template's. The agent reports a random UUID it draws after the claim
  instead, so impd can still tell one boot from the next
  ([sessions](../guest/sessions.md#generations-boots-and-offsets)).
- **The slab freelist seeds** are the template's. An attacker who learns them in one imp knows them
  for every imp of that template on the host.
- **KASLR** changes nothing, because no guest has it: Firecracker loads the kernel at its link
  address, so every imp has the same kernel layout, restored or not.
- **A driver rebind** of the network device in the guest brings back the template's MAC. The tap
  still carries the traffic, and the guest's address does not change.

What the kernel makes later is the imp's own, such as the TCP sequence and timestamp secrets, made
on the first network socket after the claim, and everything drawn from the reseeded generator.
