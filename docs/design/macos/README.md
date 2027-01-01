# impd on macOS

These pages say how the four drivers and the enforcement of egress work on a Mac. The pages in
[`core/`](../core/) and the types in [`core/drivers/`](../../../services/daemon/src/core/drivers/)
win where the two differ, names of fields included. The work here isn't in the [plan](../plan.md) of
the redesign.

Run arm64 Linux imps on Apple Silicon with Apple's Virtualization.framework. Run impd under launchd
and use the host's tailscaled. Handle the macOS installer and launchd service files separately.

## Designs

- Use the [vz runner](./vz-runner.md) for VM boot, sleep, wake and recovery after an impd restart.
- Use [imp-net](./imp-net.md) to connect guests and enforce network policy. See
  [forwarder recovery](./imp-net.md#recovery-and-release), the
  [attachment contract](./imp-net.md#contracts) and the
  [network policy decision](../../decisions/0002-imp-net-enforces-guest-policy-on-macos.md).
- Use the [macOS host resources adapter](./host-resources.md) to measure host and guest resource use
  and check whether there is enough memory to admit a guest.
- Use [APFS storage](./apfs-storage.md) for disk clones, artifacts and storage reporting.

## Build order

1. Start with the
   [existing arm64 guest](../../runbooks/development.md#check-the-arm64-guest-and-reproducible-builds)
   and the [save and restore spike](../spikes/vz-save-restore/README.md).
2. Move Linux-specific operations into the Firecracker adapter for the
   [driver interfaces](../core/drivers.md). Implement [`VmDriver`](../core/drivers.md#the-vm-driver)
   for the vz runner. Run the [suite of driver tests](../core/drivers.md#done-when) against it. Test
   durable boot, sleep and wake on a Mac with the release guest and stand-ins for the macOS host
   adapters.
3. Integrate the macOS resource readers, APFS storage and imp-net with impd. Run the checks from
   those designs together on a Mac.
4. Before shipping, complete the release checks in the [imp-net](./imp-net.md#recovery-and-release),
   [host resources](./host-resources.md#designers-calls-and-assumptions) and
   [APFS storage](./apfs-storage.md#open-questions) designs. Ship once the owner accepts the
   measured [forwarder throughput](./imp-net.md#open-questions).
