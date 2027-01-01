import * as z from 'zod';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import { GUEST_BUILD_TAG } from '../constants';
import type { GuestExec, StartTimer } from '../types';
import type { TarUsage } from './types';
import { writeStreamedTar } from './write-streamed-tar';
import type { TreeLimits, WriteStreamedTarOptions } from './write-streamed-tar';

const ContainerIdSchema = z.string().regex(/^[a-f0-9]{64}$/v);
const OciConfigSchema = z.record(z.string(), z.unknown()).nullable();
const DIGEST_PREFIX = 'imp-build-';

export interface ExportedImage {
  // impd hashes the export as it reads it, so the builder names nothing on the host.
  readonly digest: string;
  readonly config: z.infer<typeof OciConfigSchema>;
  readonly usage: TarUsage;
}

interface WriteGuestTarOptions {
  readonly exec: GuestExec;
  readonly tarPath: string;
  readonly limits: Readonly<TreeLimits>;
  readonly signal: AbortSignal;
  readonly grow?: (totalBytes: number, writtenBytes: number) => Promise<void>;
  readonly startTimer: StartTimer;
  readonly run: WriteStreamedTarOptions['run'];
  readonly startTar: WriteStreamedTarOptions['startTar'];
  readonly countTreeBytes: WriteStreamedTarOptions['countTreeBytes'];
}

export async function writeGuestTar(
  options: WriteGuestTarOptions,
): Promise<ExportedImage | Refused> {
  const exec = options.exec;
  const signal = options.signal;

  const inspected = await exec(
    ['docker', 'image', 'inspect', '--format', '{{json .Config}}', GUEST_BUILD_TAG],
    { signal },
  );

  if (inspected.exitCode !== 0) {
    throw new Error(`docker image inspect in the builder: ${inspected.stderr.trim()}`);
  }

  const configText = inspected.stdout.trim();
  const config = OciConfigSchema.parse(JSON.parse(configText));

  const created = await exec(['docker', 'create', GUEST_BUILD_TAG, '/bin/true'], { signal });

  if (created.exitCode !== 0) {
    throw new Error(`docker create in the builder: ${created.stderr.trim()}`);
  }

  const containerId = ContainerIdSchema.parse(created.stdout.trim());
  const hash = createImageHash(configText);

  const usage = await writeStreamedTar({
    tarPath: options.tarPath,
    limits: options.limits,
    signal,
    source: 'docker export in the builder',
    grow: options.grow,
    startTimer: options.startTimer,
    run: options.run,
    startTar: options.startTar,
    countTreeBytes: options.countTreeBytes,
    runExport: (onStdout, exportSignal) =>
      exec(['docker', 'export', containerId], {
        signal: exportSignal,
        onStdout: async (chunk) => {
          await onStdout(chunk);

          hash.update(chunk);
        },
      }),
  });

  if (isRefused(usage)) {
    return usage;
  }

  return { digest: `${DIGEST_PREFIX}${hash.digest('hex')}`, config, usage };
}

const DIGEST_DOMAIN = 'imp build image v1\n';

function createImageHash(configText: string): Bun.CryptoHasher {
  const config = new TextEncoder().encode(configText);
  const length = new Uint8Array(8);

  new DataView(length.buffer).setBigUint64(0, BigInt(config.byteLength));

  const hash = new Bun.CryptoHasher('sha256');

  hash.update(DIGEST_DOMAIN);
  hash.update(length);
  hash.update(config);

  return hash;
}
