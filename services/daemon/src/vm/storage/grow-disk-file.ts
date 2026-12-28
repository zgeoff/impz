import type { CommandRunner } from '../../platform/process/command-runner';
import { runChecked } from '../../platform/process/run-checked';
import { readDiskSize } from './read-disk-size';

export async function growDiskFile(
  path: string,
  target: Readonly<{ bytes: number; purpose: 'create' | 'resize' }>,
  run: CommandRunner,
  signal: AbortSignal,
): Promise<void> {
  const bytes = target.bytes;

  const current = await readDiskSize(path, signal);

  if (current === null) {
    throw new Error(`missing disk ${path}`);
  }

  if (current === 0 && target.purpose === 'resize') {
    throw new Error('The disk is empty.');
  }

  if (bytes <= current) {
    return;
  }

  // A late command must never shrink a disk that a retry already grew. Wait for the
  // command to exit on abort before releasing the imp's turn.
  signal.throwIfAborted();

  await runChecked(
    ['truncate', '--no-create', `--size=>${String(bytes)}`, '--', path],
    { signal },
    run,
  );

  signal.throwIfAborted();

  const grown = await readDiskSize(path, signal);

  if (grown === null || grown < bytes) {
    throw new Error(`the disk at ${path} did not grow to ${String(bytes)} bytes`);
  }
}
