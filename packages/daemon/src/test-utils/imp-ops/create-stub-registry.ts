import { onTestFinished } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRegistryRepository } from '../../imp-ops/artifact-sets/create-registry-repository';
import type { ArtifactRepository } from '../../imp-ops/artifact-sets/types';

interface Stall {
  readonly command: 'index-get' | 'blob-get';

  // a blob-get of a blob whose media type starts with this stalls; every other one runs
  readonly mediaType?: string;
}

type StubCommand = 'blob-has' | 'blob-put' | 'blob-get' | 'index-put' | 'index-get';

// A stand-in for oci-fetch that keeps each blob and index in a folder, and exits 3 for one it lacks.
// A repository built with a stall answers every command but the stalled one as usual. The stalled
// one writes its process ID, sends `part` first when it is a blob-get, and then sleeps.
const STUB = `#!/bin/sh
store="$STUB_STORE"
echo "$@" >> "$store/calls.log"
command="$1"
shift 2
case " $STUB_FAIL_COMMANDS " in
  *" $command "*) echo "the registry is unreachable" >&2; exit 1 ;;
esac
if [ "$command" = "$STUB_STALL_COMMAND" ]; then
  case "$2" in
    "$STUB_STALL_MEDIA"*)
      echo $$ > "$store/pid"
      [ "$command" = blob-get ] && printf part
      exec sleep 30
      ;;
  esac
fi
case "$command" in
  blob-has) [ -f "$store/blob-$1" ] || exit 3 ;;
  blob-put) cat > "$store/blob-$1" ;;
  blob-get) [ -f "$store/blob-$1" ] || exit 3; cat "$store/blob-$1" ;;
  index-put) cat > "$store/index-$1" ;;
  index-get) [ -f "$store/index-$1" ] || exit 3; cat "$store/index-$1" ;;
  *) echo "unknown command $command" >&2; exit 2 ;;
esac
`;

export function createStubRegistry() {
  const directory = mkdtempSync(join(tmpdir(), 'stub-registry-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const bin = join(directory, 'oci-fetch');

  writeFileSync(bin, STUB);
  chmodSync(bin, 0o755);

  const createStubRepository = (
    stall: Readonly<Stall> | undefined,
    failing: readonly StubCommand[],
  ) =>
    createRegistryRepository({
      repository: 'registry.example/impz/artifacts',
      bin,
      env: {
        STUB_STORE: directory,
        STUB_STALL_COMMAND: stall?.command ?? 'none',
        STUB_STALL_MEDIA: stall?.mediaType ?? '',
        STUB_FAIL_COMMANDS: failing.join(' '),
      },
    });

  return {
    createRepository: (stall?: Readonly<Stall>): ArtifactRepository =>
      createStubRepository(stall, []),

    // a repository over the same store whose listed commands exit 1 before they touch the store,
    // as an unreachable registry would, and whose others answer
    createFailingRepository: (failing: readonly StubCommand[]): ArtifactRepository =>
      createStubRepository(undefined, failing),

    // the process ID of the command that stalled
    readPid: (): number => Number(readFileSync(join(directory, 'pid'), 'utf8')),
    probeStalled: (): boolean => existsSync(join(directory, 'pid')),

    readCalls: (): string[] =>
      readFileSync(join(directory, 'calls.log'), 'utf8').trim().split('\n'),
  };
}
