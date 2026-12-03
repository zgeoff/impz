# Guest kernel

Build, check or bump the custom guest kernel that every imp boots. For why imp builds its own and
what the config adds, see
[Guest agent and kernel](../architecture/guest/agent.md#two-drives-and-a-kernel).

## Build

```sh
kernel/build.sh
```

The script writes `kernel/out/vmlinux` (uncompressed ELF, what Firecracker x86_64 boots) and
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
- The script exits non-zero, before the long build, if a setting in the fragment or in the base
  config does not reach the final config exactly (unmet dependency, typo, or a disabled setting that
  the kernel no longer has), and names it. `kernel/base-drops-ok` lists the base symbols that the
  kernel drops for a known reason, such as the toolchain's version symbols, with the reason beside
  each. A fragment symbol may never drop. When a kernel bump drops another base symbol, find out why
  and either fix the cause or add its exact name to that file with the reason.

## Check

```sh
bash kernel/check-config.sh kernel/out/config
```

`check-config.sh` is moby's `contrib/check-config.sh`. Expect it to report `SECURITY_APPARMOR` and
the zfs lines as missing. Its cgroup section reads the machine you run it on, not the config file.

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
- Build in a `linux/arm64` container. On an arm64 host it runs natively; on any other host it is
  emulated and far slower. CI and the release build it natively on `ubuntu-24.04-arm`, and the
  release publishes it as an asset (see
  [Releasing](./releasing.md#what-a-release-publishes-for-each-architecture)).
- Build the arm64 system drive, and check that the kernel and drive rebuild to the same bytes:

  ```sh
  scripts/release/build-system-drive.sh arm64   # build/arm64/imp-system-arm64.squashfs
  scripts/release/check-reproducible.sh arm64   # on an arm64 host
  ```

  The agent and busybox build in the same stage, with `GOARCH` and the target's musl headers.

## Boot the arm64 guest

The `arm64-build` and `arm64-boot` CI jobs build the arm64 kernel, agent, busybox, system drive and
base image, and boot the Image under QEMU's `virt` machine with no acceleration. To repeat it on an
arm64 Linux host, install Ubuntu's `qemu-system-arm` package (it holds `qemu-system-aarch64`),
`docker`, `socat` and `sudo`, and run `bun install` in the checkout:

```sh
GUEST_ARCH=arm64 kernel/build.sh
scripts/release/build-system-drive.sh arm64
USER_DISK_IMAGE=imp-base-arm64-local:dev
BASE_IMAGE=imp-base-arm64-local PUSH_TAG=dev VERSION=dev SOURCE=https://example.com/imp \
  GITHUB_WORKSPACE="$PWD" bun scripts/release/build-base-image.ts arm64   # builds $USER_DISK_IMAGE
scripts/ci/build-arm64-user-disk.sh "$USER_DISK_IMAGE" /tmp/user.ext4
scripts/ci/smoke-boot-arm64.sh kernel/out/arm64/Image /tmp/user.ext4 build/arm64/imp-system-arm64.squashfs
```

Run `scripts/ci/smoke-boot-arm64.sh` to boot the Image once, on virtio-mmio devices with the PL011
console. QEMU's `virt` machine hands the highest free transport to a device with no `bus=`, and the
guest probes from the lowest, so the script pins the user disk to the first slot and the system
drive to the second. Firecracker attaches them in the same order: `/dev/vda` is the user disk and
`/dev/vdb` the system drive. `-no-reboot` makes QEMU exit on the PSCI reset that ends the guest. The
script writes the vsock probe's result to the job summary.

- When the user can open `/dev/vhost-vsock`, or gets access to it through passwordless `sudo`, the
  guest gets a vsock device. The script waits for the console to show `boot: ready on vsock port`,
  sends the agent the shutdown request that impd sends, and passes the boot when QEMU exits by
  itself with status 0 after the agent logs `powering off`. When the user cannot open the device,
  the script grants that user access with `setfacl` and puts the device's whole ACL back on exit.
- Without that access, the guest has no vsock device, so the script cannot send the shutdown
  request. The boot passes when the console shows the agent's `boot: user disk mounted` and QEMU
  then exits by itself with status 0, after the agent logs `powering off` or `fatal: vsock listen`.
  A guest that stays up fails the boot at the timeout.
- Either way, a kernel panic on the console fails the boot, even when `panic=1` turns it into a
  clean QEMU exit.
