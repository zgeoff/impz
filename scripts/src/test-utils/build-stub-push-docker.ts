import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';

interface StubPushDockerOptions {
  // what `docker push` prints, a digest line or anything the registry gives
  readonly pushed: string;
}

export function buildStubPushDocker(options: StubPushDockerOptions): string {
  return `#!/bin/bash
case "$1" in
  push) printf '%s\\n' ${formatShellWord(options.pushed)}; exit 0 ;;
esac
exit 0`;
}
