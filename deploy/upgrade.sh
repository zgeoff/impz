#!/bin/bash
# Upgrade the imp host to a new release image without losing imps.
#
#   deploy/upgrade.sh
#
# A host on an older release gets this script, with the deploy/lib/host-env.sh
# it sources, from the new image, not from its own release:
#
#   podman run --rm <new image> tar -cf - -C /usr/local/share/imp deploy | tar -xf -
#   deploy/upgrade.sh
#
# The unit runs imp-host with Podman. A host whose imp-host runs under Docker,
# as the releases before did, moves to Podman here: step 3 says how.
#
# 1. Pulls the image with Podman: this script's own release, unless
#    IMP_HOST_IMAGE (the environment, then the env file) names another. When a
#    Podman host already runs it, step 3 still installs the image lines and
#    files and retires imp-docker-proxy, and restarts nothing else. Refuses an
#    image that the restarted unit would not run (drop-ins count), and an env
#    file with IMP_HOST_IMAGE= empty. Refuses an image whose imp.host-contract
#    is not no-docker: it needs a Docker socket, which a Podman host does not
#    give. Reads the image's seccomp profile and unit; one it cannot read, or
#    reads empty, stops the upgrade here, and so does a unit that does not run
#    Podman. Refuses a host with an open move, or with open work of a kind that
#    the image's release dropped, and names each imp and how to settle its work.
# 2. Sleeps every awake imp through the API, one at a time, and stops on the
#    first that fails: the host keeps running the old image, untouched.
#    Stopping the container would sleep them too, but within its 120 s.
#    Then copies impd's database with `impz system copy-database` and prints where the copy
#    is and how to go back to it with deploy/restore-db.sh: an older impd
#    refuses a database that a newer one has migrated. A failed copy stops the
#    upgrade too, unless IMP_SKIP_DB_COPY=1.
# 3. On a Docker host: stops imp-host with the old unit, removes its container,
#    stops and disables imp-docker-proxy, whose unit becomes .bak-<time>, and
#    with IPv6 removes Docker's imp-host network, so the new unit's Podman
#    makes its own on the same /64 and bridge. Then, on any host, installs the
#    image's seccomp profile and systemd unit by rename, keeping a changed unit
#    as .bak-<time>, stops and disables an imp-docker-proxy that a Podman host
#    still has, as on a Docker host, and starts or restarts imp-host on the new
#    image and waits for impd. /var/lib/imp and the env file's values stay, and
#    so does Docker. Local changes to a unit belong in a drop-in
#    (imp-host.service.d/), which stays. First, an env file line
#    IMP_HOST_IMAGE=...:latest, as every env file had before the units named
#    their release, is the old template's, not a pin: it becomes a comment, and
#    the file before is kept as .bak-<time>. Installed units and files lose the
#    release-please marker lines.
# 4. Prints how to roll back, how many imps will boot cold and how many run
#    outdated parts, then lists the imps: a NOTE says which boot cold on
#    their next wake, and why.
#
# Needs podman, curl and jq on the host, and docker to move a Docker host.
#
# Env: IMP_HOST_IMAGE (default: from IMP_HOST_ENV_FILE, else this script's
#      release) must be the image the unit runs.
#      IMP_HOST_ENV_FILE defaults to /etc/imp/imp-host.env.
#      IMP_HOST_UNIT_FILE defaults to /etc/systemd/system/imp-host.service,
#      IMP_DOCKER_PROXY_UNIT_FILE, the unit a Docker host may still have, to
#      /etc/systemd/system/imp-docker-proxy.service, IMP_HOST_SECCOMP_FILE to
#      /etc/imp/imp-host.seccomp.json.
#      IMP_SKIP_DB_COPY=1 upgrades with no copy of the database.
#      IMP_READY_TIMEOUT_S (default 120) is how long impd gets to answer ready.
set -euo pipefail

