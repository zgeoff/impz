#!/bin/bash
# A disposable GitHub runner mounts a separate XFS filesystem for each release host.
set -Eeuo pipefail
trap 'echo "Upgrade rehearsal failed at line $LINENO" >&2' ERR

[ "$GITHUB_EVENT_NAME" = workflow_dispatch ]
[ "$RUNNER_ENVIRONMENT" = github-hosted ]
[ "$GITHUB_REPOSITORY" = zgeoff/impz ]
[ "$(git rev-parse HEAD)" = "$GITHUB_SHA" ]
scripts/ci/check-kvm.sh

version=9.0.0-rc.16
published=ghcr.io/zgeoff/imp-host:$version
docker pull "$published"
release=$(docker image inspect -f '{{.Id}}' "$published")
candidate=$(docker image inspect -f '{{.Id}}' "imp-upgrade:$GITHUB_SHA")
[ "$release" != "$candidate" ]
echo "Release $release, candidate $candidate"
for binary in impd impz; do
  [ "$(docker run --rm "$release" "$binary" --version)" = "$version" ]
done
(cd x86-guest && sha256sum vmlinux imp-system.squashfs) > .cache/ci/guest-sums
scripts/release/check-release-image.sh "$candidate" "$(jq -r .version package.json)" .cache/ci/guest-sums

root=$(mktemp -d /var/tmp/upgrade.XXXXXXXX)
network=$(basename "$root")
sender=$network-a
receiver=$network-b
export UPGRADE_NETWORK="$network"
export UPGRADE_ROOT="$root"

cleanup() {
  local status=$?
  trap - EXIT ERR
  set +e
  for host in "$sender" "$receiver"; do
    docker unpause "$host" > /dev/null 2>&1
    if [ "$status" != 0 ]; then docker logs --tail 80 "$host" >&2; fi
    docker rm -f "$host" > /dev/null 2>&1
    if mountpoint -q "$root/$host"; then
      sudo umount "$root/$host" || exit 1
    fi
  done
  docker network rm "$network" > /dev/null
  rm -rf --one-file-system "$root"
  exit "$status"
}
trap cleanup EXIT

docker network create --subnet 10.100.0.0/24 "$network"
for host in "$sender" "$receiver"; do
  mkdir "$root/$host"
  truncate -s 64G "$root/$host.xfs"
  docker run --rm -v "$root:/work" "$release" mkfs.xfs -q -m reflink=1 "/work/$host.xfs"
  sudo mount -o loop,nosuid "$root/$host.xfs" "$root/$host"
done

# Keep the boot step open until we cut power. The trigger lives in the old container alone.
cat > "$root/jailer" << 'EOF'
#!/bin/bash
set -eu
if [ -f /tmp/hold-boot ]; then
  touch /tmp/boot-entered
  exec sleep 300
fi
exec /usr/local/bin/jailer "$@"
EOF
chmod +x "$root/jailer"

run_host() {
  local host=$1 image=$2 address=10.100.0.10
  local -a privileges
  if [ "$host" = "$receiver" ]; then address=10.100.0.11; fi
  docker run --rm "$image" cat /usr/local/share/imp/deploy/imp-host.seccomp.json > "$root/seccomp"
  bun testing/e2e-harness/src/upgrade/read-privileges.ts |
    sed "s|^seccomp=.*|seccomp=$root/seccomp|" > "$root/privileges"
  mapfile -t privileges < "$root/privileges"
  [ "${#privileges[@]}" -gt 0 ]
  docker run -d --name "$host" --hostname "$host" "${privileges[@]}" \
    --network "$network" --ip "$address" \
    -v "$root/$host:/var/lib/imp" -v "$root/jailer:/opt/upgrade-jailer:ro" \
    -e IMP_E2E=1 -e IMP_MOVE_TEST_CIDR=10.100.0.0/24 -e IMP_PEER_URL="http://$address:7070" \
    -e IMP_DEFAULT_IMAGE=ubuntu -e IMP_DEFAULT_MEMORY_MIB=512 -e IMP_DEFAULT_DISK_GIB=4 \
    -e IMP_BUILD_MEMORY_MIB=1024 -e IMP_BUILD_DISK_GIB=8 \
    -e IMP_RAM_BUDGET_MIB=4096 -e IMP_IDLE_TIMEOUT_S=3600 -e IMP_BOOT_TEMPLATES=false \
    -e IMP_JAILER_BIN=/opt/upgrade-jailer "$image"
}

