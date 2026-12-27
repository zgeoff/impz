import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';
import { createStubBin } from '@zgeoff/testing/bin';
import type { StubBin } from '@zgeoff/testing/bin';

export interface StubGhReleaseDownloadOptions {
  // the file whose bytes gh writes to its --output path, whatever the release and asset
  readonly source: string;

  // a nonzero code models a download that fails after writing what it had
  readonly exitCode?: number;

  // the diagnostic gh prints on stderr before it exits
  readonly stderr?: string;

  // the GH_TOKEN gh requires; without it, gh writes nothing and exits 4, as gh does when it has no
  // credentials
  readonly requiredToken?: string;
}

export function createStubGhReleaseDownload(
  directory: string,
  options: Readonly<StubGhReleaseDownloadOptions>,
): StubBin {
  const tokenCheck =
    options.requiredToken === undefined
      ? ''
      : `[ "\${GH_TOKEN-}" = ${formatShellWord(options.requiredToken)} ] || { echo 'gh: GH_TOKEN is not the job token' >&2; exit 4; }\n`;

  const diagnostic =
    options.stderr === undefined ? '' : `printf '%s\\n' ${formatShellWord(options.stderr)} >&2\n`;

  return createStubBin(directory, 'gh', {
    script: `#!/bin/bash\n[ "$1 $2" = "release download" ] || exit 2
${tokenCheck}output=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output=$2; shift ;;
  esac
  shift
done
[ -n "$output" ] || exit 2
command -p cp ${formatShellWord(options.source)} "$output"
${diagnostic}exit ${options.exitCode ?? 0}`,
  });
}
