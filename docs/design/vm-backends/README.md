# VM backends

- **Status:** draft

impd runs imps only as Firecracker microVMs on Linux with KVM. This design adds a second backend,
`vz`, which runs each imp as an arm64 Linux guest under Apple's Virtualization.framework on macOS.
Three interfaces separate what impd decides from how a host carries it out: the VM lifecycle, host
resources and the guest network. Firecracker becomes one implementation of each. The three land
first, on Firecracker, with no change in behaviour. The `vz` backend starts only after a spike shows
that a Linux guest can sleep and wake under Virtualization.framework.

These three interfaces don't give a working macOS host on their own. impd on macOS also needs
storage and image writing that work without Linux tools, which is a design of its own. The
networking part moves a security boundary into user space, so it gets a decision record once the
owner approves it.

## Shape

```mermaid
flowchart LR
  ops[imp operations] --> runner[VmRunner]
  ops --> resources[HostResources]
  ops --> network[GuestNetwork]
  runner --> fc[firecracker + jailer]
  runner --> vz[imp-vz helper, one per VM]
  resources --> linux[/proc, /sys, cgroups/]
  resources --> darwin[helper stats]
  network --> nft[taps + nftables]
  network --> fwd[imp-net forwarder]
```

## Parts

| Doc                                   | Interface                                                            |
| ------------------------------------- | -------------------------------------------------------------------- |
| [Lifecycle](./lifecycle.md)           | start, sleep, wake, stop and adopt a VM, through `VmRunner`          |
| [Host resources](./host-resources.md) | RAM, CPU and load readings for the RAM governor, and resource limits |
| [Networking](./networking.md)         | the guest's link, egress policy, private networks and ingress        |

## Decisions

- **One backend per impd, set by `IMP_VMM`.** It lands with the `vz` runner. The values are
  `firecracker` and `vz`. The default is
  `firecracker` on Linux and `vz` on macOS, and impd refuses to start with a backend its platform
  can't run.
- **Each interface grows from code that exists.** `VmRunner` stays the lifecycle interface, and the
  readers in `ImpBoundaries` become `HostResources`. Callers keep their call shapes.
- **Each backend states what it supports in traits.** `VmmTraits` covers the VM, and
  `GuestNetwork.traits` the network. Callers branch on a trait, never on the backend's name. A
  setting a backend can't apply, such as a CPU limit on macOS, is still stored and reported as not
  enforced. impd refuses only the requests that can't work without it, such as an imp exposed
  to the internet on macOS.
- **The interfaces land first, with no change in behaviour.** Each interface is its own PR on the
  Firecracker backend, and lifecycle goes first because the other two read its traits. The `vz`
  backend builds on all three after its spike passes.

## Builder decides

- The order of the host resources and networking PRs.
- The names and layout inside each interface's module.

## Out of scope

- **Storage and images on macOS.** Writing an image's root filesystem needs `mkfs.ext4` and file
  ownership that APFS cannot hold for an unprivileged process, and `growDrive` runs `resize2fs`.
  These need a design of their own, built on the existing `StorageBackend` interface with an APFS
  `clonefile` backend.
- **The host container and deploy on macOS.** On macOS impd runs as a launchd service with no host
  container. Its install, signing and service files are their own work.
- **Tailscale on macOS.** impd uses the host's own tailscaled there.
- **IPv6 guests on `vz`.** The `vz` backend gives guests IPv4 only.

## Open questions

- **Does a Linux guest sleep and wake under Virtualization.framework?** A spike in
  `spikes/vz-save-restore/` settles it. A small Swift program boots an arm64 guest with the `vz`
  device set (a raw disk, vsock, a file-handle network attachment and a balloon), saves it, exits,
  restores it in a new process, and checks that a guest process kept running and that vsock and the
  network work again. It records the save and restore times for a 1 GiB and a 4 GiB guest, and the
  footprint and CPU time of the process that runs the guest, before and after the guest frees memory.
  It also checks that a running VM's network attachment can be replaced, which `imp-net` restarts
  need. Apple documents
  `saveMachineStateTo` and `restoreMachineStateFrom` for macOS 14 and later, but no source shows
  them on a Linux guest with this device set. Until the spike passes, no `vz` backend work starts.
  The three interfaces land on Firecracker either way.
