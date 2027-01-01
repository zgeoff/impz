import { BackupRunSchema, parseStoredBackupRestore } from '@impz/api';
import { waitForChangeEnd, waitForReport } from '@impz/client/internal';
import { defineCommand, defineGroup } from '../cli/define-command';
import { RefusedError } from '../cli/refused-error';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import { WAIT_SECONDS } from '../operations/constants';
import { waitWithProgress } from '../operations/wait-with-progress';
import { formatImps } from '../output/format-imps';
import { formatBackupRun, formatBackupStatus } from '../output/format-table';

// a time without a zone reads as UTC, never as this machine's zone, so it
// names the same moment on every machine
const ZONED_TIME = /(?:Z|[+\-]\d{2}:?\d{2})$/iv;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/v;

/* @internal */
export function parseUtcTime(text: string): Date {
  const zoned = ZONED_TIME.test(text) || DATE_ONLY.test(text) ? text : `${text}Z`;

  const time = new Date(zoned);

  if (Number.isNaN(time.getTime())) {
    throw new UsageError(`--at takes a time such as 2026-10-02T06:00Z, not ${text}`);
  }

  return time;
}

const listCommand = defineCommand({
  name: 'list',
  description: 'List the backups a restore can go back to, oldest first',
  args: {},
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const status = await client.backups.list();

      ctx.extensions.impz.print(status, formatBackupStatus);
    }),
});

const runCommand = defineCommand({
  name: 'run',
  description: 'Back up every imp now, as the schedule does',
  args: {},
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const impz = ctx.extensions.impz;

      const changed = await client.backups.run({ waitSeconds: WAIT_SECONDS });

      const run = await waitForReport(client, changed, {
        parse: (stored) => BackupRunSchema.parse(stored),
        waitFor: (id) => waitWithProgress(client, impz.io, { id, host: impz.host }),
      });

      if (run.warning !== undefined) {
        impz.io.printError(`impz: ${run.warning}`);
      }

      impz.print(run, formatBackupRun);
    }),
});

const restoreCommand = defineCommand({
  name: 'restore',
  description: 'Bring an imp, or every imp, back from a backup; restored imps are stopped',
  args: {
    name: {
      type: 'positional',
      description: 'the imp to restore: its ID, name or project/name',
      required: false,
    },
    all: { type: 'boolean', description: 'every imp in the backup' },
    at: { type: 'string', description: 'the newest backup at or before this time, in UTC' },
    as: { type: 'string', description: 'the restored imp’s name, when not its own' },
    merge: {
      type: 'boolean',
      description: 'with --all: keep the imps this host has, and add the others',
    },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const args = ctx.values;

      if ((args.all === true) === (args.name !== undefined)) {
        throw new UsageError('usage: impz backups restore <name> [--as <name>] | --all [--merge]');
      }

      // two hosts with one repository and one host name drop each other's
      // live locks
      if (args.all === true) {
        ctx.extensions.impz.io.printError(
          'impz: before a whole-host restore, stop the old impd or remove its IMP_BACKUP_* settings',
        );
      }

      const impz = ctx.extensions.impz;

      const changed = await client.backups.restore({
        ...(args.name !== undefined && { name: args.name }),
        ...(args.all === true && { all: true }),
        ...(args.at !== undefined && { at: parseUtcTime(args.at) }),
        ...(args.as !== undefined && { as: args.as }),
        ...(args.merge === true && { merge: true }),
        waitSeconds: WAIT_SECONDS,
      });

      const result = await waitForReport(client, changed, {
        parse: parseStoredBackupRestore,
        waitFor: (id) => waitWithProgress(client, impz.io, { id, host: impz.host }),
      });

      for (const skipped of result.skippedGrants) {
        ctx.extensions.impz.io.printError(
          `impz: ${skipped.imp}: grant ${skipped.secret} left off: ${skipped.reason}`,
        );
      }

      for (const lowered of result.loweredCpuLimits ?? []) {
        ctx.extensions.impz.io.printError(
          `impz: ${lowered.imp}: CPU limit lowered from ${String(lowered.from)} to this host's ${String(lowered.to)} cores`,
        );
      }

      for (const name of result.wasPublic ?? []) {
        ctx.extensions.impz.io.printError(
          `impz: ${name}: was public and isn't now; make it public again with impz expose ${name} and the --auth it had; any old credential is gone`,
        );
      }

      for (const left of result.notRestorable ?? []) {
        ctx.extensions.impz.io.printError(
          `impz: ${left.imp}: not restorable, the backup holds none of its files: ${left.reason}`,
        );
      }

      // a backup holds no secret's value
      if (result.database !== undefined) {
        const database = result.database;

        if (database.tokens.length > 0) {
          ctx.extensions.impz.io.printError(`impz: tokens restored: ${database.tokens.join(', ')}`);
        }

        if (database.secrets.length > 0) {
          ctx.extensions.impz.io.printError(
            `impz: secrets restored without values: ${database.secrets.join(', ')}; add each with impz secrets add <name> --replace`,
          );
        }

        for (const skipped of database.skipped) {
          ctx.extensions.impz.io.printError(`impz: ${skipped.name} left out: ${skipped.reason}`);
        }
      }

      const imps = result.imps.length === 0 ? [] : await client.imps.list();

      const restoredIDs = new Set(result.imps.map((imp) => imp.id));

      impz.print({ ...result, imps: imps.filter((imp) => restoredIDs.has(imp.id)) }, (restored) =>
        formatImps(restored.imps),
      );

      const failed = result.failed ?? [];

      for (const left of failed) {
        ctx.extensions.impz.io.printError(`impz: ${left.imp}: not restored: ${left.reason}`);
      }

      if (result.backup !== undefined) {
        const skipped = result.skipped ?? [];
        const names = skipped.length > 0 ? ` (${skipped.join(', ')})` : '';

        ctx.extensions.impz.io.printError(
          `impz: backup of ${result.backup.time.toISOString()}: ${String(result.imps.length)} restored, ${String(skipped.length)} here already and left as they are${names}, ${String(failed.length)} not restored`,
        );
      }

      // a restore of one imp that comes back without its image is done: running it again is refused
      if (result.backup !== undefined && failed.length > 0) {
        throw new RefusedError(
          'RESTORE_INCOMPLETE',
          'some of the backup was not restored; fix the causes above, then run it again',
        );
      }
    }),
});

const checkCommand = defineCommand({
  name: 'check',
  description: 'Read back part of the repository and verify it (restic check)',
  args: {
    subset: { type: 'string', description: 'how much to read: 5% (default), 1/10 or 2G' },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const impz = ctx.extensions.impz;

      const changed = await client.backups.check({
        ...(ctx.values.subset !== undefined && { subset: ctx.values.subset }),
        waitSeconds: WAIT_SECONDS,
      });

      await waitForChangeEnd(client, changed, {
        waitFor: (id) => waitWithProgress(client, impz.io, { id, host: impz.host }),
      });

      impz.print({}, () => 'the repository checks out');
    }),
});

export const backupsCommand = defineGroup({
  name: 'backups',
  description: 'Off-host backups of every imp (restic)',
  subCommands: { list: listCommand, run: runCommand, restore: restoreCommand, check: checkCommand },
});
