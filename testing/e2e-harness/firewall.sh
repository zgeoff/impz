#!/bin/bash
# Fills a host on the release with policies, networks, grants, public imps and forks, upgrades it,
# and expects the firewall to hold the rules that it held before.
set -Eeuo pipefail
trap 'echo "Firewall rehearsal failed at line $LINENO" >&2' ERR

# shellcheck source=testing/e2e-harness/release-host.sh
source "${BASH_SOURCE[0]%/*}/release-host.sh"
require_runner
pull_images

root=$(mktemp -d /var/tmp/firewall.XXXXXXXX)
host=$(basename "$root")

cleanup() {
  local status=$?
  trap - EXIT ERR
  set +e
  if [ "$status" != 0 ]; then docker logs --tail 80 "$host" >&2; fi
  # The files stay while the mount that holds them is up.
  if remove_host "$host"; then
    rm -rf --one-file-system "$root" || status=1
  else
    status=1
  fi
  docker network rm "$host" > /dev/null || status=1
  exit "$status"
}
trap cleanup EXIT

# A route out over IPv6 gives the guests IPv6, so the table holds the rules of both families.
docker network create --ipv6 --subnet 10.101.0.0/24 --subnet fd00:101::/64 "$host"
make_storage "$host" "${IMP_ZFS_ROOT:-}"

# The domain lets an imp be public. Nothing answers its DNS or its certificate authority.
start_host() {
  run_impd "$host" "$1" --network "$host" --ip 10.101.0.10 --ip6 fd00:101::10 \
    -e IMP_BOOT_TEMPLATES=false -e IMP_EGRESS_DENY=198.18.0.0/15 \
    -e IMP_HOST_ADDRESSES=192.0.2.10/32 -e IMP_HOST_TCP_PORTS=9100 \
    -e IMP_DOMAIN=imp.test -e IMP_DNS_PROVIDER=challtestsrv -e IMP_DNS_API_URL=http://127.0.0.1:9 \
    -e IMP_ACME_DIRECTORY=https://127.0.0.1:9/dir -e IMP_PUBLIC_IP=203.0.113.7
  wait_for_image "$host"
}

impz() {
  docker exec "$host" impz "$@"
}

run_sql() {
  docker exec "$host" sqlite3 -cmd '.timeout 5000' /var/lib/imp/db/imp.sqlite "$1"
}

# Every table of the container: the one that impd writes, and those of its start script. Docker's own
# DNS gets new ports each time the container starts, so its rules print the word "port" for them.
read_rules() {
  docker exec "$host" nft --json list ruleset > "$root/ruleset.json"
  {
    bun testing/e2e-harness/src/upgrade/format-ruleset.ts < "$root/ruleset.json"
    docker exec "$host" sh -c 'iptables-save && ip6tables-save'
  } | sed -E -e '/^#/d; s/ *\[[0-9]+:[0-9]+\]//' \
    -e 's/^(-A DOCKER_OUTPUT -d 127\.0\.0\.11\/32 -p (tcp|udp) .* --to-destination 127\.0\.0\.11:)[0-9]+$/\1port/' \
    -e 's/^(-A DOCKER_POSTROUTING -s 127\.0\.0\.11\/32 .* --sport )[0-9]+ -j SNAT --to-source :53$/\1port -j SNAT --to-source :53/' \
    -e '/"chain":"DOCKER_POSTROUTING".*"right":"127\.0\.0\.11".*"name":"SNAT"/ s/("field":"sport"\}\},"right":)[0-9]+/\1"port"/'
}

read_rights() {
  local name
  impz networks list | jq -eS 'map({name, imps})'
  for name in "${imps[@]}"; do
    impz policy "$name" | jq -ecS --arg name "$name" '{name: $name, policy: .}'
    impz grants list "$name" | jq -ecS --arg name "$name" '{name: $name, grants: .}'
  done
  local rights="SELECT name, slot, ip, exposure, public_auth, public_user, public_hash FROM imps"
  # The candidate keeps a row for each public imp in place of the release's columns.
  if [ "$(run_sql "SELECT count(*) FROM pragma_table_info('imps') WHERE name = 'exposure'")" = 0 ]; then
    rights="SELECT name, slot, ip, iif(imp_id IS NULL, 'tailnet', 'public') AS exposure,
      auth AS public_auth, user AS public_user, hash AS public_hash
      FROM imps LEFT JOIN exposures ON imp_id = id"
  fi
  run_sql "SELECT name, slot, ip, exposure, public_auth, public_user FROM ($rights) ORDER BY slot"
  # A digest, so a difference never prints a credential.
  run_sql "SELECT name, public_hash FROM ($rights) ORDER BY slot" | sha256sum
}

