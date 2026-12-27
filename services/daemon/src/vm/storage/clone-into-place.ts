import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { diskDeadline } from './disk-deadline';

export async function cloneIntoPlace(
  source: string,
  target: string,
  clone: (source: string, target: string) => Promise<void>,
): Promise<void> {
  const staged = `${target}.clone`;

  mkdirSync(dirname(target), { recursive: true });
  rmSync(staged, { force: true });

  try {
    await clone(source, staged);

    diskDeadline.getStore()?.throwIfAborted();
    renameSync(staged, target);
  } finally {
    rmSync(staged, { force: true });
  }
}
