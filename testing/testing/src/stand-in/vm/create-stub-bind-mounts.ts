import { cp } from 'node:fs/promises';
import type {
  CommandResult,
  CommandRunner,
} from '@impz/daemon/host/platform/process/command-runner';
import invariant from 'tiny-invariant';

// the folder of a data folder where impd binds the saved files that it reads
const READS = '/saved-file-reads/';
const DONE: CommandResult = { exitCode: 0, stdout: '', stderr: '' };

// Copies each saved file that impd would bind to read it, because a bind mount needs root, and hands
// every other command to `run`. The bind is read-only, so a copy reads the same.
export function createStubBindMounts(run: CommandRunner): CommandRunner {
  return async (argv, options) => {
    const [command, action, source] = argv;
    const target = argv.at(-1);
    const isMount = command === 'mount' || command === 'umount';

    if (!isMount || target?.includes(READS) !== true) {
      return run(argv, options);
    }

    if (action === '--bind') {
      invariant(source !== undefined, 'a bind names its source');

      await cp(source, target, { recursive: true });
    }

    return DONE;
  };
}