# the functions bootstrap.sh and the NixOS module share, beside this script
# in the image and in a checkout; no dirname, which a host may lack, as the
# tool checks below allow
here=${BASH_SOURCE[0]%/*}
[ "$here" != "${BASH_SOURCE[0]}" ] || here=.
host_env=$here/lib/host-env.sh
if [ ! -r "$host_env" ]; then
  echo "upgrade: no $host_env beside this script; take both from the new image: podman run --rm <new image> tar -cf - -C /usr/local/share/imp deploy | tar -xf -, then run deploy/upgrade.sh" >&2
  exit 1
fi
# shellcheck source=deploy/lib/host-env.sh
. "$host_env"

container=imp-host
env_file=${IMP_HOST_ENV_FILE:-/etc/imp/imp-host.env}
unit_file=${IMP_HOST_UNIT_FILE:-/etc/systemd/system/imp-host.service}
proxy_unit_file=${IMP_DOCKER_PROXY_UNIT_FILE:-/etc/systemd/system/imp-docker-proxy.service}
seccomp_file=${IMP_HOST_SECCOMP_FILE:-/etc/imp/imp-host.seccomp.json}
ready_timeout_s=${IMP_READY_TIMEOUT_S:-120}
image_deploy=/usr/local/share/imp/deploy
health=http://127.0.0.1:7070/health
# The image of this script's release, as its units name it; release-please
# bumps it.
readonly release_image=ghcr.io/zgeoff/imp-host:9.0.0-rc.16 # x-release-please-version
# The image line every env file had before the units named their release.
readonly legacy_image_line=IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest

case ${1:-} in
  '') ;;
  --compose)
    echo "upgrade: the Compose recipe is gone, and a systemd unit replaces it: with XFS storage, mount imp's data at /var/lib/imp if it is elsewhere; take imp-host down with docker compose, then run deploy/bootstrap.sh, which installs the unit. Nothing changed." >&2
    exit 1
    ;;
  *)
    echo "usage: $0" >&2
    exit 2
    ;;
esac

# the env file's pin, or nothing: its last non-empty IMP_HOST_IMAGE line
# that is not the legacy one, which migrate_env_file turns into a comment
pinned_image() {
  local line
  line=$(trim_lines "$env_file" | grep -E '^IMP_HOST_IMAGE=.' | grep -vxF "$legacy_image_line" | tail -n 1 || true)
  echo "${line#IMP_HOST_IMAGE=}"
}

# the image to move to: the environment, then the env file's pin, then this
# script's release
read_image() {
  if [ -n "${IMP_HOST_IMAGE:-}" ]; then
    echo "$IMP_HOST_IMAGE"
    return
  fi
  pinned_image | grep . || echo "$release_image"
}

# the IMP_HOST_IMAGE that the Environment= lines of FILE... set, the last
# one winning. A line may set several, each one in double quotes or not.
environment_image() {
  sed -n 's/^Environment=//p' "$@" 2> /dev/null | xargs -n 1 2> /dev/null |
    sed -n 's/^IMP_HOST_IMAGE=//p' | tail -n 1 || true
}

# unit_image UNIT INSTALLED: the image a unit runs after the restart: the env
# file's pin, else the default that UNIT (the new one when the image gives
# it) or a drop-in of INSTALLED sets; empty when none sets one
unit_image() {
  local pin
  pin=$(pinned_image)
  if [ -n "$pin" ]; then
    echo "$pin"
    return
  fi
  environment_image "$1" "$2".d/*.conf
}

# a timestamp for the .bak-<time> files
backup_time() { date +%Y%m%d-%H%M%S; }

# Set once a Docker host's imp-host stops, and as each step of the move
# changes the host, for the rollback steps that format_docker_rollback gives
stopped=
network_removed=
started=
unit_backup=
proxy_backup=

# format_last_step VERB: the rollback step that starts the old impd, with
# systemctl VERB while the database is as that impd left it. Once the new impd
# is ready it has migrated the database, which the old one then refuses; after
# a start that failed, nobody knows yet.
ready=
format_last_step() {
  local start="systemctl $1 $container"
  if [ -z "$restarting" ]; then
    echo "$start"
  elif [ -z "$copy" ]; then
    echo "$start, which works only if the upgrade migrated nothing: it made no copy of the database"
  elif [ -n "$ready" ]; then
    echo "$restore_command, which puts the copy of the database back and starts $container"
  else
    echo "$start, and if the older impd refuses the database, $restore_command, which puts the copy back and starts $container"
  fi
}

# the rollback steps from Podman back to the Docker host, for what the move
# has changed so far
format_docker_rollback() {
  local steps=("systemctl stop $container")
  # Podman makes its network as imp-host starts; the old unit makes Docker's
  [ -z "$network_removed" ] || [ -z "$started" ] || steps+=("podman network rm $HOST_NETWORK")
  [ -z "$unit_backup" ] || steps+=("mv $unit_backup $unit_file")
  [ -z "$proxy_backup" ] || steps+=("mv $proxy_backup $proxy_unit_file")
  steps+=("systemctl daemon-reload")
  # The env file may pin the new image, which Docker would pull and start;
  # the proxy reads the same pin, and the new image has no proxy binary.
  local runs
  runs=$(docker_unit_image)
  [ -z "$runs" ] || steps+=("docker tag $old $runs")
  [ -z "$proxy_backup" ] || steps+=("systemctl enable --now imp-docker-proxy")
  steps+=("$(format_last_step start)")
  local text=${steps[0]} step
  for step in "${steps[@]:1}"; do text+=", then $step"; done
  echo "$text"
}

# the image the Docker unit runs once it is back: the env file's last
# IMP_HOST_IMAGE, else the default that the unit or a drop-in sets
docker_unit_image() {
  local line
  line=$(trim_lines "$env_file" | grep -E '^IMP_HOST_IMAGE=.' | tail -n 1 || true)
  if [ -n "$line" ]; then
    echo "${line#IMP_HOST_IMAGE=}"
    return
  fi
  environment_image "${unit_backup:-$unit_file}" "$unit_file".d/*.conf
}

# what a failed step leaves: the old host running, or, once a Docker host's
# imp-host stops, the steps that bring it back
format_host_state() {
  if [ -n "$stopped" ] && [ "$runtime" = podman ]; then
    echo "imp-host is stopped. $(format_rollback)"
  elif [ -n "$stopped" ]; then
    echo "imp-host is stopped; to roll back to Docker: $(format_docker_rollback)"
  else
    echo "nothing restarted, the host still runs $old"
  fi
}

# rewrite_file PATH AWK_PROGRAM [AWK_ARGS...]: PATH through awk, by rename,
# with the old PATH kept as PATH.bak-<time>, named in $backup. The env file
# holds secrets: the backup is 0600, and the new PATH keeps PATH's mode.
# Exits on a failure, before anything restarts.
rewrite_file() {
  local path=$1
  shift
  backup=$path.bak-$(backup_time)
  if ! { (umask 077 && cp "$path" "$backup") && chmod 600 "$backup" && cp -p "$path" "$path.new" &&
    awk "$@" "$backup" > "$path.new" && mv "$path.new" "$path"; }; then
    rm -f "$path.new"
    echo "upgrade: cannot rewrite $path; $(format_host_state)" >&2
    exit 1
  fi
}

# The legacy line becomes the commented pin, as in the env template: the
# units then run their release's image. Any other value is a pin and stays.
migrate_env_file() {
  trim_lines "$env_file" | grep -qxF "$legacy_image_line" || return 0
  # shellcheck disable=SC2016 # an awk program
  rewrite_file "$env_file" -v q="'" -v legacy="$legacy_image_line" -v pin="# IMP_HOST_IMAGE=$release_image" "$TRIM_AWK"'
    trim($0) == legacy { print pin; next }
    { print }'
  echo "upgrade: $env_file: $legacy_image_line was the old template's line, not a pin; it is a comment now, and the units run their release's image (the file before: $backup)"
}

# The CLI in the running container: impz, or imp in an image from before the
# CLI's rename, which is the old image while its imps go to sleep. Picked
# before the sleeps and again once the host restarts on the new image. A CLI
# from before 9.0.0 has other command names, and prints JSON only with --json.
cli=impz
pick_cli() {
  cli=impz
  "$runtime" exec "$container" impz --version > /dev/null 2>&1 || cli=imp
  if impz ls --help > /dev/null 2>&1; then
    list_json=(ls --json)
    copy_json=(db copy --json)
    info_json=(info --json)
    work_json=()
    list_text=(ls)
  else
    list_json=(list)
    copy_json=(system copy-database)
    info_json=(info)
    work_json=(operations list)
    list_text=(list --human)
  fi
}

impz() {
  "$runtime" exec "$container" "$cli" "$@"
}

list_awake() {
  local imps
  imps=$(impz "${list_json[@]}") || return 1
  jq -r '.[] | select(.state == "running") | .name' <<< "$imps"
}

# Prints a line for each open work of a kind that the new image dropped, as the
# list in that image says. The API calls every create imp.create, so the list
# also names a step that only the dropped kind has. v9.0.0-rc.16 and older
# candidates spell the imp's ID impId. A CLI from before 9.0.0 lists no work,
# and the new impd's own check at its start refuses instead.
list_dropped_work() {
  local dropped work imps
  [ ${#work_json[@]} -gt 0 ] || return 0
  dropped=$(podman run --rm "$image" cat "$image_deploy/lib/dropped-work.json") || return 1
  work=$(impz "${work_json[@]}") || return 1
  imps=$(impz "${list_json[@]}") || return 1
  jq -rs '. as [$dropped, $work, $imps]
    | $work[] | select(.endedAt == null) as $open
    | ($open.impID // $open.impId) as $id
    | $dropped[] | select(.kind == $open.kind and (.step as $step | any($open.steps[]; .name == $step)))
    | (first($imps[] | select(.id == $id) | .name) // "that is gone") as $name
    | "imp \($name) (\($id)) has the open \(.kind) \($open.id): \(.settle)"' <<< "$dropped $work $imps"
}

# Asks the running impd for its open moves, and prints the answer with its HTTP
# status on a line of its own. curl reads the token from its input, so no
# process list shows it.
# shellcheck disable=SC2016 # the container's shell expands it
readonly ask_moves='printf "authorization: Bearer %s\n" "$(cat /var/lib/imp/token)" |
  curl -s -m 60 -H @- -H "content-type: application/json" -d "{}" \
    -w "\n%{http_code}" http://127.0.0.1:7070/rpc/moves/list'

# Prints a line for each open move, with the way to settle it, those included
# that another host took and has not confirmed. An impd that has no such call
# keeps its moves in the tables that query_open_moves reads. A release before
# 9.0.0 leaves the check to the new impd's start.
list_open_moves() {
  local answer
  [ ${#work_json[@]} -gt 0 ] || return 0
  answer=$("$runtime" exec "$container" sh -c "$ask_moves") || return 1
  case ${answer##*$'\n'} in
    200) format_open_moves <<< "${answer%$'\n'*}" ;;
    404) query_open_moves ;;
    *) return 1 ;;
  esac
}

format_open_moves() {
  jq -r '.json[]
    | (if .imp.project then "\(.imp.project)/" else "" end + .imp.name) as $name
    | "imp \($name) (\(.imp.id)) " + (
        if .side == "target" then
          "is arriving from \(.peer) (ticket \(.ticket)): wait until it arrives or is removed"
        elif .phase == "moved" or .phase == "removing" then
          "has moved to \(.peer), and its copy here is not gone yet (ticket \(.ticket)): keep both hosts up until it is"
        else
          "is moving to \(.peer) (ticket \(.ticket)): wait until it has moved, or run impz move \($name) <host> --abort"
        end)'
}

# Prints the same lines from the query in the new image, which the new impd runs
# at its start too. It only reads the database, which the old impd has open. An
# old image without the SQLite client leaves the check to that start.
query_open_moves() {
  local query client
  client=$("$runtime" exec "$container" sh -c 'command -v sqlite3 || true') || return 1
  if [ -z "$client" ]; then
    echo "upgrade: $old has no sqlite3 to look for an open move with; impd looks when it starts on $image" >&2
    return 0
  fi
  query=$(podman run --rm "$image" cat "$image_deploy/lib/open-moves.sql") || return 1
  "$runtime" exec -i "$container" sqlite3 -readonly -batch -bail -init /dev/null \
    -cmd '.timeout 10000' /var/lib/imp/db/imp.sqlite <<< "$query"
}

# Mount the same directory as the stopped daemon. Its old image might not
# contain the SQLite client needed to mark this generation before migration.
record_copy() (
  local directory=/var/lib/imp dataset backend
  backend=$(trim_lines "$env_file" | sed -n 's/^IMP_STORAGE_BACKEND=//p' | tail -n 1)
  case ${backend:-xfs} in
    xfs) ;;
    zfs)
      dataset=$(trim_lines "$env_file" | sed -n 's/^IMP_ZFS_ROOT=//p' | tail -n 1)
      [ -n "$dataset" ] || return 1
      directory=$(mktemp -d) || return 1
      if ! mount -t zfs "$dataset" "$directory"; then
        rmdir "$directory"
        return 1
      fi
      trap 'umount "$directory" && rmdir "$directory" || exit 1' EXIT
      ;;
    *) return 1 ;;
  esac
  podman run --rm -i --network none --pull=never -v "$directory:/var/lib/imp" "$new" bash -s -- "$1" "$2" "$new" < "$here/lib/record-upgrade-copy.sh"
)

# Copies the old impd's database, and prints how to put the copy back: a
# script, since a ZFS host sees neither the copy nor the database
copy=
began=
restore_command=
copy_database() {
  local made
  if [ "${IMP_SKIP_DB_COPY:-}" = 1 ]; then
    echo "upgrade: made no copy of the database (IMP_SKIP_DB_COPY=1)"
    return
  fi
  began=$(date +%s)
  if ! made=$(impz "${copy_json[@]}") ||
    ! copy=$(jq -er 'select(.integrity == "ok") | .path' <<< "$made"); then
    echo "upgrade: cannot copy the database; the host still runs $old. Fix the cause and run again, or upgrade with no copy: IMP_SKIP_DB_COPY=1" >&2
    exit 1
  fi
  if [[ $copy != /var/lib/imp/db-copies/*.sqlite ]]; then
    echo "upgrade: cannot record the upgrade copy for rollback; the host still runs $old" >&2
    exit 1
  fi
}

stop_for_receipt() {
  [ -n "$copy" ] || return 0
  systemctl stop "$container"
  stopped=1
  if ! record_copy "$copy" "$began"; then
    echo "upgrade: cannot record the upgrade copy for rollback; $(format_host_state)" >&2
    exit 1
  fi
  # restore-db.sh reads the storage from the env file, so it gets the one this
  # run read, by a path that works from any folder
  restore_command=$(printf 'bash %q %q' "$(cd "$here" && pwd)/restore-db.sh" "$copy")
  if [ -n "${IMP_HOST_ENV_FILE:-}" ]; then
    restore_command="$(printf 'IMP_HOST_ENV_FILE=%q' "$(realpath -ms "$env_file")") $restore_command"
  fi
  echo "upgrade: copied the database to $copy"
  echo "upgrade: an older impd refuses a database that a newer one migrated, so a rollback puts this copy back. That loses every change to imps and access since. What was removed since stays removed, even where the copy still lists it"
  echo "upgrade: the copy is no way back once an imp in it has moved to another host, and may be none after 7 days"
}

# the counts `impz info` reports; an older impd has none, and the NOTE column
# that follows still names each imp
print_boot_status() {
  local info
  if ! info=$(impz "${info_json[@]}"); then
    echo "upgrade: impz info failed; see the NOTE column below" >&2
    return
  fi
  jq -r '
    if .bootStatus == null then
      "upgrade: this impd does not count cold boots; see the NOTE column below"
    else
      .bootStatus as $status
      | [$status.outdated | to_entries[] | select(.value > 0) | "\(.value) \(.key)"]
      | (if length == 0 then "none" else join(", ") end) as $outdated
      | "upgrade: \($status.coldBoots) imps will boot cold; outdated: \($outdated)"
    end' <<< "$info" || echo "upgrade: could not read impz info; see the NOTE column below" >&2
}

# the runtime that runs imp-host: podman, docker, or nothing when neither
# has the container
find_runtime() {
  if podman container exists "$container" 2> /dev/null; then
    echo podman
  elif command -v docker > /dev/null && docker container inspect "$container" > /dev/null 2>&1; then
    echo docker
  fi
}

# an image id without the sha256: that Docker puts before it and Podman
# does not
image_id() { echo "${1#sha256:}"; }

# The proxy's unit, out of the way on Podman, which gives no Docker: stopped,
# disabled, and kept as .bak-<time>, named in $proxy_backup
retire_proxy_unit() {
  [ -f "$proxy_unit_file" ] || return 0
  if ! systemctl disable -q --now imp-docker-proxy; then
    echo "upgrade: cannot stop imp-docker-proxy, whose unit stays for the next run; $(format_host_state)" >&2
    exit 1
  fi
  proxy_backup=$proxy_unit_file.bak-$(backup_time)
  mv "$proxy_unit_file" "$proxy_backup"
  systemctl daemon-reload
  echo "upgrade: stopped and disabled imp-docker-proxy, which this image does not call (the unit before: $proxy_backup)"
}

# fetch_file NAME PATH: the image's deploy/NAME into PATH.new. Fails, and
# leaves no PATH.new, when the image cannot give it or gives it empty. Its
# caller tests it, so set -e is off in here: each step is checked.
fetch_file() {
  if ! podman run --rm "$image" cat "$image_deploy/$1" | strip_markers > "$2.new" || [ ! -s "$2.new" ]; then
    rm -f "$2.new"
    echo "upgrade: cannot read $image_deploy/$1 from $image; nothing changed, the host still runs $old" >&2
    return 1
  fi
}

# install_file PATH: PATH.new into place, by rename, when it differs; fails
# when it is unchanged. A changed unit stays as .bak-<time>, named in
# $unit_backup, for a rollback.
install_file() {
  if cmp -s "$1.new" "$1"; then
    rm -f "$1.new"
    return 1
  fi
  local kept=
  if [ "$1" = "$unit_file" ] && [ -f "$1" ]; then
    unit_backup=$1.bak-$(backup_time)
    kept=" (the unit before: $unit_backup)"
    if ! cp -p "$1" "$unit_backup"; then
      unit_backup=
      echo "upgrade: cannot keep $1 as a .bak; $(format_host_state)" >&2
      exit 1
    fi
  fi
  # its caller tests it, so set -e is off in here: a failed rename stops
  # the upgrade before the restart
  if ! mv "$1.new" "$1"; then
    echo "upgrade: cannot install $1; $(format_host_state)" >&2
    exit 1
  fi
  echo "upgrade: installed $1 from $image$kept"
}

# The env file's migration, then the files fetched into $new_files, and a
# daemon-reload when the unit changed. The migration comes first: a failed
# rewrite stops here, with the old unit in place.
install_new_files() {
  local f unit_changed=
  migrate_env_file
  for f in "${new_files[@]}"; do
    if install_file "$f" && [ "$f" = "$unit_file" ]; then
      unit_changed=1
    fi
  done
  [ -z "$unit_changed" ] || systemctl daemon-reload
}

# A Docker host's imp-host, out of the way before the new unit is installed:
# stopped with the old unit's own ExecStop, which Docker's container needs,
# then its container, the proxy and, with IPv6, Docker's network, whose
# bridge and /64 Podman takes over
retire_docker_host() {
  [ -n "$stopped" ] || systemctl stop "$container"
  stopped=1
  docker rm -f "$container" > /dev/null 2>&1 || true
  retire_proxy_unit
  if [ -n "$docker_network" ]; then
    if ! docker network rm "$HOST_NETWORK" > /dev/null; then
      echo "upgrade: cannot remove Docker's $HOST_NETWORK network, whose bridge Podman needs; $(format_host_state)" >&2
      exit 1
    fi
    network_removed=1
    echo "upgrade: removed Docker's $HOST_NETWORK network; Podman makes its own on the same /64"
  fi
}

# the rollback once the new host has started, from Podman to the old image
# or, after a move, to Docker
format_rollback() {
  if [ "$moved_from" = docker ]; then
    echo "To roll back to Docker: $(format_docker_rollback)."
  else
    echo "To roll back: podman tag $old $image, then $(format_last_step restart)."
  fi
}

# report_failure COMMAND: what the failed COMMAND leaves, before set -e
# exits: the rollback once the start or restart has run
restarting=
report_failure() {
  [ "$BASH_SUBSHELL" -eq 0 ] || return 0
  if [ -n "$restarting" ]; then
    echo "upgrade: $container did not start; see: journalctl -u $container. $(format_rollback)" >&2
  else
    echo "upgrade: $1 failed; $(format_host_state)" >&2
  fi
}

wait_ready() {
  local deadline=$((SECONDS + ready_timeout_s))
  until curl -fsS "$health" 2> /dev/null | grep -q '"ready":true'; do
    if [ $SECONDS -ge $deadline ]; then
      echo "upgrade: impd is not ready after $ready_timeout_s s; see: podman logs $container. $(format_rollback)" >&2
      exit 1
    fi
    sleep 1
  done
}

for tool in podman curl jq; do
  command -v "$tool" > /dev/null && continue
  if [ "$tool" = podman ]; then
    echo "upgrade: podman is not installed; install it (apt-get install podman catatonit netavark aardvark-dns iptables), or run this release's deploy/bootstrap.sh" >&2
  else
    echo "upgrade: $tool is not installed" >&2
  fi
  exit 1
done

runtime=$(find_runtime)
if [ -z "$runtime" ]; then
  echo "upgrade: no $container container; start the host first with systemctl start $container, or install it with deploy/bootstrap.sh" >&2
  exit 1
fi

if ! refusal=$(check_env_image "$env_file" 2>&1); then
  echo "upgrade: $refusal; nothing changed" >&2
  exit 1
fi

image=$(read_image)

echo "upgrade: pulling $image"
podman pull -q "$image" > /dev/null

# set -e misses a failed inspect nested in another substitution
old_ref=$("$runtime" inspect -f '{{.Image}}' "$container")
new_ref=$(podman image inspect -f '{{.Id}}' "$image")
old=$(image_id "$old_ref")
new=$(image_id "$new_ref")

[ "$old" = "$new" ] || echo "upgrade: $old -> $new"

contract=$(podman image inspect -f '{{index .Config.Labels "imp.host-contract"}}' "$image")
if [ "$contract" != no-docker ]; then
  echo "upgrade: $image needs a Docker socket (imp.host-contract ${contract:-unset}), which a Podman host does not give. Nothing changed." >&2
  echo "upgrade: to roll back to it, put back the imp-host.service.bak-<time> (and imp-docker-proxy.service.bak-<time>) units that the upgrade from it kept, or run systemctl stop $container, then podman network rm $HOST_NETWORK if that network exists, then deploy/bootstrap.sh of its release." >&2
  exit 1
fi

# Docker's imp-host network, with IPv6: the names of the containers on it,
# empty when it holds none; unset when Docker has no such network
docker_network=
if [ "$runtime" = docker ] &&
  network_containers=$(docker network inspect -f '{{range .Containers}}{{.Name}} {{end}}' "$HOST_NETWORK" 2> /dev/null); then
  docker_network=1
  others=$(tr ' ' '\n' <<< "$network_containers" | grep -vx -e "$container" -e '' | paste -sd ' ' - || true)
  if [ -n "$others" ]; then
    echo "upgrade: Docker's $HOST_NETWORK network also holds $others, and Podman needs its bridge: take them off it (docker network disconnect $HOST_NETWORK <name>) and run again. Nothing changed." >&2
    exit 1
  fi
fi

# The image's seccomp profile and unit, read before any imp sleeps: an
# image that cannot give them stops the upgrade with the host untouched.
new_files=("$seccomp_file" "$unit_file")
trap 'for f in "${new_files[@]}"; do rm -f "$f.new"; done' EXIT
fetch_file imp-host.seccomp.json "$seccomp_file" || exit 1
fetch_file imp-host.service "$unit_file" || exit 1

# An image from before the move to Podman has the no-docker label and a unit
# that runs Docker, which would put this host back on Docker.
if ! grep -q '^ExecStart=/usr/bin/podman run ' "$unit_file.new"; then
  echo "upgrade: the imp-host.service in $image does not run Podman, which this host runs imp-host with; to go back to it, put back the units that the upgrade from it kept, or run systemctl stop $container, then podman network rm $HOST_NETWORK if that network exists, then deploy/bootstrap.sh of its release. Nothing changed." >&2
  exit 1
fi

# The unit takes the image from the env file, else its own default: one
# from the environment alone would pull here, then restart into another.
unit_runs=$(unit_image "$unit_file.new" "$unit_file")
if [ -n "$unit_runs" ] && [ "$unit_runs" != "$image" ]; then
  echo "upgrade: $(basename "$unit_file") would run $unit_runs, not $image; pin IMP_HOST_IMAGE=$image in $env_file and run again. Nothing changed." >&2
  exit 1
fi

# A host on :latest may run this release's image already. It still gets
# its image lines and this image's unit, or the old unit's :latest would
# run another image at the next restart. The proxy still goes, or it keeps
# the host's Docker socket. Nothing restarts.
if [ "$runtime" = podman ] && [ "$old" = "$new" ]; then
  install_new_files
  retire_proxy_unit
  echo "upgrade: $container already runs $new"
  exit 0
fi

pick_cli
if ! moves=$(list_open_moves); then
  echo "upgrade: cannot check for an open move; nothing changed, the host still runs $old" >&2
  exit 1
fi
if ! dropped=$(list_dropped_work); then
  echo "upgrade: cannot check for work that $image cannot finish; nothing changed, the host still runs $old" >&2
  exit 1
fi
if [ -n "$moves$dropped" ]; then
  echo "upgrade: this host has work that $image cannot finish. Settle each of these and run again. Nothing changed, the host still runs $old." >&2
  printf '%s\n' "$moves" "$dropped" | sed '/^$/d' >&2
  exit 1
fi

# its own line: a failed list stops the script before anything restarts
awake=$(list_awake)

for name in $awake; do
  if ! impz sleep "$name" > /dev/null; then
    echo "upgrade: $name did not sleep; the host still runs $old" >&2
    exit 1
  fi
  echo "upgrade: $name asleep"
done

moved_from=$runtime
copy_database

# set -e skips the ERR trap only where it skips the exit, so a failed step
# that prints nothing of its own still prints what it leaves.
set -E
trap 'report_failure "$BASH_COMMAND"' ERR
if [ "$runtime" = docker ]; then
  stop_for_receipt
  retire_docker_host
  install_new_files
  # A start that fails may have made Podman's network already.
  started=1
  restarting=1
  systemctl start "$container"
else
  install_new_files
  retire_proxy_unit
  stop_for_receipt
  restarting=1
  systemctl restart "$container"
fi
runtime=podman
wait_ready
ready=1
trap - ERR
pick_cli

if [ "$moved_from" = docker ]; then
  echo "upgrade: done, on Podman. $(format_rollback)"
  echo "upgrade: imp no longer needs Docker. Once you no longer need to roll back, run docker image rm $old, and remove Docker if nothing else uses it."
else
  echo "upgrade: done. $(format_rollback)"
fi
print_boot_status
impz "${list_text[@]}"
