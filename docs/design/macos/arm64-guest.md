# macOS: the arm64 guest

- **Status:** draft

imp builds every guest part for x86_64 only: the kernel config, the agent's busybox, the base image
and the release scripts. This part adds an arm64 build of each. The `vz` backend boots it on a Mac,
and Firecracker can boot it on an aarch64 Linux host. The build needs no Mac, so it lands first.

## Shape

```mermaid
flowchart LR
  k[kernel: arm64 Image] --> rel[release assets per arch]
  a[imp-agent and busybox: arm64] --> sd[system drive: arm64]
  sd --> rel
  b[base image: linux/arm64] --> rel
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
```

```text
release assets, beside today's x86_64 names
  Image-arm64                  the kernel
  imp-system-arm64.squashfs    the system drive
  ghcr.io/zgeoff/imp-base      one multi-arch index under the same tag
```

## Constraints

- The x86_64 kernel builds from `config-base` as today, so its `vmlinux` and every sleeping imp's
  memory stay valid.
- `config-base-arm64` builds in `VIRTIO_PCI`, `PCI_HOST_GENERIC`, `VIRTIO_CONSOLE` and `HVC_DRIVER`
  for `vz`, and `VIRTIO_MMIO`, `SERIAL_8250`, `SERIAL_OF_PLATFORM` and `RTC_DRV_PL031` for
  Firecracker, so one `Image` boots on both. It uses 4 KiB pages.
- `make-vmlinux.sh` takes the architecture, and fails the build when any symbol in a fragment is
  dropped.
- The agent and busybox build with `GOARCH` and the musl headers of the target architecture. No path
  names an architecture by hand.
- Release scripts, `build-base-image.ts` and `check-base-image.sh` take a `GuestArch` argument. The
  x86_64 assets keep their names.
- The arm64 kernel and system drive pass `check-reproducible.sh`, as the x86_64 ones do.
- impd reads a kernel's architecture from its file header, and a system drive's from its asset name.
  It refuses to boot an image or a drive whose architecture differs from the host's, with a message
  that names both.
- Images stored before this change are `x86_64`. An image built from an imp's disk takes the host's
  architecture.
- `MemoryIdentity.arch` keeps an x86_64 sleep from restoring on an arm64 host.
- Until the vm runtime gives each backend `buildBootArgs`, `setup-vm.ts` picks its boot args by the
  host's architecture. The x86_64 args drop nothing; the arm64 args drop `pci=off` and the i8042
  options.

### CI

- The arm64 build runs on `ubuntu-24.04-arm`, natively, and is a required check.
- CI boots the arm64 `Image` and system drive under QEMU without acceleration. The smoke boot passes
  when the agent prints its ready line on the console.

## Decisions

- **One arm64 kernel for both hypervisors.** The two device models differ only in which virtio
  transport and console are built in, and both fit in one config.
- **A separate arm64 base config.** Merging fragments over each architecture's `defconfig` would
  change the x86_64 kernel, and every sleeping imp would fall back to a fresh boot.

## Builder decides

- The fragment file layout under `kernel/`, and the kernel builder's apt sources on arm64.
- Whether busybox builds natively on the arm runner or under a musl cross toolchain.
- Whether the agent's boot-args fixture gets an arm64 twin.

## Out of scope

- An aarch64 host image for impd. Until one exists, Firecracker boots the arm64 guest only on a host
  set up by hand.
- Running arm64 imps on x86_64 hosts, or the reverse.
- Placement by architecture across a fleet.
