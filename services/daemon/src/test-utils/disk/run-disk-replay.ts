import { onTestFinished } from 'bun:test';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import type { StageMark } from '../../core/drivers/disk/types';
import type { createDiskFixture } from './create-disk-fixture';
import { startDiskImpd } from './start-disk-impd';
import type { DiskCall } from './types';

export async function runDiskReplay(
  fixture: Awaited<ReturnType<typeof createDiskFixture>>,
  call: DiskCall,
  afterEffect?: () => void,
  mark?: StageMark,
) {
  const resource = fixture.resource;
  const moments = pickMoments(call, resource.root !== null);

  for (const moment of moments) {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'run-disk-cut.ts'),
        JSON.stringify(resource),
        call,
        moment,
        mark ?? '',
      ],
      { env: { ...process.env, TMPDIR: resource.directory }, stderr: 'pipe', stdout: 'ignore' },
    );

    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });

    const error = await new Response(child.stderr).text();

    await child.exited;

    invariant(child.signalCode === 'SIGKILL', error);
  }

  afterEffect?.();

  return startDiskImpd(fixture.stack, resource);
}

function pickMoments(call: DiskCall, isZFS: boolean) {
  if (call === 'swapDisk') {
    return ['before', 'saved', 'after'];
  }

  return isZFS && (call === 'createDisk' || call === 'stageDisk')
    ? ['before', 'cloned', 'after']
    : ['before', 'after'];
}
