import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonValue } from '@impz/durable';
import type { CommandRunner } from '@impz/shared/commands/types';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import { buildImageRuntimeConfig } from '../derive-image-name';
import type { StartTimer } from '../types';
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
  readonly startTimer: StartTimer;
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
): Promise<Refused | null> {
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
      startTimer: options.startTimer,
      runExport: async (onStdout, signal) => {
        for await (const chunk of Bun.file(tarPath).stream()) {
          signal.throwIfAborted();

          await onStdout(chunk);
        }

        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    if (isRefused(usage)) {
      return usage;
    }

    const fixes =
      config === null
        ? usage
        : await writeImageConfig({
            tarPath: staged,
            contents: JSON.stringify(buildImageRuntimeConfig(config)),
            usage,
            run,
          });

    if (isRefused(fixes)) {
      return fixes;
    }

    const refused = await writeExt4Image(
      staged,
      join(directory, 'rootfs.ext4'),
      planRootfs({ bytes: usage.allocatedBytes, inodes: usage.inodes }),
      { run, fixes },
    );

    if (refused === null && config !== null) {
      writeFileSync(join(directory, 'config.json'), JSON.stringify(config, null, 2));
    }

    return refused;
  } finally {
    rmSync(staged, { force: true });
  }
}
