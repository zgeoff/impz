import { parseStoredStorageGc } from '@impz/api';
import { requireFeatures } from '@impz/client';
import { waitForReport } from '@impz/client/internal';
import { defineCommand, defineGroup } from '../cli/define-command';
import { RefusedError } from '../cli/refused-error';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import { WAIT_SECONDS } from '../operations/constants';
import { waitWithProgress } from '../operations/wait-with-progress';
import { formatGc } from '../output/format-table';

const copyDatabaseCommand = defineCommand({
  name: 'copy-database',
  description: "Copy impd's database, consistently and while it runs, under its data directory",
  args: {
    name: {
      type: 'positional',
      description: 'the copy is <data>/db-copies/<name>.sqlite (default: imp-<UTC time>)',
      required: false,
    },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await requireFeatures(client, { databaseCopy: 'not know the call' });

      const copy = await client.system.copyDatabase({
        ...(ctx.values.name !== undefined && { name: ctx.values.name }),
      });

      ctx.extensions.impz.print(copy, (made) =>
        [
          made.path,
          `${String(made.sizeBytes)} bytes, schema at migration ${made.lastMigration}, from impd ${made.impVersion}`,
          `integrity: ${made.integrity}`,
        ].join('\n'),
      );
    }),
});

const gcCommand = defineCommand({
  name: 'gc',
  description: 'Remove what a crash left that nothing names, and list the orphans it keeps',
  args: {
    'dry-run': { type: 'boolean', description: 'list what would go, and remove nothing' },
    orphans: {
      type: 'boolean',
      description: 'also retire the disks and images no row names, with their snapshots',
    },
    'secret-files': {
      type: 'boolean',
      description:
        'with --orphans, also delete the secret values impd kept aside; recover any you need first',
    },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const isRemoveSecretFiles = ctx.values['secret-files'] === true;

      if (isRemoveSecretFiles && ctx.values.orphans !== true) {
        throw new UsageError('--secret-files goes with --orphans');
      }

      const impz = ctx.extensions.impz;

      // an impd from before secret-file collection drops both fields unread,
      // and lists and deletes no secret files
      const changed = await client.system.gc({
        dryRun: ctx.values['dry-run'] === true,
        orphans: ctx.values.orphans === true,
        secretFiles: true,
        removeSecretFiles: isRemoveSecretFiles,
        waitSeconds: WAIT_SECONDS,
      });

      const result = await waitForReport(client, changed, {
        parse: parseStoredStorageGc,
        waitFor: (id) => waitWithProgress(client, impz.io, { id, host: impz.host }),
      });

      impz.print(result, formatGc);

      const failed = result.failed ?? [];

      for (const cleaner of failed) {
        impz.io.printError(`impz: the ${cleaner.name} were not cleaned up: ${cleaner.error}`);
      }

      if (failed.length > 0) {
        throw new RefusedError(
          'CLEAN_UP_INCOMPLETE',
          'some of the clean-up failed; fix the causes above, then run it again',
        );
      }
    }),
});

export const systemCommand = defineGroup({
  name: 'system',
  description: 'Look after impd itself: its disk and its database',
  subCommands: { gc: gcCommand, 'copy-database': copyDatabaseCommand },
});
