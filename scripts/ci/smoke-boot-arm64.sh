#!/bin/bash
# Boot the arm64 guest kernel under QEMU's virt machine, with no
# acceleration, and check that the agent comes up and powers the guest off.
#
#   scripts/ci/smoke-boot-arm64.sh IMAGE USER_DISK SYSTEM_DRIVE
#
# IMAGE is the uncompressed arm64 Image, USER_DISK an ext4 image (built from
# the arm64 base image), SYSTEM_DRIVE the arm64 system drive. The devices are
# virtio-mmio, as Firecracker attaches them: the user disk first, so the guest
# sees it as /dev/vda, and the system drive second, as /dev/vdb. The console
# is the PL011. The guest ends with a PSCI reset, and -no-reboot makes QEMU
# exit on it with status 0.
#
# On a runner with /dev/vhost-vsock the guest gets a vsock device. The boot
# passes when the console shows "boot: ready on vsock port"; the script then
# sends the agent the shutdown request that impd sends, the agent powers the
# guest off, and QEMU must exit by itself with status 0.
#
# On a runner without it, the guest has no vsock device, and the agent fails
# to listen once it has mounted the user disk. The boot passes when the console
# shows the kernel mounting the user disk, then the agent's "fatal: vsock
# listen" line, and QEMU exits by itself with status 0. That checks the
# reset the agent ends the guest with, but not the shutdown request.
#
# The vsock probe's result goes to the job summary. SMOKE_BOOT_TIMEOUT_S bounds
# each wait, 900 s by default; VHOST_VSOCK_DEVICE names the vsock device to
# probe, /dev/vhost-vsock by default; VSOCK_PORT is the agent's port.
set -euo pipefail

if [ $# -ne 3 ]; then
  echo "usage: $0 IMAGE USER_DISK SYSTEM_DRIVE" >&2
  exit 2
fi
image=$1 user_disk=$2 system_drive=$3
timeout_s=${SMOKE_BOOT_TIMEOUT_S:-900}
vsock_device=${VHOST_VSOCK_DEVICE:-/dev/vhost-vsock}
vsock_port=${VSOCK_PORT:-1024}
root=$(cd "$(dirname "$0")/../.." && pwd)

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

# Give only this user access to the device, and take it back on exit: a
# chmod would leave the device open to every user of a shared host.
acl_user=
vsock=()
sudo -n modprobe vhost_vsock 2> /dev/null || true
if ! probe_vsock && [ -c "$vsock_device" ]; then
  if sudo -n setfacl -m "u:$(id -un):rw" "$vsock_device" 2> /dev/null; then
    acl_user=$(id -un)
  fi
fi
if probe_vsock; then
  summary "$vsock_device: usable on $(uname -m), the guest gets a vsock device"
  vsock=(-device "vhost-vsock-device,guest-cid=3")
  boot_marker='boot: ready on vsock port'
else
  summary "$vsock_device: not usable on $(uname -m), the guest gets no vsock device"
  boot_marker='EXT4-fs (vda): mounted filesystem'
fi

log=$(mktemp)
tail_pid=
qemu_pid=
cleanup() {
  [ -z "$tail_pid" ] || kill "$tail_pid" 2> /dev/null || true
  [ -z "$qemu_pid" ] || kill "$qemu_pid" 2> /dev/null || true
  [ -z "$acl_user" ] || sudo -n setfacl -x "u:$acl_user" "$vsock_device" 2> /dev/null || true
  rm -f "$log"
}
trap cleanup EXIT

# The virt machine gives a device without a bus the highest free transport, and
# the guest probes them from the lowest, so a bus pins each device to a slot, in
# the order Firecracker attaches them: /dev/vda is the user disk. console=ttyAMA0
# is the PL011; loglevel=7 shows the kernel's info lines, such as the ext4
# mount.
qemu-system-aarch64 -M virt -cpu max -smp 2 -m 1024 -nographic -no-reboot \
  -kernel "$image" \
  -append "console=ttyAMA0 loglevel=7 panic=1 root=/dev/vdb rootfstype=squashfs ro init=/imp-agent imp.id=smoke imp.hostname=smoke" \
  -global virtio-mmio.force-legacy=false \
  -drive "if=none,id=user,file=$user_disk,format=raw" -device virtio-blk-device,drive=user,bus=virtio-mmio-bus.0 \
  -drive "if=none,id=system,file=$system_drive,format=raw,readonly=on" -device virtio-blk-device,drive=system,bus=virtio-mmio-bus.1 \
  -netdev user,id=net0 -device virtio-net-device,netdev=net0,bus=virtio-mmio-bus.2 \
  "${vsock[@]}" > "$log" 2>&1 &
qemu_pid=$!
tail -n +1 -f "$log" &
tail_pid=$!

# wait_for_log TEXT: until the console shows TEXT, QEMU still running
wait_for_log() {
  local deadline=$((SECONDS + timeout_s))
  until grep -qF "$1" "$log"; do
    if ! kill -0 "$qemu_pid" 2> /dev/null; then
      summary "FAIL: QEMU exited before the console showed '$1'"
      exit 1
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      summary "FAIL: no '$1' within ${timeout_s} s"
      exit 1
    fi
    sleep 1
  done
  summary "ok: the console shows '$1'"
}

wait_for_log "$boot_marker"

if [ ${#vsock[@]} -gt 0 ]; then
  if ! bun run --cwd "$root" --silent ci:write-shutdown-request |
    socat -t 10 - "VSOCK-CONNECT:3:$vsock_port" > /dev/null; then
    summary "FAIL: the agent took no shutdown request on vsock port $vsock_port"
    exit 1
  fi
  summary "ok: the agent took the shutdown request"
  expected_line='powering off'
else
  expected_line='fatal: vsock listen'
fi

deadline=$((SECONDS + timeout_s))
while kill -0 "$qemu_pid" 2> /dev/null; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    summary "FAIL: QEMU still ran ${timeout_s} s after the boot marker"
    exit 1
  fi
  sleep 1
done

status=0
wait "$qemu_pid" || status=$?
qemu_pid=
if [ "$status" -ne 0 ]; then
  summary "FAIL: QEMU exited with status $status"
  exit 1
fi
if ! grep -qF "$expected_line" "$log"; then
  summary "FAIL: QEMU exited, but the console never showed '$expected_line'"
  exit 1
fi
summary "ok: the agent ended the guest and QEMU exited with status 0"
