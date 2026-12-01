#!/bin/bash
# Run checks 1, 2, 3, 4 and 6 of the vz save and restore spike
# (docs/design/spikes/vz-save-restore/) on an Apple Silicon Mac:
#
#   host/imp-vz/spike/run-spike.sh GUEST_DIR MEMORY_MIB [FILL_MIB]
#
# GUEST_DIR holds Image-arm64 and imp-system-arm64.squashfs, from the
# arm64-guest artifact of a CI run on main, and user.ext4, the arm64 base
# image's root filesystem as ext4. The script boots a guest of MEMORY_MIB,
# starts a counter in it, optionally fills FILL_MIB of the guest's /dev/shm
# with random data, saves it, kills the helper, restores the save in a new
# helper, and checks the counter's PID, the counter, the boot ID, vsock and
# the network. Then it replaces the running VM's NIC and checks the network
# again. Each run gets a new folder under GUEST_DIR/runs, and the script
# deletes nothing.
set -euo pipefail

if [ $# -lt 2 ] || [ $# -gt 3 ]; then
  echo "usage: $0 GUEST_DIR MEMORY_MIB [FILL_MIB]" >&2
  exit 2
fi
guest=$(cd "$1" && pwd) mem=$2 fill=${3:-0}
here=$(cd "$(dirname "$0")/.." && pwd)

(cd "$here" && go build -o bin/imp-vz . && go build -o bin/spike ./spike)
codesign -f -s - --entitlements "$here/imp-vz.entitlements" "$here/bin/imp-vz" 2> /dev/null
spike=$here/bin/spike

mkdir -p "$guest/runs"
run=$(mktemp -d "$guest/runs/run.XXXXXX")
cp -c "$guest/user.ext4" "$run/user.ext4"
echo "run dir: $run"

stop_vm() {
  "$spike" call "$run" PUT /actions '{"action":"stop"}' 2> /dev/null || true
}
fail() {
  echo "FAIL: $*" >&2
  exit 1
}
# Any exit, a failed command under set -e included, stops the guest.
trap stop_vm EXIT

cmdline="console=hvc0 loglevel=5 panic=1 root=/dev/vdb rootfstype=squashfs ro init=/imp-agent"
cmdline+=" imp.id=spike imp.hostname=spike imp.ip=10.0.0.2/30 imp.gw=10.0.0.1 imp.dns=10.0.0.1"
"$spike" launch "$run" > /dev/null
"$spike" call "$run" PUT /machine "{\"vcpus\":2,\"memoryMib\":$mem,\"kernel\":\"$guest/Image-arm64\",\
\"cmdline\":\"$cmdline\",\"disks\":[{\"path\":\"$run/user.ext4\"},\
{\"path\":\"$guest/imp-system-arm64.squashfs\",\"readOnly\":true}],\"mac\":\"06:00:0a:00:00:02\"}"
"$spike" call "$run" PUT /actions '{"action":"start"}'
"$spike" wait "$run" 90 > /dev/null || fail "check 1: the agent never answered"
# The guest's shell runs these scripts, so the host shell leaves them as they are.
guest_devices=$(
  cat << 'GUEST'
echo "$(grep -c "^/dev/vda /user " /proc/mounts) $(cat /sys/class/net/eth0/address)"
GUEST
)
guest_counter=$(
  cat << 'GUEST'
setsid sh -c 'i=0; while :; do i=$((i+1)); echo $i > /run/counter; sleep 1; done' < /dev/null > /dev/null 2>&1 &
echo $! > /run/counter.pid
GUEST
)
guest_state=$(
  cat << 'GUEST'
echo "$(cat /run/counter.pid) $(cat /run/counter) $(cat /proc/sys/kernel/random/boot_id)"
GUEST
)

devices=$("$spike" exec "$run" "$guest_devices")
[ "$devices" = "1 06:00:0a:00:00:02" ] || fail "check 1: expected the user disk on /dev/vda and the MAC, got: $devices"
echo "ok: check 1, a ${mem} MiB guest boots, with the user disk on /dev/vda and the configured MAC"

# the counter runs in its own session, so the agent's exec leaves it running
"$spike" exec "$run" "$guest_counter"
if [ "$fill" -gt 0 ]; then
  # the user's container has the guest's memory limit; the agent's own cgroup has 32 MiB
  "$spike" exec-inner "$run" "dd if=/dev/urandom of=/dev/shm/fill bs=1M count=$fill 2> /dev/null"
fi
sleep 2
before=$("$spike" exec "$run" "$guest_state")
read -r pid count boot <<< "$before"

mkdir "$run/mem"
"$spike" call "$run" PUT /actions '{"action":"pause"}'
"$spike" call "$run" PUT /save "{\"path\":\"$run/mem/mem\"}" || fail "check 10: the save failed"
echo "save file: $(du -m "$run/mem/mem" | cut -f1) MiB"

kill -9 "$(cat "$run/helper.pid")"
sleep 0.3
mkdir "$run/old"
mv "$run/control.sock" "$run/vsock.sock" "$run/old/"
"$spike" launch "$run" > /dev/null
"$spike" call "$run" PUT /machine "$(cat "$run/mem/config")"
"$spike" call "$run" PUT /restore "{\"path\":\"$run/mem/mem\"}" || fail "check 2: the restore failed"
"$spike" call "$run" PUT /actions '{"action":"resume"}'

sleep 2
after=$("$spike" exec "$run" "kill -0 $pid && echo \"\$(cat /run/counter) \$(cat /proc/sys/kernel/random/boot_id)\"") ||
  fail "check 2: the counter's process $pid is gone"
read -r count2 boot2 <<< "$after"
[ "$boot2" = "$boot" ] || fail "check 2: the boot ID changed"
[ "$count2" -gt "$count" ] || fail "check 2: the counter stopped at $count2, from $count before the save"
echo "ok: check 2, PID $pid kept, counter $count then $count2, boot ID kept"
"$spike" exec "$run" 'ping -c 2 -W 2 10.0.0.1 > /dev/null' || fail "check 3: no ping to the gateway"
echo "ok: check 3, vsock and the network work after the restore"

"$spike" call "$run" PUT /network
"$spike" exec "$run" 'ping -c 2 -W 2 10.0.0.1 > /dev/null' || fail "check 6: no ping after the NIC swap"
echo "ok: check 6, the NIC took a new socketpair"

echo "passed"
