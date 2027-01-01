import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toSettledResult } from '@zgeoff/std';
import * as z from 'zod';
import {
  REPO_ROOT,
  instance,
  runChecked,
  runCommand,
  runDevScript,
  runInContainer,
} from './instance';
import type { DevInstance } from './instance';
import { runImp } from './run-imp';
import { waitFor } from './wait-for';
import { writeMetric } from './write-metric';

export const SEAWEEDFS_IMAGE =
  'mirror.gcr.io/chrislusf/seaweedfs:4.58@sha256:f26673b1a6c7545d8b68f70513ebe07b71d2c5d1173357039e5b679bcb5ea168';

const BUCKET = 'imp-e2e';
const BACKUP_REPOSITORY = `s3:http://127.0.0.1:9000/${BUCKET}`;
const BACKUP_PROXY = '/src/testing/e2e-harness/src/serve-backup-s3-proxy.ts';

export interface BackupSecrets {
  // Under the repo, which the dev container mounts at /src.
  readonly directory: string;
  readonly envFile: string;
  readonly passwordInContainer: string;
  readonly accessKey: string;
  readonly secretKey: string;
}

export function buildBackupEnv(
  secrets: Readonly<BackupSecrets>,
  intervalS: number,
): Readonly<Record<string, string>> {
  return {
    IMP_BACKUP_REPOSITORY: BACKUP_REPOSITORY,
    IMP_BACKUP_PASSWORD_FILE: secrets.passwordInContainer,
    IMP_BACKUP_INTERVAL_S: String(intervalS),
    IMP_BACKUP_MEMORY_MIB: '256',
    IMP_DEV_BACKUP_ENV_FILE: secrets.envFile,

    // restic reads a disk's whole size, holes and all, on every run, so a drill's imps take the
    // smallest disk an image allows (4 GiB) in place of the 32 GiB default
    IMP_DEFAULT_DISK_GIB: '4',
  };
}

export function findPackKey(listing: string): string | undefined {
  return /<Key>(?<key>data\/[^<]+)<\/Key>/v.exec(listing)?.groups?.['key'];
}

const SkipSchema = z.object({ name: z.string(), reason: z.string() });

const BackupRunSchema = z.object({
  snapshotID: z.string(),
  imps: z.array(z.string()),
  skipped: z.array(SkipSchema),
  excluded: z.array(SkipSchema),
  dataAddedBytes: z.number(),
  durationMs: z.number(),
  warning: z.string().optional(),
});

const PointSchema = z.object({ id: z.string(), time: z.coerce.date(), imps: z.array(z.string()) });
const CheckSchema = z.object({ at: z.coerce.date(), error: z.string().optional() });

const BackupStatusSchema = z.object({
  points: z.array(PointSchema),
  lastRunAt: z.coerce.date().nullable(),
  lastPruneAt: z.coerce.date().nullable(),
  lastCheck: CheckSchema.nullable(),
});

// One set per dev instance, kept across runs: impd reads the keys at its start, so the backups
// suites' settings hold them, and each test starts the S3 server afresh with the same keys.
export function readBackupSecrets(target: Readonly<DevInstance> = instance): BackupSecrets {
  const directory = join(REPO_ROOT, '.cache', 'e2e', `backups-${target.container}`);
  const envFile = join(directory, 'restic.env');
  const passwordFile = join(directory, 'restic-password');
  const accessKey = 'e2e-backups';

  // The env file goes last, so a set it holds is whole.
  if (!existsSync(envFile)) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(passwordFile, randomBytes(24).toString('hex'), { mode: 0o644 });

    writeFileSync(
      envFile,
      `AWS_ACCESS_KEY_ID=${accessKey}\nAWS_SECRET_ACCESS_KEY=${randomBytes(18).toString('hex')}\n`,
    );
  }

  const secretKey = /^AWS_SECRET_ACCESS_KEY=(?<key>.+)$/mv.exec(readFileSync(envFile, 'utf8'))
    ?.groups?.['key'];

  if (secretKey === undefined) {
    throw new Error(`${envFile} holds no AWS_SECRET_ACCESS_KEY`);
  }

  return {
    directory,
    envFile,
    passwordInContainer: `/src/${passwordFile.slice(REPO_ROOT.length + 1)}`,
    accessKey,
    secretKey,
  };
}

