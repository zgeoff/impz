# Guest boot

impd boots its own Linux kernel and guest agent with a writable disk made from the user's image. The
agent starts the workload from that disk after it has the imp's identity. impd saves the kernel and
agent before the agent touches the workload disk, so imps with different images can share the boot
template. Restoring one starts a fresh workload and counts as a cold boot.

```mermaid
flowchart LR
    Input[User OCI pull or Dockerfile build] --> Builder[Builder imp]
    Builder --> Image[Image disk]
    Copy[Consistent copy of an imp disk] --> Image
    Image --> Disk[Writable imp disk]
    Disk --> Agent[Guest agent]
    Kernel[Kernel boot] --> Agent
    Template[Parked boot template] --> Claim[Claim]
    Claim --> Agent
    Agent --> Workload[Workload container]
```

A builder imp is a disposable guest with its own Docker engine. A claim is the host's request that
gives a restored, parked agent the values for the imp it will boot. For boots that resume an imp's
own saved workload, see [guest lifecycle](./lifecycle.md). For how the host publishes and holds
disks and memory, see [storage artifacts](../storage/artifacts.md).

## Image disks

impd pulls user images and runs Dockerfile builds inside builder imps, on the builder's Linux
platform. The builder has its own image store, so an image present in the host Docker engine cannot
satisfy a build. impd fetches an uncached `IMP_BUILD_IMAGE` on the host. It resolves the platform
manifest and fetches the filesystem by digest so the config and disk come from the same image. If
impd cannot prepare its builder image, it refuses the pull or build.

Keep the Dockerfile impd checks tied to the one the builder runs. impd uses a digest-pinned
Dockerfile frontend and rewrites external image references to pins resolved through the builder's
engine. It refuses inputs it cannot tie to the checked platform and image sources, including
variable image names, ambiguous syntax and `ONBUILD` instructions. The build refuses remote `ADD`
and requests for host networking or insecure execution. Builder network policy still applies to
pulls and ordinary `RUN` steps.

The builder exports a flattened filesystem from a container it creates without starting it. impd
checks the archive and its size and entry count before publishing an ext4 disk, and preserves file
capabilities from the archive. Keep the agent's runtime defaults under impd's control. The image
writer derives them from the OCI config and rejects archives with a non-directory parent of the
defaults file. A pull records the registry's platform manifest digest when impd can identify it
unambiguously. A build, or a pull without that digest, uses impd's hash of the exported bytes and
config.

impd clones the selected image disk for the imp to write and records the source artifact. The user
can move an image name or alias for future creates without changing which artifact supplied an
existing imp. Keep the name conflict check at publication, since an alias or an image of a different
kind can take the name while a build runs. When creating an imp from an image disk, impd requires
the host's guest architecture and a disk at least as large as the source.

An image made from an imp, which the API calls a template, carries the source's on-disk identity.
impd wakes a sleeping source before freezing it for the copy, because its saved memory can contain
unwritten disk data. For a new imp from that image, the agent attempts to reset the machine ID and
SSH host keys before starting services. impd keeps the reset pending until the agent reports
success.

## Workload container

The guest kernel starts the agent as PID 1 from a read-only system drive. On a direct kernel boot,
the agent reads the imp's hostname and IP settings from the command line. It runs a separate init
for the workload container, which uses the writable ext4 disk as its root and has its own process
and mount namespaces. The agent retains control outside that container, so it can report a failed
container start over vsock and start the container again. Both share the guest kernel. See
[isolation](../isolation.md) for the boundary around them.

Guest service definitions supply the commands to start at boot, so changing OCI `ENTRYPOINT` or
`CMD` alone leaves guest startup unchanged. The agent defaults workload services and commands to the
image's environment and user. User commands in the container try the image's working directory first
when no directory is requested. Services use their own working directory and default to `/`. On a
container restart, the agent refreshes the root configuration and reloads services because their
processes and runtime files went with the old container. Treat agent readiness as a control-plane
check. The agent can answer while the guest network or workload is broken.

## Boot templates

impd keys boot templates by VM shape (vCPU count, initial RAM and memory page size) and the host and
guest inputs that affect snapshot compatibility. Match those inputs when reusing a template. The
image and disk size can vary because the saved guest has yet to mount its disk. A cache miss boots
the kernel. Repeated misses for a shape can start a background build. Cold boots of guests
configured to grow RAM use the kernel because templates lack a memory hotplug region.

Keep the park point before the agent touches the placeholder drive, brings up the network or starts
the workload. The parked listener accepts ping and claim over vsock, so the host can detect the
parked agent before it supplies the real disk. impd holds the template while the restored VM can
still use its memory.

impd restores the parked guest under a `claiming` lease and swaps the drive's backing file before
sending the claim. Before accepting a claim, the agent checks the disk meets any supplied size
rounded down to a sector and flushes stale block state. It sets the clock from a positive timestamp,
sets the MAC and reseeds the kernel's random generator with fresh host entropy. A claim missing a
hostname or IP address leaves the agent parked. Once the claim succeeds, the agent uses the imp's
hostname and network settings and gives the boot a fresh ID. impd opens the lease after the claim
reply, before waiting for the full agent, so it can pass packets as services start. See
[guest networking](../network/guest-networking.md) for how the lease connects the guest to the host.

If a restore fails, fall back to a kernel boot only when the runtime gives up on the snapshot and
cleans up the restored VM. A surviving VM can still hold the disk. If impd loses the lease during
restore, it fails the boot. impd counts shared restore faults of the current build against the
template key, so a bad claim for one imp leaves the template available to others. Repeated template
faults can turn off the shape until impd restarts.
