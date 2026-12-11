# Guest boot

On a direct boot, impd starts the kernel and guest agent with a writable disk made from the user's
image. For a shared boot template, impd snapshots a guest whose agent waits for a claim and leaves
the placeholder disk untouched. On restore, impd attaches the imp's disk before sending the agent
the imp's identity. Both paths start a fresh workload and count as cold boots.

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

A builder imp is a disposable guest with its own Docker engine. The host sends a claim with the
settings the restored, parked agent needs to boot the imp. For boots that resume an imp's own saved
workload, see [guest lifecycle](./lifecycle.md). For how the host publishes and holds disks and
memory, see [storage artifacts](../storage/artifacts.md).

## Image disks

impd pulls user images and runs Dockerfile builds inside builder imps, on the builder's Linux
platform. The builder uses its own image store, so it cannot use images from the host Docker engine.
To fetch an uncached `IMP_BUILD_IMAGE` on the host, impd resolves the platform manifest and fetches
the filesystem by digest so the config and disk come from the same image. If impd cannot prepare its
builder image, it refuses the pull or build.

Keep the Dockerfile impd checks tied to the one the builder runs. impd uses a digest-pinned
Dockerfile frontend and rewrites external image references to pins resolved through the builder's
engine. It refuses inputs it cannot tie to the checked platform and image sources, including
variable image names, ambiguous syntax and `ONBUILD` instructions. Remote `ADD` and requests for
host networking or insecure execution fail the build. Builder network policy still applies to pulls
and ordinary `RUN` steps.

The builder exports a flattened filesystem from a container it creates without starting it. impd
checks the archive, including its size and entry count, before publishing an ext4 disk. It preserves
file capabilities from the archive. Keep the agent's runtime defaults under impd's control. The
image writer derives them from the OCI config and rejects the archive if a parent of the defaults
file is something other than a directory. On a pull, impd records the registry's platform manifest
digest when it can identify the digest unambiguously. For builds and for pulls without that digest,
impd uses its hash of the exported bytes and config.

impd clones the selected image disk for the imp to write and records the source artifact. The user
can move an image name or alias for future creates without changing which artifact supplied an
existing imp. Check for name conflicts when publishing the image because someone can use the name
for an alias or an image of a different kind while the build runs. When creating an imp from an
image disk, impd requires the host's guest architecture and a disk at least as large as the source.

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

Set the commands that run at boot in the guest service definitions. Changing OCI `ENTRYPOINT` or
`CMD` alone leaves guest startup unchanged. The agent defaults workload services and commands to the
image's environment and user. When you run a command in the container without requesting a
directory, the agent tries the image's working directory first. Services use their own working
directory and default to `/`. On a container restart, the agent refreshes the root configuration and
reloads services because the old container's processes and runtime files are gone. Treat agent
readiness as a control-plane check. The agent can answer while the guest network or workload is
broken.

## Boot templates

impd keys boot templates by VM shape (vCPU count, initial RAM and memory page size) and the host and
guest inputs that affect snapshot compatibility. Match those inputs when reusing a template. The
image and disk size can vary because the saved guest has yet to mount its disk. On a cache miss,
impd boots the kernel. After repeated misses for a VM shape, impd can build a template in the
background. Cold boots of guests configured to grow RAM use the kernel because templates lack a
memory hotplug region.

Park the agent before it touches the placeholder drive, brings up the network or starts the
workload. The parked listener accepts ping and claim over vsock, so the host can detect the parked
agent before it supplies the real disk. impd holds the template while the restored VM can still use
its memory.

impd restores the parked guest under a `claiming` lease and swaps the drive's backing file before
sending the claim. Before accepting a claim, the agent rounds any supplied size down to a sector
boundary, checks that the disk is at least that large, and flushes stale block state. It sets the
clock from a positive timestamp, sets the MAC and reseeds the kernel's random generator with fresh
host entropy. The agent stays parked if the claim omits a hostname or IP address. Once the claim
succeeds, the agent uses the imp's hostname and network settings and gives the boot a fresh ID. To
let packets pass as services start, impd opens the lease after the claim reply and before waiting
for the agent to finish starting. See [guest networking](../network/guest-networking.md) for how the
lease connects the guest to the host.

If a restore fails, fall back to a kernel boot only when the runtime gives up on the snapshot and
cleans up the restored VM. A surviving VM can still hold the disk. If impd loses the lease during
restore, it fails the boot. impd counts shared restore faults of the current build against the
template key. A bad claim for one imp leaves the template available to others. After repeated
template faults, impd can disable templates for that VM shape until it restarts.