// The backups suites' settings: impd backs up to the drill repository from the suite's reboot on.
// An hour's interval keeps scheduled runs out of the tests, which run their own.
export function readBackupSuiteSettings(
  target: Readonly<DevInstance> = instance,
): Readonly<Record<string, string>> {
  return { ...buildBackupEnv(readBackupSecrets(target), 3600), IMP_BACKUP_KEEP: 'hourly=1' };
}

const LOCAL_REPOSITORY = '/var/tmp/e2e-backup-repository';

// The settings of a suite that needs no S3 server: the repository is a folder in the instance.
export function readLocalBackupSettings(
  target: Readonly<DevInstance> = instance,
): Readonly<Record<string, string>> {
  const { IMP_DEV_BACKUP_ENV_FILE: _, ...env } = buildBackupEnv(readBackupSecrets(target), 3600);

  return { ...env, IMP_BACKUP_REPOSITORY: LOCAL_REPOSITORY };
}

export async function runLocalRestic(...args: readonly string[]): Promise<string> {
  const result = await runInContainer([
    'restic',
    '--no-lock',
    '--repo',
    LOCAL_REPOSITORY,
    '--password-file',
    readBackupSecrets().passwordInContainer,
    ...args,
  ]);

  if (result.exitCode !== 0) {
    throw new Error(`restic ${args[0] ?? ''}: ${result.stderr}`);
  }

  return result.stdout;
}

function readS3ServerName(): string {
  return `${instance.container}-s3`;
}

interface BackupRepositoryOptions {
  readonly isObserved?: boolean;
}

// SeaweedFS shares impd's network. Keep the repository URL on port 9000 in both modes.
async function startS3Server(
  secrets: Readonly<BackupSecrets>,
  options?: BackupRepositoryOptions,
): Promise<void> {
  await stopS3Server();

  const isObserved = options?.isObserved === true;

  await runChecked([
    'docker',
    'run',
    '-d',
    '--name',
    readS3ServerName(),
    '--network',
    `container:${instance.container}`,
    '--tmpfs',
    '/data:size=2g',
    '-e',
    `AWS_ACCESS_KEY_ID=${secrets.accessKey}`,
    '-e',
    `AWS_SECRET_ACCESS_KEY=${secrets.secretKey}`,
    SEAWEEDFS_IMAGE,
    'mini',
    '-dir=/data',
    '-ip=127.0.0.1',
    '-ip.bind=127.0.0.1',
    isObserved ? '-s3.port=19000' : '-s3.port=9000',
    '-admin.ui=false',
    '-admin.port.legacy=0',
    '-webdav=false',
    '-mq.broker=false',
    '-vector=false',
    '-s3.port.iceberg=0',
    '-s3.port.lance=0',
  ]);

  if (isObserved) {
    await runChecked(['docker', 'exec', '-d', instance.container, 'bun', BACKUP_PROXY]);
  }

  await waitFor('the S3 server to answer', async () => {
    const result = await runInContainer(['curl', '-sf', 'http://127.0.0.1:9000/healthz']);

    if (result.exitCode !== 0) {
      throw new Error(result.stderr);
    }
  });

  // a scheduled backup's restic can make the bucket first, and the server then answers 409
  const made = await runS3(secrets, 'PUT', '');

  if (made.exitCode !== 0 && !made.stdout.includes('<Code>BucketAlreadyOwnedByYou</Code>')) {
    throw new Error(`the bucket: ${made.stdout}${made.stderr}`);
  }
}

async function stopS3Server(): Promise<void> {
  await runInContainer([
    'curl',
    '-fsS',
    '--max-time',
    '2',
    '--request',
    'POST',
    'http://127.0.0.1:9000/__backup_test__/stop',
  ]);

  await runCommand(['docker', 'rm', '-f', readS3ServerName()]);
}

const SnapshotID = z.string().regex(/^[0-9a-f]{64}$/u);

const RetentionObservation = z.object({
  snapshotID: SnapshotID,
  committedSnapshotID: SnapshotID.nullable(),
  atMs: z.int().nonnegative(),
});

const BackupProxyStatus = z.object({
  isWaiting: z.boolean(),
  lastUploadedSnapshotID: SnapshotID.nullable(),
  refusal: RetentionObservation.nullable(),
  retained: RetentionObservation.nullable(),
});

type BackupProxyAction =
  | 'hold'
  | 'release'
  | 'deny-retention'
  | 'allow-retention-on-next-upload'
  | 'status';