check_same() {
  diff -u "$root/$1" "$root/$2" || {
    echo "::error::The upgrade changed $1" >&2
    return 1
  }
}

echo "Fill the released host"
start_host "$release"
create() {
  imps+=("$1")
  impz create "$1" --memory 256 "${@:2}" > /dev/null
}
imps=()
impz networks create lab > /dev/null
impz networks create ops > /dev/null
impz networks create unused > /dev/null
create open-alone
create open-web --net lab --public --auth none
create box-db --net lab,ops --policy box \
  --allow '*.example.com,refused.invalid,203.0.113.0/24,198.51.100.7,10.20.0.0/16,2001:db8:5::/48'
create box-empty --policy box
create public-app --net ops --policy public --public --auth basic --user guest
create public-alone --policy public --public --auth token
create shut-alone --policy none
create shut-lab --net lab --policy none
create unreadable --policy box --allow 203.0.113.0/24
create zero-padded --policy box --allow 203.0.113.0/24
for name in box-db shut-alone public-app; do
  impz exec "$name" -- true
done
docker exec -i "$host" impz secrets add key --kind static --hosts api.example.com <<< value > /dev/null
impz grants add box-db key > /dev/null
impz grants add shut-alone key --methods GET > /dev/null
impz fork box-db box-fork > /dev/null
imps+=(box-fork)
impz networks leave ops public-app > /dev/null
impz networks join ops public-app > /dev/null
impz stop shut-lab > /dev/null
impz sleep public-alone > /dev/null
# Two values that no client can send: one that impd can't read, and one of an older release. The
# change after them makes impd write its table again.
run_sql "UPDATE imps SET egress_allow = '[\"NOT A HOST\"]' WHERE name = 'unreadable'"
run_sql "UPDATE imps SET egress_allow = '[\"203.000.113.0/24\"]' WHERE name = 'zero-padded'"
impz set-policy box-empty box > /dev/null

# A memory fork gets its lease on its first wake, and its rules with it. So the first table after the
# upgrade holds what this one does, and once every imp ran, it holds the fork's rules too.
read_rules > "$root/rules-before-fork"
impz fork --memory public-app public-fork > /dev/null
imps+=(public-fork)

read_rules > "$root/rules-released"
read_rights > "$root/rights-released"
# An empty reading would equal another empty one. The first is the rule for a guest's own IPv6.
grep -qF '"op":"!=","left":{"payload":{"protocol":"ip6","field":"saddr"}}' "$root/rules-released"
grep -q '"name":"net1"' "$root/rules-released"
grep -qF '"chain":"slot11"' "$root/rules-released"
grep -q -- '--comment imp-network' "$root/rules-released"
[ "$(jq -sr 'map(.policy.mode? // empty) | unique | join(",")' <(grep '"policy"' "$root/rights-released"))" = box,none,open,public ]
[ "$(grep -cE '\|public\|(none|token|basic)\|' "$root/rights-released")" = 3 ]

echo "Upgrade it, and expect the rules it had"
docker stop -t 120 "$host"
docker rm "$host"
start_host "$candidate"
read_rules > "$root/rules-upgraded"
read_rights > "$root/rights-upgraded"
check_same rules-before-fork rules-upgraded
check_same rights-released rights-upgraded

echo "Start every imp, and expect the rules it had"
for name in "${imps[@]}"; do
  impz start "$name" > /dev/null
  impz exec "$name" -- true
done
read_rules > "$root/rules-running"
read_rights > "$root/rights-running"
check_same rules-released rules-running
check_same rights-released rights-running
echo "The rules of ${#imps[@]} imps are the same before and after the upgrade"
