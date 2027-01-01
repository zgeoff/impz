import { runCommand } from '@impz/process-bun';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { CommandRunner } from '../../platform/process/command-runner';
import type { buildStubRestic } from './build-stub-restic';

// Runs each command for real but restic's, which `restic` answers.
export function createStubResticCommand(
  restic: ReturnType<typeof buildStubRestic>['restic'],
): CommandRunner {
  return async (argv, commandOptions) => {
    const start = argv.indexOf('restic');

    if (start === -1) {
      return runCommand(argv, commandOptions);
    }

    const [command, ...args] = argv.slice(start + 3);

    const stdout = await match(command)
      .with('cat', 'unlock', 'forget', () => '')
      .with('backup', async () => {
        const directory = args.at(-1);

        invariant(directory !== undefined && directory !== '');

        const tags = args.flatMap((arg, index) => (args[index - 1] === '--tag' ? [arg] : []));

        const result = await restic.backup(directory, tags, commandOptions?.signal);

        return JSON.stringify({
          message_type: 'summary',
          snapshot_id: result.snapshotId,
          files_new: result.filesNew,
          files_changed: result.filesChanged,
          files_unmodified: result.filesUnmodified,
          data_added: result.dataAddedBytes,
        });
      })
      .with('check', async () => {
        const subset = args.at(-1);

        invariant(subset !== undefined);

        await restic.check(subset, commandOptions?.signal);

        return '';
      })
      .with('snapshots', async () => {
        const snapshots = await restic.listSnapshots();

        return JSON.stringify(snapshots);
      })
      .with('dump', () => {
        const [, id, file] = args;

        invariant(id !== undefined && file !== undefined);

        return restic.dump(id, file);
      })
      .with('restore', async () => {
        const source = args.at(-1);
        const target = args[args.indexOf('--target') + 1];

        invariant(source !== undefined && target !== undefined);

        const split = source.indexOf(':');

        invariant(split > 0);

        await restic.restore(
          source.slice(0, split),
          source.slice(split + 1),
          target,
          commandOptions?.signal,
        );

        return '';
      })
      .otherwise(() => {
        throw new Error(`Unexpected stub restic command ${command ?? ''}`);
      });

    return { exitCode: 0, stdout, stderr: '' };
  };
}
