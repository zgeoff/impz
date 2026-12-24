import { requireFeatures } from '@impz/client';
import { defineCommand, defineGroup } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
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

      // an impd from before secret-file collection drops both fields unread,
      // and lists and deletes no secret files
      const result = await client.system.gc({
        dryRun: ctx.values['dry-run'] === true,
        orphans: ctx.values.orphans === true,
        secretFiles: true,
        removeSecretFiles: isRemoveSecretFiles,
      });

      ctx.extensions.impz.print(result, formatGc);
    }),
});

export const systemCommand = defineGroup({
  name: 'system',
  description: 'Look after impd itself: its disk and its database',
  subCommands: { gc: gcCommand, 'copy-database': copyDatabaseCommand },
});
