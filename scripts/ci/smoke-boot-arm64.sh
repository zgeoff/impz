#!/bin/bash
# Boot the arm64 guest kernel under QEMU's virt machine, with no
# acceleration, and check that the agent comes up.
#
#   scripts/ci/smoke-boot-arm64.sh IMAGE USER_DISK SYSTEM_DRIVE
#
# IMAGE is the uncompressed arm64 Image, USER_DISK an ext4 image (built from
# the arm64 base image), SYSTEM_DRIVE the arm64 system drive. The devices are
# virtio-mmio, as Firecracker attaches them: the user disk first, so the guest
# sees it as /dev/vda, and the system drive second, as /dev/vdb. The console
# is the PL011.
#
# It passes when the console shows "boot: ready on vsock port", the agent
# listening. On a runner without /dev/vhost-vsock the guest has no vsock, so
# it passes on "boot: user disk mounted" and then waits for the agent to power
# the guest off, which makes QEMU exit (-no-reboot). The probe's result goes to
# the job summary. SMOKE_BOOT_TIMEOUT_S bounds the boot, 900 s by default; VHOST_VSOCK_DEVICE
# names the vsock device to probe, /dev/vhost-vsock by default.
set -euo pipefail

if [ $# -ne 3 ]; then
  echo "usage: $0 IMAGE USER_DISK SYSTEM_DRIVE" >&2
  exit 2
fi
image=$1 user_disk=$2 system_drive=$3
timeout_s=${SMOKE_BOOT_TIMEOUT_S:-900}
vsock_device=${VHOST_VSOCK_DEVICE:-/dev/vhost-vsock}

summary() {
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    echo "$*" >> "$GITHUB_STEP_SUMMARY"
  fi
  echo "smoke-boot-arm64: $*"
}

# Open the device for read and write, as QEMU's vhost-vsock-device needs.
probe_vsock() {
  [ -c "$vsock_device" ] && (exec 3<> "$vsock_device") 2> /dev/null
}

vsock=()
sudo -n modprobe vhost_vsock 2> /dev/null || true
if ! probe_vsock && [ -c "$vsock_device" ]; then
  sudo -n chmod a+rw "$vsock_device" 2> /dev/null || true
fi
if probe_vsock; then
  summary "$vsock_device: usable on $(uname -m), the guest gets a vsock device"
  vsock=(-device "vhost-vsock-device,guest-cid=3")
  want='boot: ready on vsock port'
else
  summary "$vsock_device: not usable on $(uname -m), the guest gets no vsock device"
  want='boot: user disk mounted'
fi

log=$(mktemp)
tail_pid=
qemu_pid=
cleanup() {
  [ -z "$tail_pid" ] || kill "$tail_pid" 2> /dev/null || true
  [ -z "$qemu_pid" ] || kill "$qemu_pid" 2> /dev/null || true
  rm -f "$log"
}
trap cleanup EXIT

# console=ttyAMA0 is the PL011; the kernel resets through PSCI when the agent
# reboots, and -no-reboot turns that reset into QEMU's exit
qemu-system-aarch64 -M virt -cpu max -smp 2 -m 1024 -nographic -no-reboot \
  -kernel "$image" \
  -append 'console=ttyAMA0 loglevel=5 panic=1 root=/dev/vdb rootfstype=squashfs ro init=/imp-agent imp.id=smoke imp.hostname=smoke' \
  -global virtio-mmio.force-legacy=false \
  -drive "if=none,id=user,file=$user_disk,format=raw" -device virtio-blk-device,drive=user \
  -drive "if=none,id=system,file=$system_drive,format=raw,readonly=on" -device virtio-blk-device,drive=system \
  -netdev user,id=net0 -device virtio-net-device,netdev=net0 \
  "${vsock[@]}" > "$log" 2>&1 &
qemu_pid=$!
tail -n +1 -f "$log" &
tail_pid=$!

deadline=$((SECONDS + timeout_s))
until grep -qF "$want" "$log"; do
  if ! kill -0 "$qemu_pid" 2> /dev/null; then
    summary "FAIL: QEMU exited before the console showed '$want'"
    exit 1
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    summary "FAIL: no '$want' within ${timeout_s} s"
    exit 1
  fi
  sleep 1
done
echo "smoke-boot-arm64: the console shows '$want'"

# An agent that listens never powers off by itself: stop QEMU. Without vsock
# the agent fails its listen and powers the guest off, and QEMU exits.
if [ "$want" = 'boot: ready on vsock port' ]; then
  kill "$qemu_pid"
  wait "$qemu_pid" || true
  summary "ok: the agent listens on vsock"
  exit 0
fi
while kill -0 "$qemu_pid" 2> /dev/null; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    summary "FAIL: the agent did not power the guest off within ${timeout_s} s"
    exit 1
  fi
  sleep 1
done
wait "$qemu_pid" || true
summary "ok: the user disk mounted and the agent powered the guest off"
