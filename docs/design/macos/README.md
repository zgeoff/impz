# impd on macOS

- **Status:** draft

impd runs imps on an Apple Silicon Mac as arm64 Linux guests under Apple's Virtualization.framework.
The roadmap designs carry most of it: the [vm runtime](../vm-runtime.md) takes a `vz` backend, the
[guest network](../guest-network.md) takes a forwarder in place of namespaces, and the
[artifacts](../artifacts.md) take an APFS storage backend. The parts below are what only a Mac
needs. No `vz` work starts until the save and restore spike passes.

## Shape

```mermaid
flowchart LR
  rt[VmRuntime] --> vzb[vz backend]
  vzb --> helper[imp-vz, one per VM]
  helper --> guest[arm64 guest]
  gn[GuestNetwork] --> impnet[imp-net]
  impnet --> guest
  art[ArtifactService] --> apfs[APFS backend]
  hr[HostResources] --> helper
```

## Parts

| Doc                                   | What it covers                                                            |
| ------------------------------------- | ------------------------------------------------------------------------- |
| [arm64 guest](./arm64-guest.md)       | the arm64 kernel, agent and images, for vz and for Firecracker on aarch64 |
| [vz runner](./vz-runner.md)           | the `imp-vz` helper, the `vz` backend, and the save and restore spike     |
| [Host resources](./host-resources.md) | RAM, CPU and load readings on macOS, and limits that aren't enforced      |
| [imp-net](./imp-net.md)               | the user-space forwarder that carries and polices every guest frame       |
| [APFS storage](./apfs-storage.md)     | the `apfs` storage backend                                                |

## Order

1. The arm64 guest. It needs no Mac, and Firecracker on aarch64 hosts uses it too.
2. The spike, on a Mac. It decides whether the rest goes ahead.
3. The roadmap designs, on Linux. Each lands with no change in behaviour on Firecracker.
4. The `vz` backend, `imp-net`, the APFS backend and the macOS readers.

## Decisions

- **One backend per impd, set by `IMP_VMM`.** The values are `firecracker` and `vz`. The default is
  `firecracker` on Linux and `vz` on macOS, and impd refuses to start with a backend its platform
  can't run.
- **Callers branch on a trait or a `null` facet, never on the backend's name.** A setting a backend
  can't apply, such as a CPU limit on macOS, is stored and reported as not enforced. impd refuses
  only a request that can't work without it, such as `impz expose` on macOS.
- **impd on macOS is a launchd service with no host container.** It uses the host's own tailscaled.

## Out of scope

- IPv6 guests and `impz expose` on macOS. `GuestNetwork.traits` reports both as false.
- Boot templates, memory hotplug and huge pages on macOS. Their facets are `null` on `vz`.
- impd's install, signing and service files on macOS.
