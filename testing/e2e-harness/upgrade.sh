#!/bin/bash
# A disposable GitHub runner gives each release host storage of its own: an XFS filesystem, or with
# IMP_STORAGE_BACKEND=zfs the datasets that IMP_ZFS_ROOT and IMP_ZFS_RECEIVER_ROOT name, each on its
# own pool.
set -Eeuo pipefail
trap 'echo "Upgrade rehearsal failed at line $LINENO" >&2' ERR

# shellcheck source=testing/e2e-harness/release-host.sh
source "${BASH_SOURCE[0]%/*}/release-host.sh"
require_runner
pull_images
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
    remove_host "$host" || exit 1
  done
  docker network rm "$network" > /dev/null
  rm -rf --one-file-system "$root"
  exit "$status"
}
trap cleanup EXIT

docker network create --subnet 10.100.0.0/24 "$network"
make_storage "$sender" "${IMP_ZFS_ROOT:-}"
make_storage "$receiver" "${IMP_ZFS_RECEIVER_ROOT:-}"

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
  if [ "$host" = "$receiver" ]; then address=10.100.0.11; fi
  run_impd "$host" "$image" --network "$network" --ip "$address" \
    -v "$root/jailer:/opt/upgrade-jailer:ro" -e IMP_JAILER_BIN=/opt/upgrade-jailer \
    -e IMP_MOVE_TEST_CIDR=10.100.0.0/24 -e IMP_PEER_URL="http://$address:7070" \
    -e IMP_BOOT_TEMPLATES=false
}

start_host() {
  run_host "$@"
  wait_for_image "$1"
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

# Lists every row and every imp file of the sender, and on ZFS each dataset and snapshot. The
# database keeps the WAL that the cut left.
list_data() {
  docker run --rm --network none -v "$root/$sender:/var/lib/imp" "$candidate" \
    sqlite3 -batch -bail -init /dev/null -cmd '.output /dev/null' \
    -cmd '.dbconfig no_ckpt_on_close on' -cmd '.output stdout' /var/lib/imp/db/imp.sqlite .dump
  sudo find "$root/$sender/imps" -printf '%P %y %s %T@ %i\n' | sort
  if [ "$storage" = zfs ]; then
    sudo zfs list -H -r -t filesystem,snapshot -o name,guid "${datasets[$sender]}"
  fi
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

list_images() {
  impz images list | jq -S 'map(select(.name | IN("web", "web-again", "golden"))) | sort_by(.name)'
}

check_images() {
  list_images | diff "$root/images" -
  echo "The host lists the same images"
}

list_host() {
  impz list | jq -c 'map({id,name,state}) | sort'
  docker exec "$sender" find /var/lib/imp/db-copies
}

# Runs deploy/upgrade.sh on the sender, with its host files in <folder>. Docker stands in for the
# Podman and the systemd of a host, under the container name that the script expects.
run_script() (
  files=$1
  # the sourced script would take the folder as its own argument
  shift
  mkdir "$files"
  printf 'IMP_HOST_IMAGE=%s\nIMP_STORAGE_BACKEND=%s\nIMP_ZFS_ROOT=%s\n' \
    "$candidate" "$storage" "${datasets[$sender]:-}" > "$files/imp-host.env"
  export IMP_HOST_ENV_FILE="$files/imp-host.env" IMP_HOST_UNIT_FILE="$files/imp-host.service"
  export IMP_HOST_SECCOMP_FILE="$files/imp-host.seccomp.json"
  export IMP_DOCKER_PROXY_UNIT_FILE="$files/imp-docker-proxy.service"
  podman() {
    local -a arguments=("${@/#imp-host/$sender}")
    case "$1 $2" in
      'container exists') docker container inspect "$sender" > /dev/null ;;
      'pull -q') ;;
      *) docker "${arguments[@]/#\/var\/lib\/imp:/$root/$sender:}" ;;
    esac
  }
  systemctl() {
    echo "$*" >> "$files/systemctl-calls"
    case "$1" in
      stop) stop_sender ;;
      restart)
        [ -s "$IMP_HOST_UNIT_FILE" ]
        [ -s "$IMP_HOST_SECCOMP_FILE" ]
        # the name that the later checks read the copy by
        sudo cp -p "$root/$sender/db-copies/${copy##*/}" "$root/$sender/db-copies/rehearsal.sqlite"
        check_records baseline
        start_host "$sender" "$candidate"
        ;;
    esac
  }
  curl() { docker exec "$sender" curl "$@"; }
  # shellcheck disable=SC2032,SC2033 # sudo runs the programs, never these functions
  mount() { sudo mount "$@"; }
  # shellcheck disable=SC2032,SC2033,SC2329
  umount() { sudo umount "$@"; }
  # shellcheck source=deploy/upgrade.sh
  source deploy/upgrade.sh
)

