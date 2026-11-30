# macOS: the arm64 guest

- **Status:** draft

imp builds every guest part for x86_64 only: the kernel config, the agent's busybox, the base image
and the release scripts. This part adds an arm64 build of each. The `vz` backend boots it on a Mac,
and Firecracker boots it on an aarch64 Linux host. Nothing here needs a Mac, so it lands first.

## Shape

```mermaid
flowchart LR
  k[kernel: arm64 Image] --> rel[release assets per arch]
  a[imp-agent and busybox: arm64] --> sd[system drive: arm64]
  sd --> rel
  b[base image: linux/arm64] --> rel
  rel --> fc[Firecracker on aarch64]
  rel --> vz[vz on macOS]
```

## Contracts

```text
kernel/out/
  x86_64/vmlinux    uncompressed ELF, as today
  arm64/Image       uncompressed arm64 Image; Firecracker aarch64 and VZLinuxBootLoader both refuse a compressed one
  <arch>/config     the merged config the build used
```

```ts
// vm/backends. Each backend builds its own boot args; the shared part comes from the runtime.
interface VmBackend {
  // …the members in the vm runtime design
  readonly buildBootArgs: (spec: VmSpec) => string;
}
// firecracker x86_64 → 'console=ttyS0 … pci=off i8042.noaux … root=/dev/vdb …'
// firecracker arm64  → 'console=ttyS0 … root=/dev/vdb …'   (no pci=off, no i8042)
// vz                 → 'console=hvc0 … root=/dev/vdb …'     (virtio-pci devices)
```

```ts
// @impz/api. Images and system drives carry their architecture, and impd refuses a mismatch.
type GuestArch = 'x86_64' | 'arm64';
// ImageSchema gains `arch: GuestArch`; system info gains `guestArch`.
```

## Constraints

- The kernel config is a shared fragment set merged over each architecture's `defconfig`. The x86_64
  build produces the same `vmlinux` as today.
- The arm64 config enables `VIRTIO_PCI` and `PCI_HOST_GENERIC` for `vz`, and `VIRTIO_MMIO` for
  Firecracker, so one `Image` boots on both.
- `make-vmlinux.sh` fails the build when a fragment symbol is dropped, on both architectures.
- The agent and busybox build with `GOARCH` and the musl headers of the target architecture. No path
  names an architecture by hand.
- Release scripts and `check-base-image.sh` take the architecture as an argument. The x86_64 release
  keeps its asset names.
- impd refuses to boot an image or a system drive whose `arch` differs from the host's guest
  architecture, with a message that names both.
- Memory artifacts record the architecture through `MemoryIdentity.cpu`, so an x86_64 sleep never
  restores on an arm64 host.

## Decisions

- **One arm64 kernel for both hypervisors.** The two device models differ only in which virtio
  transport is built in, and both fit in one config.
- **arm64 builds run on arm64 CI runners.** `ubuntu-24.04-arm` builds natively, with no cross
  toolchain in the kernel builder.

## Builder decides

- The fragment file layout under `kernel/`.
- Whether busybox builds natively on the arm runner or under a musl cross toolchain.
- The arm64 release asset names.

## Out of scope

- Running arm64 imps on x86_64 hosts, or the reverse.
- Placement by architecture across a fleet. The fleet design adds `arch` to placement's filters.

## Open questions

- **Can CI boot the arm64 guest?** GitHub's arm64 runners may not expose KVM. A probe job settles
  it. Until then, CI boots the arm64 `Image` under QEMU without acceleration as a smoke test, and a
  Firecracker boot runs only on a self-hosted aarch64 host.
