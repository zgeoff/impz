import * as z from 'zod';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import type { CommandResult, CommandRunner } from '../../platform/process/command-runner';
import type { BackupConfig, BackupKeep } from './backup-config';

type ResticRunner = (
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  signal?: AbortSignal,
) => Promise<CommandResult>;

const BACKUP_TAG = 'imp-backup';

// The container's own hostname changes with every container, which would
// split restic's retention into groups.
const RESTIC_HOST = 'impd';
const NO_REPOSITORY_EXIT = 10;
const LOCKED_EXIT = 11;

// Another restic can hold the lock: a list during a prune, the user's own
// restic, or a second host on a shared repository. The wait outlasts impd's
// own short commands and stops short of a whole prune.
const RETRY_LOCK = '2m';
const LOCK_HOLDER = /locked.* by PID /v;
const NO_SNAPSHOT = 'no matching ID found';

const SnapshotSchema = z.object({
  id: z.string(),
  time: z.coerce.date(),
  paths: z.array(z.string()),
  tags: z.array(z.string()).nullish(),
});

const ExitErrorSchema = z.object({ message_type: z.literal('exit_error'), message: z.string() });

const SummarySchema = z.object({
  message_type: z.literal('summary'),
  snapshot_id: z.string(),
  files_new: z.number(),
  files_changed: z.number(),
  files_unmodified: z.number(),
  data_added: z.number(),
});

/* @internal */
export class ResticError extends Error {
  override name = 'ResticError';

  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);

    this.exitCode = exitCode;
  }
}

export interface ResticSnapshot {
  readonly id: string;
  readonly time: Date;
  readonly paths: readonly string[];
  readonly tags: readonly string[];
}

interface ResticSummary {
  readonly snapshotId: string;
  readonly filesNew: number;
  readonly filesChanged: number;
  readonly filesUnmodified: number;
  readonly dataAddedBytes: number;
}

export interface Restic {
  readonly setupRepository: () => Promise<void>;
  readonly backup: (
    directory: string,
    tags: readonly string[],
    signal?: AbortSignal,
  ) => Promise<ResticSummary>;
  readonly forget: (keep: BackupKeep) => Promise<void>;
  readonly prune: () => Promise<void>;
  readonly check: (readDataSubset: string, signal?: AbortSignal) => Promise<void>;

  // restic unlock removes only stale locks: a dead restic's on this host, or
  // old ones.
  readonly unlock: () => Promise<void>;
  readonly listSnapshots: () => Promise<ResticSnapshot[]>;
  readonly dump: (snapshotId: string, path: string) => Promise<string>;
  readonly restore: (
    snapshotId: string,
    directory: string,
    target: string,
    signal?: AbortSignal,
  ) => Promise<void>;
}

interface ResticDeps {
  readonly config: BackupConfig;
  readonly cacheDir: string;
  readonly runCommand: CommandRunner;
  readonly run?: ResticRunner;
  readonly ignoresChangeTime?: boolean;
}