start_host() {
  local host=$1
  run_host "$@"
  local deadline=$((SECONDS + 300))
  until docker exec "$host" impz images list 2> /dev/null | jq -e 'any(.[]; .name == "ubuntu")' > /dev/null; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 2
  done
}

stop_sender() {
  local image status
  image=$(docker inspect --format '{{.Image}}' "$sender")
  docker stop -t 120 "$sender"
  if [ "$image" = "$candidate" ]; then
    status=$(docker inspect --format '{{.State.ExitCode}}' "$sender")
    if [ "$status" != 0 ]; then
      echo "The candidate stopped with exit status $status" >&2
      return 1
    fi
    docker logs "$sender" > "$root/sender.log" 2>&1
    bun testing/e2e-harness/src/upgrade/check-turn-log.ts < "$root/sender.log"
    echo "No nested waits through sender shutdown"
  fi
  docker rm "$sender"
}

impz() {
  docker exec "$sender" impz "$@"
}

check_state() {
  local observed
  observed=$(impz get "$1" | jq -ce '{id,state}')
  if ! jq -e --arg id "$2" --arg state "$3" '.id == $id and .state == $state' <<< "$observed" > /dev/null; then
    echo "Expected $1 ($2) to be $3, observed $observed" >&2
    return 1
  fi
}

check_file() {
  local value
  value=$(impz exec "$1" -- cat "$2")
  [ "$value" = "$3" ] || {
    echo "Unexpected $2 on $1" >&2
    return 1
  }
}

