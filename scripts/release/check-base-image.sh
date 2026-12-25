#!/bin/bash
# Check a built imp base image (images/base) before it is pushed: it is
# the platform of its GuestArch, it carries the Docker service, config and licence notices, its
# tools run, and it holds nothing of imp's own beyond that service file. The
# agent comes from the system drive at boot, so a copy in the image would be
# stale.
#
#   scripts/release/check-base-image.sh IMAGE [GuestArch]
#
# IMAGE must be in the local docker. GuestArch is x86_64 (the default), for
# linux/amd64, or arm64, for linux/arm64.
set -euo pipefail

if [ $# -lt 1 ] || [ $# -gt 2 ]; then
  echo "usage: $0 IMAGE [x86_64 | arm64]" >&2
  exit 2
fi
image=$1
case "${2:-x86_64}" in
  x86_64) want_platform=linux/amd64 ;;
  arm64) want_platform=linux/arm64 ;;
  *)
    echo "usage: $0 IMAGE [x86_64 | arm64]" >&2
    exit 2
    ;;
esac

status=0
fail() {
  echo "check-base-image: $*" >&2
  status=1
}

platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")
if [ "$platform" != "$want_platform" ]; then
  fail "the platform is $platform, want $want_platform"
fi

in_image() {
  docker run --rm --network none --entrypoint sh "$image" -c "$1"
}

# Docker's packages ship no copyright file; the Dockerfile adds upstream's
files=(
  /etc/imp/services.d/docker.json
  /etc/docker/daemon.json
  /usr/share/doc/docker-ce/LICENSE
  /usr/share/doc/docker-ce/NOTICE
  /usr/share/doc/docker-ce-cli/LICENSE
  /usr/share/doc/docker-ce-cli/NOTICE
  /usr/share/doc/docker-buildx-plugin/LICENSE
  /usr/share/doc/busybox-static/copyright
)
for file in "${files[@]}"; do
  in_image "test -f $file" || fail "$file is missing"
done

# The Docker packages must be the versions images/base/Dockerfile pins, so
# the licence notices it copied from images/base/notices match them.
dockerfile=$(dirname "$0")/../../images/base/Dockerfile
for pin in docker-ce=DOCKER_CE_VERSION docker-ce-cli=DOCKER_CE_CLI_VERSION \
  containerd.io=CONTAINERD_VERSION docker-buildx-plugin=BUILDX_VERSION; do
  package=${pin%%=*} arg=${pin#*=}
  want=$(sed -n "s/^ARG $arg=//p" "$dockerfile")
  got=$(in_image "dpkg-query -W -f '\${Version}' $package" 2> /dev/null || true)
  if [ -z "$want" ] || [ "$got" != "$want" ]; then
    fail "$package is ${got:-not installed}, want ${want:-the ARG $arg in $dockerfile}"
  fi
done

# Each licence notice must be the repo's copy for the installed version, readable by every user.
notices=$(dirname "$0")/../../images/base/notices
for notice in docker-ce/LICENSE docker-ce/NOTICE docker-ce-cli/LICENSE docker-ce-cli/NOTICE \
  docker-buildx-plugin/LICENSE; do
  package=${notice%%/*} file=${notice#*/} path=/usr/share/doc/$notice
  version=$(in_image "dpkg-query -W -f '\${Version}' $package" 2> /dev/null |
    sed 's/^[0-9]*://; s/-.*//' || true)
  source=$notices/$package/$version/$file
  if ! in_image "cat $path" 2> /dev/null | cmp -s - "$source"; then
    fail "$path differs from images/base/notices/$package/$version/$file"
  fi
  mode=$(in_image "stat -c %a $path" 2> /dev/null || true)
  if [ "$mode" != 644 ]; then
    fail "$path has mode ${mode:-unknown}, want 644"
  fi
done

# the docker CLI prints its version without a daemon
for tool in docker git curl; do
  in_image "$tool --version > /dev/null" || fail "$tool --version fails"
done

# Confirm that busybox lists the httpd applet, which a user who builds FROM this base runs to
# serve HTTP. Whether httpd starts is left to the hello example's journey.
in_image 'busybox --list | grep -qx httpd' || fail "busybox has no httpd applet"

if ! agents=$(in_image 'find / -xdev -name "imp-agent*"'); then
  fail "cannot search the image for imp-agent"
elif [ -n "$agents" ]; then
  fail "the image carries imp-agent: $(paste -sd ' ' <<< "$agents")"
fi

# What a published image must not carry: a machine identity, host keys,
# Docker's state, or the build's apt and dpkg leftovers. Each test prints
# what it finds, and nothing for a clean image; `true` ends the test in the
# container, so only a failed docker run fails in_image.
leftovers=(
  'machine-id:test -s /etc/machine-id && echo /etc/machine-id'
  'SSH host keys:ls /etc/ssh/ssh_host_* 2> /dev/null'
  'Docker state:find /var/lib/docker /var/lib/containerd -mindepth 1 -maxdepth 1 2> /dev/null'
  'apt lists:find /var/lib/apt/lists -mindepth 1 -maxdepth 1 2> /dev/null'
  'install logs:ls /var/log/alternatives.log /var/log/dpkg.log /var/log/apt 2> /dev/null'
  'dpkg and debconf backups:ls /var/lib/dpkg/*-old /var/cache/debconf/*-old 2> /dev/null'
)
for leftover in "${leftovers[@]}"; do
  if ! found=$(in_image "${leftover#*:}; true"); then
    fail "cannot check the image for ${leftover%%:*}"
  elif [ -n "$found" ]; then
    fail "the image carries ${leftover%%:*}: $(paste -sd ' ' <<< "$found")"
  fi
done

imp_files=$(in_image 'find /etc/imp -mindepth 1 ! -type d 2> /dev/null | sort')
if [ "$imp_files" != /etc/imp/services.d/docker.json ]; then
  fail "/etc/imp holds '$(paste -sd ' ' <<< "$imp_files")', want only /etc/imp/services.d/docker.json"
fi

if [ "$status" = 0 ]; then
  echo "check-base-image: ok ($image)"
fi
exit "$status"
