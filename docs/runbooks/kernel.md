# Guest kernel

The custom guest kernel for imp.
[Guest agent and kernel](../architecture/guest/agent.md#two-drives-and-a-kernel) says why imp builds
its own and what the config adds.

## Build

```sh
kernel/build.sh
```

Output: `kernel/out/vmlinux` (uncompressed ELF, what Firecracker x86_64 boots) and
`kernel/out/config`.

- Runs `make-vmlinux.sh` as your uid in the `kernel-builder` stage of `host/Dockerfile` (Ubuntu
  22.04, gcc 11, from a dated apt snapshot). No sudo. The release image builds its kernel with the
  same stage and script.
- Downloads `linux-$KVER.tar.xz` from kernel.org and checks its sha256. `kernel/version` holds
  `KVER` (6.1.188, 6.1 LTS) and `KSHA256`; change both there to bump. Override once with
  `KVER=... KSHA256=...`.
- Fixed `KBUILD_BUILD_*` values keep the build time, user and host out of the image, so the same
  sources and toolchain give the same bytes (`scripts/release/check-reproducible.sh`). The release
  kernel stage uses the same paths, so `kernel/out/vmlinux` matches the release image's.
- Sources and the object tree live in `kernel/.build/` (gitignored), so a rerun is incremental. On a
  16-core box: first build about 8.5 minutes, a config-only change about 30 seconds.
- The script exits non-zero, before the long build, if a symbol in the fragment or in the base
  config does not reach the final config (unmet dependency or typo), and names it. It tolerates a
  base symbol only when `kernel/base-drops-ok` lists it: the compiler probes and the symbols that
  exist only in Amazon Linux's patched tree. The fragment may lose none.

## Build the arm64 kernel

```sh
GUEST_ARCH=arm64 kernel/build.sh
```

Output: `kernel/out/arm64/Image` (the uncompressed arm64 Image, never `Image.gz`: Firecracker on
aarch64 and the `vz` backend both refuse a compressed one) and `kernel/out/arm64/config`. The x86_64
build keeps `kernel/out/vmlinux`, from `config-base`, so every sleeping imp's memory stays valid.

- It builds from `config-base-arm64`, Firecracker's aarch64 guest config for Linux 6.1, plus the
  same `docker.fragment`. One kernel serves both hypervisors: `VIRTIO_MMIO`, `SERIAL_8250`,
  `SERIAL_OF_PLATFORM` and `RTC_DRV_PL031` for Firecracker, `VIRTIO_PCI`, `PCI_HOST_GENERIC`,
  `VIRTIO_CONSOLE` and `HVC_DRIVER` for `vz`, and `SERIAL_AMBA_PL011` for the QEMU smoke boot. It
  uses 4 KiB pages.
- It runs in a `linux/arm64` container, natively on an arm64 host and emulated on any other, which
  is far slower. The release and CI builds run natively.
- The release stages build the same kernel with `--platform linux/arm64`. The `system-files` stage
  then holds `Image-arm64` and `imp-system-arm64.squashfs`:

  ```sh
  scripts/release/build-system-drive.sh arm64   # build/arm64/imp-system-arm64.squashfs
  scripts/release/check-reproducible.sh arm64   # on an arm64 host
  ```

  The agent and busybox build in the same stage, with `GOARCH` and the target's musl headers.

## Boot the arm64 guest

The `arm64` CI job builds the arm64 kernel, agent, busybox, system drive and base image, and boots
the Image under QEMU's `virt` machine with no acceleration. To repeat it on an arm64 Linux host with
`qemu-system-arm`, `docker` and `sudo`:

```sh
GUEST_ARCH=arm64 kernel/build.sh
scripts/release/build-system-drive.sh arm64
bun scripts/release/build-base-image.ts arm64   # needs BASE_IMAGE, PUSH_TAG, VERSION, SOURCE and GITHUB_WORKSPACE in its env
scripts/ci/build-arm64-user-disk.sh <base image> /tmp/user.ext4
scripts/ci/smoke-boot-arm64.sh kernel/out/arm64/Image /tmp/user.ext4 build/arm64/imp-system-arm64.squashfs
```

Run `scripts/ci/smoke-boot-arm64.sh` to boot the Image twice, on virtio-mmio devices with the PL011
console. QEMU's `virt` machine hands the highest free transport to a device with no `bus=`, and the
guest probes from the lowest, so the script pins the user disk to the first slot and the system
drive to the second, as Firecracker attaches them: `/dev/vda` is the user disk and `/dev/vdb` the
system drive.

1. The first boot has both drives. It passes when the console shows `boot: ready on vsock port`. A
   host without `/dev/vhost-vsock` gives the guest no vsock device, and the boot passes on
   `boot: user disk mounted`. The script then stops QEMU, because an agent that listens never powers
   the guest off. The script writes the vsock probe's result to the job summary.
2. The second boot has the system drive alone. The agent finds no user disk, reports a fatal error
   and reboots, and the kernel resets through PSCI. The boot passes when QEMU exits by itself, which
   `-no-reboot` makes it do on that reset.
