# impd on macOS

Run arm64 Linux imps on Apple Silicon with Apple's Virtualization.framework. Run impd under launchd
and use the host's tailscaled. Leave the macOS installer and launchd service files for separate
work.

## Designs

- Use the [vz runner](./vz-runner.md) for VM boot, sleep, wake and recovery after an impd restart.
- Use [imp-net](./imp-net.md) to connect guests, enforce network policy and restore traffic after
  the forwarder exits. See the [attachment contract](./imp-net.md#contracts) and the
  [network policy decision](../../decisions/0002-imp-net-enforces-guest-policy-on-macos.md).
- Use [macOS host resources](./host-resources.md) for host and guest measurements and memory
  admission.
- Use [APFS storage](./apfs-storage.md) for disk clones, artifacts and storage reporting.

## Build order

1. Start with the
   [existing arm64 guest](../../runbooks/development.md#check-the-arm64-guest-and-reproducible-builds)
   and the [save and restore spike](../spikes/vz-save-restore/README.md).
2. Move Linux-specific operations into the Firecracker adapter for the
   [shared VM runtime](../vm-runtime.md). Follow the
   [runtime's group recovery rules](../vm-runtime.md#constraints) when adding the vz runner. Test
   durable boot, sleep and wake on a Mac with the release guest and stand-ins for the macOS host
   adapters.
3. Wire the macOS resource readers, APFS storage and imp-net into impd. Run the designs' checks
   together on a Mac.
4. Before shipping, complete the release checks in the [imp-net](./imp-net.md#recovery-and-release),
   [host resources](./host-resources.md#designers-calls-and-assumptions) and
   [APFS storage](./apfs-storage.md#open-questions) designs. Ship once the owner accepts the
   measured [forwarder throughput](./imp-net.md#open-questions).
