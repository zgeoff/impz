#!/bin/bash
# Install the LICENSE and NOTICE of each installed Docker package from the
# repo's copies, since Docker's packages ship no copyright file. The Dockerfile
# runs it with no network, so the build never depends on GitHub.
#
#   install-notices.sh NOTICES_DIR DOC_DIR
#
# NOTICES_DIR holds <package>/<upstream version>/<file>, from that version's
# source tag. Each file lands in DOC_DIR/<package>/, readable by every user. A
# missing or empty file fails the run and names the upstream URL to fetch it
# from.
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 NOTICES_DIR DOC_DIR" >&2
  exit 2
fi
notices=$1
doc=$2

status=0

# notice PACKAGE REPO TAG_PREFIX FILE...
notice() {
  local package=$1 repo=$2 prefix=$3 version file from
  shift 3
  # the upstream version: the epoch and the Debian revision cut
  version=$(dpkg-query -W -f '${Version}' "$package" | sed 's/^[0-9]*://; s/-.*//')
  for file in "$@"; do
    from=$notices/$package/$version/$file
    if [ ! -f "$from" ] || [ ! -s "$from" ]; then
      echo "install-notices: images/base/notices/$package/$version/$file is missing or empty:" \
        "fetch it from https://raw.githubusercontent.com/$repo/$prefix$version/$file," \
        "read it, and drop the folder of the old version" >&2
      status=1
      continue
    fi
    install -D -m 0644 "$from" "$doc/$package/$file"
  done
}

notice docker-ce moby/moby docker-v LICENSE NOTICE
notice docker-ce-cli docker/cli v LICENSE NOTICE
notice docker-buildx-plugin docker/buildx v LICENSE

exit "$status"