export async function runBackupProxyControl(action: BackupProxyAction) {
  const result = await runInContainer([
    'curl',
    '-fsS',
    '--max-time',
    '2',
    '--request',
    'POST',
    `http://127.0.0.1:9000/__backup_test__/${action}`,
  ]);

  if (result.exitCode !== 0) {
    throw new Error(`Backup proxy ${action}: ${result.stderr}`);
  }

  return BackupProxyStatus.parse(JSON.parse(result.stdout));
}

export async function withBackupUploadHeld<Run, Observation>(
  upload: () => Promise<Run>,
  observe: () => Promise<Observation>,
) {
  await runBackupProxyControl('hold');

  const backup = toSettledResult(Promise.try(upload));
  let observed: Observation;

  try {
    await waitFor(
      'Restic to reach the snapshot upload',
      async () => {
        const proxy = await runBackupProxyControl('status');

        if (!proxy.isWaiting) {
          throw new Error('Restic has not written its snapshot');
        }
      },
      { timeoutMs: 30_000 },
    );

    observed = await observe();
  } finally {
    await runBackupProxyControl('release');
    await backup;
  }

  const result = await backup;

  if (result.status === 'rejected') {
    throw result.reason;
  }

  return { run: result.value, observed };
}

export function runS3(
  secrets: Readonly<BackupSecrets>,
  method: string,
  path: string,
  ...curlArgs: readonly string[]
) {
  return runInContainer([
    'curl',
    '-sS',
    '--fail-with-body',
    '-X',
    method,
    '--aws-sigv4',
    'aws:amz:us-east-1:s3',
    '--user',
    `${secrets.accessKey}:${secrets.secretKey}`,
    ...curlArgs,
    `http://127.0.0.1:9000/${BUCKET}${path}`,
  ]);
}

function buildResticExecArgs(
  secrets: Readonly<BackupSecrets>,
  args: readonly string[],
): readonly string[] {
  return [
    '--env-file',
    secrets.envFile,
    '-e',
    `RESTIC_REPOSITORY=${BACKUP_REPOSITORY}`,
    '-e',
    `RESTIC_PASSWORD_FILE=${secrets.passwordInContainer}`,
    instance.container,
    'restic',
    ...args,
  ];
}

export function runRestic(secrets: Readonly<BackupSecrets>, ...args: readonly string[]) {
  return runCommand(['docker', 'exec', ...buildResticExecArgs(secrets, args)]);
}

export function startRestic(secrets: Readonly<BackupSecrets>, ...args: readonly string[]) {
  return runCommand(['docker', 'exec', '-d', ...buildResticExecArgs(secrets, args)]);
}

export async function runBackup() {
  const stdout = await runImp('backups', 'run');

  return BackupRunSchema.parse(JSON.parse(stdout));
}

const BACKUP_STATE_FILE = '/var/lib/imp/backup/state.json';

async function clearBackupSuccess(): Promise<void> {
  const result = await runInContainer([
    'sqlite3',
    '-cmd',
    '.timeout 2000',
    '/var/lib/imp/db/imp.sqlite',
    'DELETE FROM backup_last_success',
  ]);

  if (result.exitCode !== 0) {
    throw new Error(`The previous backup success could not be cleared: ${result.stderr}`);
  }
}

type BackupRun = z.infer<typeof BackupRunSchema>;

type BackupSeedState = Readonly<{ lastRunAt: Date }>;

export interface BackupDrill {
  readonly resetState: () => Promise<void>;
  readonly reboot: (
    overrides: Readonly<Record<string, string>>,
    state?: BackupSeedState,
  ) => Promise<void>;
  readonly startS3Server: typeof startS3Server;
  readonly runBackup: () => Promise<BackupRun>;
}

interface BackupDrillDeps {
  // The suite's settings, which the instance runs on until a test reboots over them.
  readonly suiteEnv: Readonly<Record<string, string>>;

  // Whether the instance runs on these settings: a lone journey's instance runs on its own.
  readonly probeOnSettings: (env: Readonly<Record<string, string>>) => Promise<boolean>;

  readonly removeState: () => Promise<void>;
  readonly writeState: (state: BackupSeedState) => Promise<void>;
  readonly reboot: (env: Readonly<Record<string, string>>) => Promise<void>;
  readonly startS3Server: typeof startS3Server;
  readonly stopS3Server: () => Promise<void>;
  readonly runBackup: () => Promise<BackupRun>;
  readonly writeMetric: (key: string, value: unknown) => void;
  readonly now: () => number;
}

