import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonValue } from '@impz/durable';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { buildImageRuntimeConfig } from '../derive-image-name';
import { createTarStarter } from './create-tar-starter';
import { planRootfs } from './plan-rootfs';
import type { SpawnTar } from './types';
import { writeExt4Image } from './write-ext4-image';
import { writeImageConfig } from './write-image-config';
import { writeStreamedTar } from './write-streamed-tar';
import type { TreeLimits } from './write-streamed-tar';

interface WriteTarRootfsOptions {
  readonly run: CommandRunner;
  readonly spawn: SpawnTar;
  readonly config?: JsonValue | null;
}

// The tar is copied into the staged directory under the same limits as an image build, and mke2fs
// reads that copy, so the archive cannot change between the listing and the write. The stage keeps
// the image's OCI config as `config.json`.
export async function writeTarRootfs(
  tarPath: string,
  directory: string,
  limits: Readonly<TreeLimits>,
  options: Readonly<WriteTarRootfsOptions>,
): Promise<void> {
  const run = options.run;
  const config = options.config ?? null;
  const staged = join(directory, 'root.tar');

  try {
    const usage = await writeStreamedTar({
      tarPath: staged,
      limits,
      signal: new AbortController().signal,
      source: 'the tar',
      run,
      startTar: createTarStarter(options.spawn),
      countTreeBytes: () => Promise.resolve(0),
      startTimer: startRealTimer,
      runExport: async (onStdout, signal) => {
        for await (const chunk of Bun.file(tarPath).stream()) {
          signal.throwIfAborted();

          await onStdout(chunk);
        }

        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    const fixes =
      config === null
        ? usage
        : await writeImageConfig({
            tarPath: staged,
            contents: JSON.stringify(buildImageRuntimeConfig(config)),
            usage,
            run,
          });

    await writeExt4Image(
      staged,
      join(directory, 'rootfs.ext4'),
      planRootfs({ bytes: usage.allocatedBytes, inodes: usage.inodes }),
      { run, fixes },
    );

    if (config !== null) {
      writeFileSync(join(directory, 'config.json'), JSON.stringify(config, null, 2));
    }
  } finally {
    rmSync(staged, { force: true });
  }
}
