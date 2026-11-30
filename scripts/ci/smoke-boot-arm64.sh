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
# Two boots. The first passes when the console shows "boot: ready on vsock
# port", the agent listening, and then stops QEMU: an agent that listens never
# powers off. On a runner without /dev/vhost-vsock the guest has no vsock
# device, and it passes on "boot: user disk mounted" instead. The second boot
# has no user disk, so the agent fails and powers the guest off, which the
# kernel turns into a PSCI reset, and -no-reboot makes QEMU exit: it passes
# when QEMU exits by itself. The vsock probe's result goes to the job summary. SMOKE_BOOT_TIMEOUT_S bounds the boot, 900 s by default; VHOST_VSOCK_DEVICE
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

# start_qemu ROOT_DEVICE DEVICE...: the boot's console goes to the log. The
# virt machine gives a device without a bus the highest free transport, and the
# guest probes them from the lowest, so a bus pins each device to a slot, in the
# order Firecracker attaches them: /dev/vda is the user disk. console=ttyAMA0
# is the PL011; the kernel resets through PSCI when the agent reboots, and
# -no-reboot turns that reset into QEMU's exit.
start_qemu() {
  local root=$1
  shift
  : > "$log"
  qemu-system-aarch64 -M virt -cpu max -smp 2 -m 1024 -nographic -no-reboot \
    -kernel "$image" \
    -append "console=ttyAMA0 loglevel=5 panic=1 root=$root rootfstype=squashfs ro init=/imp-agent imp.id=smoke imp.hostname=smoke" \
    -global virtio-mmio.force-legacy=false "$@" > "$log" 2>&1 &
  qemu_pid=$!
  tail -n +1 -f "$log" &
  tail_pid=$!
}

stop_qemu() {
  kill "$qemu_pid" 2> /dev/null || true
  wait "$qemu_pid" 2> /dev/null || true
  kill "$tail_pid" 2> /dev/null || true
  qemu_pid=
  tail_pid=
}

system_device=(
  -drive "if=none,id=system,file=$system_drive,format=raw,readonly=on"
  -device "virtio-blk-device,drive=system,bus=virtio-mmio-bus.1"
)

echo "smoke-boot-arm64: boot 1, the agent comes up"
start_qemu /dev/vdb \
  -drive "if=none,id=user,file=$user_disk,format=raw" -device virtio-blk-device,drive=user,bus=virtio-mmio-bus.0 \
  "${system_device[@]}" \
  -netdev user,id=net0 -device virtio-net-device,netdev=net0,bus=virtio-mmio-bus.2 \
  "${vsock[@]}"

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
summary "ok: the console shows '$want'"
stop_qemu

echo "smoke-boot-arm64: boot 2, the agent powers the guest off"
# the system drive alone is /dev/vda, and the agent finds no user disk to mount
# (-nic none: QEMU adds a PCI NIC of its own to a machine with no network)
start_qemu /dev/vda "${system_device[@]}" -nic none

deadline=$((SECONDS + timeout_s))
while kill -0 "$qemu_pid" 2> /dev/null; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    summary "FAIL: QEMU still ran ${timeout_s} s after the agent had no user disk"
    exit 1
  fi
  sleep 1
done
wait "$qemu_pid" || true
if ! grep -qF 'imp-agent: fatal:' "$log"; then
  summary "FAIL: QEMU exited, but the agent did not report its failure first"
  exit 1
fi
summary "ok: the agent powered the guest off and QEMU exited"
