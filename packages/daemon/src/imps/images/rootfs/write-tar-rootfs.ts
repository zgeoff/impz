import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { planRootfs } from './plan-rootfs';
import { startTarProcess } from './start-tar-process';
import { writeExt4Image } from './write-ext4-image';
import { writeStreamedTar } from './write-streamed-tar';
import type { TreeLimits } from './write-streamed-tar';

// The tar is copied into the staged directory as tar lists it, under the same limits as an image
// build, and mke2fs reads that copy, so the archive cannot change between the listing and the
// write. The copy goes before the stage is published.
export async function writeTarRootfs(
  tarPath: string,
  directory: string,
  limits: Readonly<TreeLimits>,
): Promise<void> {
  const staged = join(directory, 'root.tar');

  try {
    const usage = await writeStreamedTar({
      tarPath: staged,
      limits,
      signal: new AbortController().signal,
      source: 'the tar',
      startTar: startTarProcess,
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

    await writeExt4Image(
      staged,
      join(directory, 'rootfs.ext4'),
      planRootfs({ bytes: usage.allocatedBytes, inodes: usage.inodes }),
      usage.linkFixes,
    );
  } finally {
    rmSync(staged, { force: true });
  }
}