read_boot() {
  local boot
  boot=$(impz exec "$1" -- cat /proc/sys/kernel/random/boot_id) || return 1
  if [[ ! $boot =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    echo "Invalid boot ID on $1" >&2
    return 1
  fi
  echo "$boot"
}

check_cold_starts() {
  local resting_after active_after previous
  impz start resting > /dev/null || return 1
  resting_after=$(read_boot resting) || return 1
  impz start active > /dev/null || return 1
  active_after=$(read_boot active) || return 1
  if [ "$resting_after" = "$active_after" ]; then
    echo "Both guests reported the same rollback boot ID $active_after" >&2
    return 1
  fi
  for previous in "$active_boot" "$resting_boot" "$last_active_boot" "$last_resting_boot" "$untouched_boot"; do
    if [ "$resting_after" = "$previous" ] || [ "$active_after" = "$previous" ]; then
      echo "Expected two cold starts after rollback, reused boot ID $previous" >&2
      return 1
    fi
  done
}

check_guests() {
  check_state untouched "$untouched" sleeping
  check_state halted "$halted" stopped
  impz checkpoints list active | jq -e --arg id "$checkpoint" 'any(.[]; .id == $id and .label == "saved")' > /dev/null
  check_file resting /var/lib/rehearsal-marker resting
  check_file active /var/lib/rehearsal-marker active
  impz start halted > /dev/null
  check_file halted /var/lib/rehearsal-marker halted
  impz stop halted > /dev/null
}

check_records() {
  sudo "$(command -v bun)" testing/e2e-harness/src/upgrade/check-records.ts \
    "$root/$sender" "$active" "$checkpoint" "$@"
}

# Lists every row and every imp file of the sender. Its database keeps the WAL that the cut left.
list_data() {
  docker run --rm --network none -v "$root/$sender:/var/lib/imp" "$candidate" \
    sqlite3 -batch -bail -init /dev/null -cmd '.output /dev/null' \
    -cmd '.dbconfig no_ckpt_on_close on' -cmd '.output stdout' /var/lib/imp/db/imp.sqlite .dump
  sudo find "$root/$sender/imps" -printf '%P %y %s %T@ %i\n' | sort
}

wait_for() {
  local what=$1 deadline=$((SECONDS + 240)) host
  shift
  until "$@" > /dev/null 2>&1; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "Expected $what" >&2
      for host in "$sender" "$receiver"; do
        echo "Observed guests on $host" >&2
        docker exec "$host" impz list | jq 'map({id,name,state})' >&2 || true
      done
      check_records diagnose
      return 1
    fi
    sleep 1
  done
}

# Starts the candidate on the stopped sender, which has to name the open work, exit and change nothing.
check_refused() {
  local line=$1 probe_exit=$2
  list_data > "$root/before"
  run_host "$sender" "$candidate"
  names_work() { docker logs "$sender" 2>&1 | grep -F "$line"; }
  wait_for "the candidate to say: $line" names_work
  wait_for "the candidate to exit" "$probe_exit"
  docker rm -f "$sender"
  list_data > "$root/after"
  cmp "$root/before" "$root/after"
  echo "The refused upgrade changed no row and no imp file"
}

echo "Seed the released host"
start_host "$sender" "$release"
for name in active resting halted untouched; do
  impz create "$name" > /dev/null
  impz exec "$name" -- sh -c "echo $name > /var/lib/rehearsal-marker && sync"
done
untouched=$(impz get untouched | jq -er .id)
active=$(impz get active | jq -er .id)
resting=$(impz get resting | jq -er .id)
halted=$(impz get halted | jq -er .id)
impz exec active -- sh -c 'echo earlier > /var/lib/rehearsal-marker && sync'
checkpoint=$(impz checkpoints create active saved | jq -er .id)
impz exec active -- sh -c 'echo active > /var/lib/rehearsal-marker && sync'
active_boot=$(read_boot active)
resting_boot=$(read_boot resting)
untouched_boot=$(read_boot untouched)
impz sleep untouched > /dev/null
check_state untouched "$untouched" sleeping
impz sleep resting > /dev/null
impz stop halted > /dev/null
check_state active "$active" running
check_state resting "$resting" sleeping
check_state halted "$halted" stopped

echo "Sleep the last running guest and take the upgrade copy"
impz sleep active > /dev/null
began=$(date +%s)
impz system copy-database rehearsal | jq -e \
  '.integrity == "ok" and .path == "/var/lib/imp/db-copies/rehearsal.sqlite"' > /dev/null
stop_sender
# Record the legacy database with the candidate's SQLite before it migrates the host.
docker run --rm --network none -v "$root/$sender:/var/lib/imp" "$candidate" \
  bash /usr/local/share/imp/deploy/lib/record-upgrade-copy.sh \
  /var/lib/imp/db-copies/rehearsal.sqlite "$began" "${candidate#sha256:}"
check_records baseline

echo "Upgrade and exercise retained guests and checkpoint bytes"
start_host "$sender" "$candidate"
check_state resting "$resting" sleeping
check_state active "$active" sleeping
check_guests
check_file active /proc/sys/kernel/random/boot_id "$active_boot"
check_file resting /proc/sys/kernel/random/boot_id "$resting_boot"
echo "Fork the running guest by disk and by memory"
impz fork active disk-copy > /dev/null
impz get disk-copy | jq -e '.state == "running"' > /dev/null || {
  echo 'Expected disk-copy to be running after a disk fork' >&2
  exit 1
}
check_file disk-copy /var/lib/rehearsal-marker active
impz remove disk-copy > /dev/null
impz exec active -- sh -c 'echo resident > /dev/shm/fork-marker'
impz fork --memory active memory-copy > /dev/null
impz get memory-copy | jq -e '.state == "sleeping"' > /dev/null
check_file memory-copy /dev/shm/fork-marker resident
impz remove memory-copy > /dev/null
check_file active /proc/sys/kernel/random/boot_id "$active_boot"
impz checkpoints restore active "$checkpoint" > /dev/null
check_file active /var/lib/rehearsal-marker earlier
# Restoring the database leaves disks as the candidate last wrote them.
impz exec active -- sh -c 'echo active > /var/lib/rehearsal-marker && sync'
impz create comparison > /dev/null
impz stop comparison > /dev/null
check_records candidate
# Restoring a checkpoint rebooted active. Neither that boot nor the original may resume.
last_active_boot=$(read_boot active)
last_resting_boot=$(read_boot resting)
impz exec active -- sh -c 'echo changed > /var/lib/candidate-write && sync'
impz exec resting -- sh -c 'echo retained > /var/lib/candidate-write && sync'

echo "Restore the release image and database before allowing any move"
stop_sender
# Run the restore offline in a container with only the disposable data and no service manager.
docker run --rm --network none -v "$root/$sender:/var/lib/imp" \
  "$candidate" bash -ec '
    echo IMP_STORAGE_BACKEND=xfs > /tmp/host.env
    export IMP_HOST_ENV_FILE=/tmp/host.env
    systemctl() { [ "$*" = "stop imp-host" ] || [ "$*" = "start imp-host" ]; }
    source /usr/local/share/imp/deploy/restore-db.sh /var/lib/imp/db-copies/rehearsal.sqlite
  '
start_host "$sender" "$release"
impz list | jq -e 'all(.[]; .name != "comparison")' > /dev/null
# The database copy points at memory the candidate consumed. Only untouched can resume it.
check_state resting "$resting" stopped
check_state active "$active" stopped
check_cold_starts
check_guests
check_file active /var/lib/candidate-write changed
check_file resting /var/lib/candidate-write retained
check_file untouched /proc/sys/kernel/random/boot_id "$untouched_boot"
check_file untouched /var/lib/rehearsal-marker untouched
impz stop untouched > /dev/null
impz checkpoints restore active "$checkpoint" > /dev/null
check_file active /var/lib/rehearsal-marker earlier

echo "Refuse the upgrade while a move is open"
start_host "$receiver" "$release"
impz start halted > /dev/null
impz exec halted -- sh -c 'dd if=/dev/urandom of=/var/lib/rehearsal-fill bs=1M count=512 2>/dev/null && sync'
impz stop halted > /dev/null
bun testing/e2e-harness/src/upgrade/cut-sender.ts
docker rm "$sender"
check_records offered
# The entrypoint starts an impd that failed again, so its log shows the exit.
logs_exit() { docker logs "$sender" 2>&1 | grep -F 'entrypoint: impd exited with 1'; }
check_refused "imp halted ($halted) is moving to another host" logs_exit
grep -q '^INSERT INTO move_send_tickets ' "$root/before"

echo "Settle the move on the release"
start_host "$sender" "$release"
docker unpause "$receiver"
has_halted() {
  docker exec "$receiver" impz get halted | jq -e --arg id "$halted" '.state == "stopped" and .id == $id'
}
wait_for "halted stopped on the receiver" has_halted
wait_for "the sender to end its part of the move" check_records settled

echo "Refuse the upgrade while a create of the release is open"
docker exec "$sender" touch /tmp/hold-boot
docker exec -d "$sender" impz create pending
wait_for "the jailer to start during create" docker exec "$sender" test -f /tmp/boot-entered
docker kill "$sender"
docker rm "$sender"
check_records interrupted
pending=$(sudo jq -er .pending.target_id "$root/$sender/interrupted.json")
# The entrypoint checks the database before it starts impd, so the refusal ends the container.
has_exited() { [ "$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$sender")" = 'exited 1' ]; }
check_refused "imp pending ($pending) has the open imp.create" has_exited
grep '^INSERT INTO operations ' "$root/before" | grep -F "$pending" > /dev/null

echo "Settle the create on the release"
start_host "$sender" "$release"
is_pending_made() {
  impz operations list |
    jq -e --arg id "$pending" 'any(.[]; .impId == $id and .kind == "imp.create" and .state == "succeeded")'
}
wait_for "the create of pending to succeed on the release" is_pending_made

echo "Upgrade with an unfinished image build"
busybox=$(bun -e 'import { E2E_IMAGES } from "./testing/e2e-harness/src/e2e-images"; console.log(E2E_IMAGES.busybox)')
docker exec "$sender" mkdir /tmp/build
docker exec -i "$sender" tee /tmp/build/Dockerfile <<< "FROM $busybox
RUN sleep 3600"
docker exec -d "$sender" impz images build /tmp/build --name unfinished
wait_for "a running image builder" check_records building
docker kill "$sender"
docker rm "$sender"
start_host "$sender" "$candidate"
wait_for "the candidate to remove the image builder" check_records recovered
impz start pending > /dev/null
impz exec pending -- true
docker exec "$receiver" impz start halted > /dev/null
received=$(docker exec "$receiver" impz exec halted -- cat /var/lib/rehearsal-marker)
[ "$received" = halted ]
# A database-only clone has no guest files and no daemon that could boot a second owner.
stop_sender
echo "Check whether restore refuses the old sender after handover"
probe=testing/e2e-harness/src/upgrade/check-refusal.ts
sudo "$(command -v bun)" "$probe" "$root/$sender" prepare
docker run --rm --network none -e SAVED_IMP="$halted" -v "$root/$sender/probe:/var/lib/imp" \
  "$candidate" bash -ec '
    echo IMP_STORAGE_BACKEND=xfs > /tmp/host.env
    export IMP_HOST_ENV_FILE=/tmp/host.env
    systemctl() { [ "$*" = "stop imp-host" ] || [ "$*" = "start imp-host" ]; }
    export -f systemctl
    if bash /usr/local/share/imp/deploy/restore-db.sh /var/lib/imp/db-copies/rehearsal.sqlite > /tmp/result 2>&1; then
      echo "::error::Restore accepted a copy predating handover of $SAVED_IMP"
      exit 1
    fi
    cat /tmp/result
    # The first restore consumed the receipt. A missing receipt alone cannot pass this test.
    grep -Fx "restore-db: imp halted ($SAVED_IMP) was handed over after the copy" /tmp/result
  '
sudo "$(command -v bun)" "$probe" "$root/$sender" verify
echo "The upgrade, rollback, open move and create refusals, recovery and handover refusal passed"
