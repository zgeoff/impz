# impd on macOS

- **Status:** draft

impd runs imps on an Apple Silicon Mac as arm64 Linux guests under Apple's Virtualization.framework.
The roadmap designs carry most of it: the [vm runtime](../vm-runtime.md) takes a `vz` backend, the
[guest network](../guest-network.md) takes a forwarder in place of namespaces, and the
[artifacts](../artifacts.md) take an APFS storage backend. The parts below are what only a Mac
needs. Build none of the `vz` backend, `imp-net`, the APFS backend or the macOS readers until the
save and restore spike passes. Build `imp-net` only after the owner approves it in a decision
record, as [imp-net](./imp-net.md) says.

## Shape

```mermaid
flowchart LR
  impd --> rt[VmRuntime]
  rt --> vzb[vz backend]
  vzb --> helper[imp-vz, one per VM]
  helper --> guest[arm64 guest]
  impd --> impnet[imp-net]
  impnet -->|socketpair| helper
  impd --> apfs[APFS backend]
```

## Parts

| Doc                                   | What it covers                                                            |
| ------------------------------------- | ------------------------------------------------------------------------- |
| [arm64 guest](./arm64-guest.md)       | the arm64 kernel, agent and images, for vz and for Firecracker on aarch64 |
| [vz runner](./vz-runner.md)           | the `imp-vz` helper, the `vz` backend, and the save and restore spike     |
| [Host resources](./host-resources.md) | RAM, CPU and load readings on Linux and macOS behind one interface        |
| [imp-net](./imp-net.md)               | the user-space forwarder that carries and polices every guest frame       |
| [APFS storage](./apfs-storage.md)     | the `apfs` storage backend                                                |

## Order

1. The arm64 guest. It needs no Mac.
2. The spike, on a Mac. When a save needs Apple's private entitlement, the `vz` backend can't ship,
   and a VMM on Hypervisor.framework takes its place. That VMM needs its own design.
3. The roadmap designs, on Linux. Each lands with no change in behaviour on Firecracker, except
   where its parts say otherwise.
4. The owner's approval of `imp-net`, which moves the guest isolation boundary from the kernel into
   a process.
5. The `vz` backend, `imp-net`, the APFS backend and the macOS readers.

## Decisions

- **One backend per impd, set by `IMP_VMM`.** The values are `firecracker` and `vz`. The default is
  `firecracker` on Linux and `vz` on macOS, and impd refuses to start with a backend its platform
  can't run.
- **Callers branch on a trait or a `null` field, never on the backend's name.** Traits are the
  booleans on `VmmTraits` and `GuestNetwork.traits`, for facts with no method behind them. A feature
  with methods, such as hotplug, is a field that is `null` where it's missing. A setting a backend
  can't apply, such as a CPU limit on macOS, is stored and reported as not enforced. impd refuses
  only a request that can't work without it, such as `impz expose` on macOS.
- **impd on macOS is a launchd service with no host container.** It uses the host's own tailscaled.

## Out of scope

- IPv6 and `impz expose` on macOS. `GuestNetwork.traits` reports both as false, and a guest link's
  `ip6` is `null` there.
- Boot templates, memory hotplug and huge pages on macOS. Their fields are `null` on `vz`.
- impd's installer and service files on macOS. The spike settles which entitlements the helper's
  signature needs.