check_script_refused() {
  local line=$1 files=$root/refused
  list_host > "$root/before"
  # Inside an if, bash would ignore the set -e of the script, so it runs as a job.
  (
    trap - ERR
    run_script "$files"
  ) > "$root/upgrade.log" 2>&1 &
  if wait "$!"; then
    echo "::error::upgrade.sh went on while a move was open"
    return 1
  fi
  cat "$root/upgrade.log"
  grep -F "$line" "$root/upgrade.log" > /dev/null
  list_host > "$root/after"
  cmp "$root/before" "$root/after"
  if [ "$(ls "$files")" != imp-host.env ]; then
    echo "::error::upgrade.sh changed the host before it refused"
    return 1
  fi
  echo "The refused upgrade.sh put no imp to sleep, copied no database and installed no unit"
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
impz checkpoints pin active saved > /dev/null
impz create removed > /dev/null
impz checkpoints create removed kept > /dev/null
impz checkpoints pin removed kept > /dev/null
impz remove removed > /dev/null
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

echo "Add two images, alias both, pin one, and make a template"
busybox=$(bun -e 'import { E2E_IMAGES } from "./testing/e2e-harness/src/e2e-images"; console.log(E2E_IMAGES.busybox)')
impz images add "$busybox" --name web > /dev/null
impz images add "$busybox" --name web-again > /dev/null
impz images alias stable web > /dev/null
impz images alias canary web-again > /dev/null
impz images pin web > /dev/null
impz templates create halted golden > /dev/null
check_state halted "$halted" stopped
list_images | tee "$root/images"
jq -e 'map([.source, .pinned, .aliases]) ==
  [["imp", false, []], ["oci", true, ["stable"]], ["oci", false, ["canary"]]]' "$root/images" > /dev/null

echo "Upgrade through upgrade.sh, and exercise retained guests and checkpoint bytes"
run_script "$root/host"
check_state resting "$resting" sleeping
check_state active "$active" sleeping
check_guests
check_images
impz create aliased --image stable > /dev/null
impz get aliased | jq -e '.image == "web"' > /dev/null
impz remove aliased > /dev/null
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
# On ZFS the script mounts the dataset itself, which needs the privileges of a host.
offline=(--rm --network none)
if [ "$storage" = zfs ]; then offline+=(--privileged); fi
docker run "${offline[@]}" -v "$root/$sender:/var/lib/imp" \
  -e STORAGE="$storage" -e DATASET="${datasets[$sender]:-}" \
  "$candidate" bash -ec '
    printf "IMP_STORAGE_BACKEND=%s\nIMP_ZFS_ROOT=%s\n" "$STORAGE" "$DATASET" > /tmp/host.env
    export IMP_HOST_ENV_FILE=/tmp/host.env
    systemctl() { [ "$*" = "stop imp-host" ] || [ "$*" = "start imp-host" ]; }
    source /usr/local/share/imp/deploy/restore-db.sh /var/lib/imp/db-copies/rehearsal.sqlite
  '
start_host "$sender" "$release"
impz list | jq -e 'all(.[]; .name != "comparison")' > /dev/null
check_images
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

echo "Refuse upgrade.sh while the release runs with the move open"
start_host "$sender" "$release"
impz start active > /dev/null
check_script_refused "imp halted ($halted) is moving to another host"
impz stop active > /dev/null

echo "Settle the move on the release"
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
    jq -e --arg id "$pending" 'any(.[]; (.impID // .impId) == $id and .kind == "imp.create" and .state == "succeeded")'
}
wait_for "the create of pending to succeed on the release" is_pending_made

echo "Upgrade with an unfinished image build"
docker exec "$sender" mkdir /tmp/build
docker exec -i "$sender" tee /tmp/build/Dockerfile <<< "FROM $busybox
RUN sleep 3600"
docker exec -d "$sender" impz images build /tmp/build --name unfinished
wait_for "a running image builder" check_records building
docker kill "$sender"
docker rm "$sender"
start_host "$sender" "$candidate"
wait_for "the candidate to remove the image builder" check_records recovered
check_images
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
