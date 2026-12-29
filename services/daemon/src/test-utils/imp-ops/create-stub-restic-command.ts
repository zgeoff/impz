import { runCommand } from '@impz/process-bun';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { CommandRunner } from '../../platform/process/command-runner';
import { buildStubRestic } from './build-stub-restic';

export function createStubResticCommand(
  options: Parameters<typeof buildStubRestic>[0],
): CommandRunner {
  const restic = buildStubRestic(options).restic;

  return async (argv, commandOptions) => {
    const start = argv.indexOf('restic');

    if (start === -1) {
      return runCommand(argv, commandOptions);
    }

    const [command, ...args] = argv.slice(start + 3);

    const stdout = await match(command)
      .with('cat', 'init', 'unlock', 'forget', () => '')
      .with('backup', async () => {
        const directory = args.at(-1);

        invariant(directory !== undefined && directory !== '');

        const tags = args.flatMap((arg, index) => (args[index - 1] === '--tag' ? [arg] : []));

        const result = await restic.backup(directory, tags);

        return JSON.stringify({
          message_type: 'summary',
          snapshot_id: result.snapshotId,
          files_new: result.filesNew,
          files_changed: result.filesChanged,
          files_unmodified: result.filesUnmodified,
          data_added: result.dataAddedBytes,
        });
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

        const includes = args.flatMap((arg, index) =>
          args[index - 1] === '--include' ? [arg] : [],
        );

        await restic.restore(source.slice(0, split), source.slice(split + 1), target, includes);

        return '';
      })
      .otherwise(() => {
        throw new Error(`Unexpected stub restic command ${command ?? ''}`);
      });

    return { exitCode: 0, stdout, stderr: '' };
  };
}
