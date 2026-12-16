#!/bin/bash
exec bun "$(dirname "$0")/../testing/e2e-harness/src/zfs-host-test.ts" "$@"
