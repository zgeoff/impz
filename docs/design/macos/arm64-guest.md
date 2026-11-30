# macOS: the arm64 guest

- **Status:** draft

imp builds every guest part for x86_64 only: the kernel config, the agent's busybox, the base image
and the release scripts. This part adds an arm64 build of each, and teaches impd to tell the two
apart. The `vz` backend boots the arm64 guest on a Mac, and Firecracker can boot it on an aarch64
Linux host. The part needs no Mac, so it lands first.

## Shape

```mermaid
flowchart LR
  k[kernel: arm64 Image] --> rel[release assets per arch]
  a[imp-agent and busybox: arm64] --> sd[system drive: arm64]
  sd --> rel
  b[base image: linux/arm64] --> idx[imp-base index]
  rel --> qemu[CI smoke boot under QEMU]
  rel --> vz[vz on macOS]
```

## Contracts

```text
kernel/
  config-base           the x86_64 config, unchanged
  config-base-arm64     the arm64 config, from Firecracker's aarch64 microvm config
kernel/out/
  vmlinux               the x86_64 build, at today's path
  arm64/Image           uncompressed arm64 Image; Firecracker aarch64 and VZLinuxBootLoader both refuse a compressed one
```

```ts
// @impz/api. Images and system drives carry their architecture, and impd refuses a mismatch.
type GuestArch = 'x86_64' | 'arm64';
// ImageSchema gains `arch: GuestArch`; system info gains `guestArch`.
// vm/sleep's vm-identity gains `arch`, which becomes MemoryIdentity.arch in the vm runtime design.
```

```text
release assets, beside today's x86_64 names
  Image-arm64                  the kernel
  imp-system-arm64.squashfs    the system drive
  ghcr.io/zgeoff/imp-base      one multi-arch index under the same tag
```

## Constraints

### Kernel

- The x86_64 kernel builds from `config-base` as today, so its `vmlinux` and every sleeping imp's
  memory stay valid.
- `config-base-arm64` builds in `VIRTIO_PCI`, `PCI_HOST_GENERIC`, `VIRTIO_CONSOLE` and `HVC_DRIVER`
  for `vz`, `VIRTIO_MMIO`, `SERIAL_8250`, `SERIAL_OF_PLATFORM` and `RTC_DRV_PL031` for Firecracker,
  and `SERIAL_AMBA_PL011` for the QEMU smoke boot. It uses 4 KiB pages.
- `make-vmlinux.sh` takes the architecture, and fails the build when any symbol in a fragment is
  dropped.

### Agent, drive and images

- The agent and busybox build with `GOARCH` and the musl headers of the target architecture. No path
  names an architecture by hand.
- On arm64, the agent powers the guest off with `LINUX_REBOOT_CMD_RESTART`, which PSCI turns into a
  VM exit on Firecracker, `vz` and QEMU.
- Every backend attaches the user disk first and the system drive second, so the guest sees
  `/dev/vda` and `/dev/vdb` on every hypervisor.
- Release scripts, `build-base-image.ts` and `check-base-image.sh` take a `GuestArch` argument. The
  x86_64 assets keep their names.
- Each architecture's base image is built and checked on a runner of that architecture, and pushed
  by digest. A last step joins the two digests into one index, so the image checked is the image in
  the index.
- `default-build-image.ts` pins the index digest. An image pulled through the index records its
  platform manifest's digest.
- The arm64 kernel and system drive pass `check-reproducible.sh` on the arm runner, as the x86_64
  ones do on theirs.

### impd

- impd reads a kernel's architecture from its file header: an ELF `e_machine` for x86_64, and the
  `ARM\x64` magic for an arm64 `Image`. It reads a system drive's architecture from the ELF header
  of its `/imp-agent`.
- impd refuses to boot an image or a drive whose architecture differs from the host's, with a
  message that names both.
- Images stored before this change are `x86_64`. An image built from an imp's disk takes the host's
  architecture.
- Until the [vm runtime](../vm-runtime.md) gives each backend `buildBootArgs`, `setup-vm.ts` picks
  its boot args by the host's architecture. The x86_64 args are today's; the arm64 args drop
  `pci=off` and the i8042 options.

### CI

- Build arm64 natively on `ubuntu-24.04-arm`, and add the job as a new required check by the
  [project-ci-design](../../../.agents/skills/project-ci-design/SKILL.md) rules.
- CI boots the arm64 `Image` under QEMU's `virt` machine without acceleration, with virtio-mmio
  devices as Firecracker attaches them, a user disk built from the arm64 base image, and the PL011
  console. The smoke boot passes when the agent prints `boot: ready on vsock port`. On a runner
  without vsock, it passes when the agent prints `boot: user disk mounted`, as
  [Open questions](#open-questions) explains. QEMU exits after the agent powers off.

## Decisions

- **One arm64 kernel for both hypervisors.** The two device models differ only in which virtio
  transport and console are built in, and both fit in one config.
- **A separate arm64 base config.** Merging fragments over each architecture's `defconfig` would
  change the x86_64 kernel, and every sleeping imp would fall back to a fresh boot.

## Builder decides

- The fragment file layout under `kernel/`, and the kernel builder's apt sources on arm64.
- Whether busybox builds natively on the arm runner or under a musl cross toolchain.
- How impd reads `/imp-agent` from a squashfs.
- Whether the agent's boot-args fixture gets an arm64 twin.
- How the arm64 release job's assets join the release and its `SHA256SUMS`.

## Out of scope

- An aarch64 host image for impd. Until one exists, Firecracker boots the arm64 guest only on a host
  set up by hand.
- Running arm64 imps on x86_64 hosts, or the reverse.
- Placement by architecture across a fleet.

## Open questions

- **Does `ubuntu-24.04-arm` have `/dev/vhost-vsock`?** A probe job settles it. Until then, the smoke
  boot uses QEMU's vsock where the runner has it, and otherwise passes when the agent prints
  `boot: user disk mounted`, a line the agent gains in this part.
