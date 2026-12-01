import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';

interface StubPushDockerOptions {
  // what `docker push` prints, a digest line or anything the registry gives
  readonly pushed: string;
  readonly isPushRefused?: boolean;
}

export function buildStubPushDocker(options: StubPushDockerOptions): string {
  const push =
    options.isPushRefused === true
      ? 'exit 1'
      : `printf '%s\\n' ${formatShellWord(options.pushed)}; exit 0`;

  return `#!/bin/bash
case "$1" in
  push) ${push} ;;
esac
exit 0`;
}
