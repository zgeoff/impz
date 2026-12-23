import { TAR_TOTAL_RECORD } from '@impz/api';
import { openToolExec } from '@impz/client';
import {
  countFileBytes,
  createLocalExtractor,
  listLocalEntries,
  writeLocalEntries,
} from '@impz/local-tar';
import { RefusedError } from '../cli/refused-error';
import { toCallError } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import { loadCliConfig } from '../config/cli-config';
import type { CliConfig } from '../config/cli-config';
import type { CliEnv } from '../config/read-host-config';
import { openBunWebSocket } from '../exec/open-bun-web-socket';
import { buildTarArgs } from './build-tar-args';
import { createCopyProgress } from './copy-progress';
import type { CopyProgress, ProgressOutput } from './copy-progress';
import { createGuestStderr } from './create-guest-stderr';
import { parseCpArgs } from './parse-cp-args';
import type { CpPlan } from './parse-cp-args';

export interface CpOptions {
  readonly host: string | null;
  readonly env: CliEnv;
  readonly warn: (line: string) => void;
  readonly output: ProgressOutput;
  readonly now: () => number;
  readonly source: string;
  readonly target: string;
  readonly owner?: string;
}

export async function runCp(options: CpOptions): Promise<void> {
  const config = loadCliConfig(options.env, options.host, options.warn);
  const plan = parseCpArgs(options.source, options.target);

  if (options.owner !== undefined && plan.direction === 'download') {
    throw new UsageError('--owner sets the owner in the imp: it goes with a copy into the imp');
  }

  const progress = createCopyProgress(options.output, options.now);

  try {
    await (plan.direction === 'upload'
      ? runUpload(config, plan, options.owner, progress)
      : runDownload(config, plan, progress));
  } catch (error) {
    throw toCallError(error, config);
  }
}

async function runUpload(
  config: CliConfig,
  plan: CpPlan,
  owner: string | undefined,
  progress: CopyProgress,
): Promise<void> {
  // a missing local path fails before the imp wakes
  const entries = await listLocalEntries(plan.localPath);

  progress.setTotal(countFileBytes(entries));

  const stderr = createGuestStderr(writeStderr);

  const exec = await openToolExec({
    baseUrl: config.url,
    token: config.token,
    connect: openBunWebSocket,
    name: plan.name,
    tool: 'tar',
    args: buildTarArgs({ op: 'extract', path: plan.guestPath, owner }),
    onStdout: () => Promise.resolve(),
    onStderr: stderr.write,
  });

  try {
    await writeLocalEntries(entries, exec.writeStdin, progress, writeWarning);

    exec.endStdin();

    const code = await exec.waitExit();

    progress.finish();

    if (code !== 0) {
      throw new RefusedError('COPY_FAILED', `the copy into ${plan.name} failed`);
    }
  } finally {
    exec.close();
    stderr.end();
  }
}

function writeStderr(data: Uint8Array): void {
  process.stderr.write(data);
}

function writeWarning(text: string): void {
  console.error(`impz: ${text}`);
}

async function runDownload(config: CliConfig, plan: CpPlan, progress: CopyProgress): Promise<void> {
  const extractor = createLocalExtractor(plan.localPath, progress, writeWarning, TAR_TOTAL_RECORD);
  const stderr = createGuestStderr(writeStderr);

  const exec = await openToolExec({
    baseUrl: config.url,
    token: config.token,
    connect: openBunWebSocket,
    name: plan.name,
    tool: 'tar',
    args: buildTarArgs({ op: 'create', path: plan.guestPath }),
    onStdout: extractor.write,
    onStderr: stderr.write,
  });

  try {
    const code = await exec.waitExit();

    const refused = await extractor.end().catch((error: unknown) => {
      // no archive at all: the tool's own error says why
      if (code !== 0) {
        return 0;
      }

      throw error;
    });

    progress.finish();

    if (code !== 0) {
      throw new RefusedError('COPY_FAILED', `the copy out of ${plan.name} failed`);
    }

    if (refused > 0) {
      throw new RefusedError('COPY_FAILED', `${String(refused)} entries were not copied`);
    }
  } finally {
    exec.close();
    stderr.end();
  }
}
