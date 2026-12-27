import { onTestFinished } from 'bun:test';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import type { createDiskFixture } from './create-disk-fixture';
import { startDiskImpd } from './start-disk-impd';
import type { DiskCall } from './types';

export async function runDiskReplay(
  fixture: Awaited<ReturnType<typeof createDiskFixture>>,
  call: DiskCall,
  afterEffect?: () => void,
) {
  const resource = fixture.resource;

  const moments =
    resource.root !== null && call === 'createDisk'
      ? ['before', 'cloned', 'after']
      : ['before', 'after'];

  for (const moment of moments) {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'run-disk-cut.ts'),
        JSON.stringify(resource),
        call,
        moment,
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