export function wireBackupDrill(stack: AsyncDisposableStack, metric: string): BackupDrill {
  return createBackupDrill(stack, metric, {
    suiteEnv: readBackupSuiteSettings(),
    probeOnSettings: async (env) => {
      const result = await runInContainer(['env']);

      if (result.exitCode !== 0) {
        throw new Error(`the instance's settings could not be read: ${result.stderr}`);
      }

      const lines = new Set(result.stdout.split('\n'));

      // The env file's path is the dev script's own, which it hands docker, not impd.
      return Object.entries(env)
        .filter(([key]) => !key.startsWith('IMP_DEV_'))
        .every(([key, value]) => lines.has(`${key}=${value}`));
    },
    removeState: async () => {
      const removed = await runInContainer(['rm', '-f', BACKUP_STATE_FILE]);

      if (removed.exitCode !== 0) {
        throw new Error(`the backup state could not go: ${removed.stderr}`);
      }

      await clearBackupSuccess();
    },
    writeState: async (state) => {
      const written = await runInContainer([
        'sh',
        '-c',
        'mkdir -p "$(dirname "$1")" && printf %s "$2" > "$1"',
        'sh',
        BACKUP_STATE_FILE,
        JSON.stringify(state),
      ]);

      if (written.exitCode !== 0) {
        throw new Error(`the backup state could not be written: ${written.stderr}`);
      }

      await clearBackupSuccess();
    },
    reboot: (env) => runDevScript('reboot', instance, env),
    startS3Server,
    stopS3Server,
    runBackup,
    writeMetric,
    now: Date.now,
  });
}

export function createBackupDrill(
  stack: AsyncDisposableStack,
  metric: string,
  deps: Readonly<BackupDrillDeps>,
): BackupDrill {
  const spans = { rebootMs: 0, s3ServerMs: 0, runsMs: 0, rebootBackMs: 0 };
  const reached = { isRebooted: false, isS3ServerUp: false };

  // The settings a reboot goes back to: the suite's, or a lone journey's own.
  const home: { env: Readonly<Record<string, string>> | null } = { env: null };

  const readHomeEnv = async (): Promise<Readonly<Record<string, string>>> => {
    if (home.env === null) {
      const isOnSuite = await deps.probeOnSettings(deps.suiteEnv);

      home.env = isOnSuite ? deps.suiteEnv : {};
    }

    return home.env;
  };

  const rebootOnto = async (
    env: Readonly<Record<string, string>>,
    state?: BackupSeedState,
  ): Promise<void> => {
    const rebootStarted = deps.now();

    await (state === undefined ? deps.removeState() : deps.writeState(state));

    reached.isRebooted = true;

    await deps.reboot(env);

    spans.rebootMs += deps.now() - rebootStarted;
  };

  stack.defer(() => {
    deps.writeMetric(metric, spans);
  });

  stack.defer(async () => {
    if (reached.isS3ServerUp) {
      await deps.stopS3Server();
    }
  });

  // Before the S3 server stops: impd's shutdown waits for a scheduled run, which
  // retries for seconds against a server that is gone.
  stack.defer(async () => {
    if (!reached.isRebooted) {
      return;
    }

    const back = deps.now();

    await deps.reboot(home.env ?? deps.suiteEnv);

    spans.rebootBackMs += deps.now() - back;
  });

  return {
    // impd sets up the repository at each run, so a fresh S3 server is an empty one with no reboot.
    // A run marked just done keeps scheduled runs off, and drops an earlier test's prune and
    // check. A lone journey's instance reboots onto the suite's settings first, and back after.
    resetState: async () => {
      if ((await readHomeEnv()) !== deps.suiteEnv) {
        await rebootOnto(deps.suiteEnv);
      }

      await deps.writeState({ lastRunAt: new Date(deps.now()) });
    },

    // For a test that needs settings of its own. impd keeps its last prune time across reboots
    // and prunes once a day, so an earlier test's prune would hold off this one's.
    reboot: async (overrides, state) => {
      await readHomeEnv();
      await rebootOnto({ ...deps.suiteEnv, ...overrides }, state);
    },
    startS3Server: async (secrets, options) => {
      const s3ServerStarted = deps.now();

      reached.isS3ServerUp = true;

      await deps.startS3Server(secrets, options);

      spans.s3ServerMs += deps.now() - s3ServerStarted;
    },
    runBackup: async () => {
      const started = deps.now();

      const run = await deps.runBackup();

      spans.runsMs += deps.now() - started;

      return run;
    },
  };
}

export async function readBackupStatus() {
  const stdout = await runImp('backups', 'list');

  return BackupStatusSchema.parse(JSON.parse(stdout));
}