export function createRestic(deps: ResticDeps): Restic {
  const run: ResticRunner =
    deps.run ??
    ((argv, childEnv, signal) =>
      deps.runCommand(argv, { env: childEnv, ...(signal !== undefined && { signal }) }));

  // impd's env holds TAILSCALE_AUTHKEY, so restic gets only what it needs. The
  // password stays in its file and never reaches an argv or a log line.
  const env: Record<string, string> = {
    ...pickEnv(process.env),
    RESTIC_REPOSITORY: deps.config.repository,
    RESTIC_PASSWORD_FILE: deps.config.passwordFile,
    RESTIC_CACHE_DIR: deps.cacheDir,
    GOMAXPROCS: String(deps.config.cpus),
    GOMEMLIMIT: `${String(deps.config.memoryMib)}MiB`,
  };

  const runRestic = (args: readonly string[], signal?: AbortSignal): Promise<CommandResult> =>
    run(
      ['nice', '-n', '19', 'ionice', '-c', '3', 'restic', '--retry-lock', RETRY_LOCK, ...args],
      env,
      signal,
    );

  const runChecked = async (args: readonly string[], signal?: AbortSignal): Promise<string> => {
    const result = await runRestic(args, signal);

    // the exit of a restic that a cancel stopped says nothing about the repository
    signal?.throwIfAborted();

    if (result.exitCode !== 0) {
      throw new ResticError(
        `restic ${args[0] ?? ''} exited ${String(result.exitCode)}: ${readReason(result)}`,
        result.exitCode,
      );
    }

    return result.stdout;
  };

  const runForSnapshot = async (
    snapshotId: string,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> => {
    try {
      return await runChecked(args, signal);
    } catch (error) {
      if (error instanceof ResticError && error.message.includes(NO_SNAPSHOT)) {
        throw buildNotFoundError('backup', snapshotId);
      }

      throw error;
    }
  };

  return {
    setupRepository: async () => {
      const found = await runRestic(['cat', 'config', '--quiet']);

      if (found.exitCode === NO_REPOSITORY_EXIT) {
        await runChecked(['init', '--quiet']);
      } else if (found.exitCode !== 0) {
        throw new ResticError(
          `restic cat config exited ${String(found.exitCode)}: ${readReason(found)}`,
          found.exitCode,
        );
      }
    },

    backup: async (directory, tags, signal) => {
      // Linking the same immutable disk into the XFS tree changes its ctime.
      const changeTimeArgs = deps.ignoresChangeTime === true ? ['--ignore-ctime'] : [];
      const tagArgs = [BACKUP_TAG, ...tags].flatMap((tag) => ['--tag', tag]);

      const stdout = await runChecked(
        ['backup', '--json', ...changeTimeArgs, '--host', RESTIC_HOST, ...tagArgs, directory],
        signal,
      );

      return parseBackupSummary(stdout);
    },

    forget: async (keep) => {
      await runChecked([
        'forget',
        '--quiet',
        '--tag',
        BACKUP_TAG,
        '--group-by',
        'host',
        '--keep-hourly',
        String(keep.hourly),
        '--keep-daily',
        String(keep.daily),
        '--keep-weekly',
        String(keep.weekly),
      ]);
    },

    prune: async () => {
      await runChecked(['prune', '--quiet']);
    },

    check: async (readDataSubset, signal) => {
      await runChecked(['check', '--quiet', `--read-data-subset=${readDataSubset}`], signal);
    },

    unlock: async () => {
      await runChecked(['unlock', '--quiet']);
    },

    // A list only reads snapshot files, and a lock would make it wait behind a
    // prune or a check, or make them fail.
    listSnapshots: async () => {
      const stdout = await runChecked(['snapshots', '--no-lock', '--json', '--tag', BACKUP_TAG]);

      return parseSnapshots(stdout);
    },

    dump: (snapshotId, path) => runForSnapshot(snapshotId, ['dump', '--quiet', snapshotId, path]),

    restore: async (snapshotId, directory, target, signal) => {
      await runForSnapshot(
        snapshotId,
        ['restore', '--quiet', '--sparse', '--target', target, `${snapshotId}:${directory}`],
        signal,
      );
    },
  };
}

export function parseSnapshots(stdout: string): ResticSnapshot[] {
  const parsed = z.array(SnapshotSchema).parse(JSON.parse(stdout || '[]'));

  return parsed
    .map((snapshot) => ({
      id: snapshot.id,
      time: snapshot.time,
      paths: snapshot.paths,
      tags: snapshot.tags ?? [],
    }))
    .toSorted((left, right) => left.time.getTime() - right.time.getTime());
}

/* @internal */
export function parseBackupSummary(stdout: string): ResticSummary {
  const lines = stdout.trim().split('\n');
  const summary = SummarySchema.parse(JSON.parse(lines.at(-1) ?? '{}'));

  return {
    snapshotId: summary.snapshot_id,
    filesNew: summary.files_new,
    filesChanged: summary.files_changed,
    filesUnmodified: summary.files_unmodified,
    dataAddedBytes: summary.data_added,
  };
}

const PASSED_ENV = /^(?:PATH|HOME|TMPDIR|AWS_[A-Z_]+|B2_[A-Z_]+)$/v;

function pickEnv(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] => PASSED_ENV.test(entry[0]) && entry[1] !== undefined,
    ),
  );
}

export function isResticLocked(error: unknown): boolean {
  return error instanceof ResticError && error.exitCode === LOCKED_EXIT;
}

// For a lock, restic's useful line names the holder, not the unlock hint or
// --retry-lock's waiting line; with --json the reason sits in exit_error.
function readReason(result: CommandResult): string {
  const lines = (result.stderr || result.stdout).trim().split('\n');
  const last = lines.at(-1) ?? '';
  const message = readExitErrorMessage(last);
  const reasonLines = message === null ? lines : message.split('\n');
  const holder = reasonLines.find((line) => LOCK_HOLDER.test(line));

  if (holder !== undefined) {
    return holder;
  }

  if (message !== null || result.exitCode === LOCKED_EXIT) {
    return reasonLines[0] ?? '';
  }

  return last;
}

function readExitErrorMessage(line: string): string | null {
  try {
    const parsed = ExitErrorSchema.safeParse(JSON.parse(line));

    return parsed.success ? parsed.data.message : null;
  } catch {
    return null;
  }
}
