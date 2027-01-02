import { expect, onTestFinished } from 'bun:test';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { StageMark } from '../../core/drivers/disk/types';
import { readMounts } from '../../platform/process/read-mounts';
import { buildDiskStages } from '../../vm/storage/build-disk-stages';
import { createZfsCommands, parseZfsMounts } from '../../vm/storage/zfs/zfs-commands';
import { buildStubZfsFiles } from '../vm/build-stub-zfs-files';
import { DISK_ID, WORK_ID } from './constants';
import type { createDiskFixture } from './create-disk-fixture';
import { diskEffects } from './disk-effects';
import { startDiskImpd } from './start-disk-impd';
import type { DiskCall, DiskCut, Resource } from './types';

type Fixture = Awaited<ReturnType<typeof createDiskFixture>>;

export async function runDiskReplay(
  fixture: Fixture,
  call: DiskCall,
  afterEffect?: () => void,
  mark?: StageMark,
) {
  const resource = fixture.resource;
  const isUnit = resource.kind === 'stand-in' || resource.kind === 'stub-zfs';

  await interrupt(resource, call, 'before', mark);

  // Opening impd already swept storage before the explicit start. The next child could repair it.
  if (isUnit && call === 'start') {
    await diskEffects.start(fixture);
  }

  if (call === 'swapDisk') {
    await interrupt(resource, call, 'saved', mark);

    if (resource.root === null) {
      const paths = buildDiskStages(join(resource.dataDir, 'staging'), WORK_ID);

      expect(readFileSync(join(paths.old, 'disk.ext4'), 'utf8')).toBe('before');
    } else {
      const paths = buildDiskStages(`${resource.root}/staging`, WORK_ID);

      await expect(readUnmountedDisk(fixture, paths.old, 'rootfs.ext4')).resolves.toBe('before');
    }
  }

  if (resource.root !== null && (call === 'createDisk' || call === 'stageDisk')) {
    await interrupt(resource, call, 'cloned');

    const paths = buildDiskStages(`${resource.root}/staging`, WORK_ID);
    const clone = call === 'createDisk' ? `${resource.root}/disks/${DISK_ID}` : paths.stage;

    await expect(readUnmountedDisk(fixture, clone, 'disk.ext4')).resolves.toBe('source');
  }

  const result = await interrupt(resource, call, 'after', mark);

  if (isUnit) {
    if (call === 'start') {
      expect(result).toStrictEqual({ explicitStarts: 1 });
    }

    await diskEffects[call](fixture, result);
  }

  afterEffect?.();

  return startDiskImpd(fixture.stack, resource);
}

async function interrupt(resource: Resource, call: DiskCall, moment: DiskCut, mark?: StageMark) {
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

  invariant(child.signalCode === 'SIGKILL', `expected SIGKILL ${moment} ${call}: ${error}`);

  const file = join(resource.directory, 'cut');

  const cut = z
    .object({ call: z.literal(call), moment: z.literal(moment), value: z.unknown().optional() })
    .parse(JSON.parse(readFileSync(file, 'utf8')));

  unlinkSync(file);

  return cut.value;
}

async function readUnmountedDisk(fixture: Fixture, dataset: string, file: string) {
  const resource = fixture.resource;

  if (resource.kind === 'stub-zfs') {
    const files = buildStubZfsFiles(resource.dataDir, new Map());

    return readFileSync(join(files.buildStashDir(dataset), file), 'utf8');
  }

  // The child died after clone or rename, before recovery mounted this legacy dataset.
  expect([...parseZfsMounts(readMounts()).values()]).not.toContain(dataset);

  await using stack = new AsyncDisposableStack();

  const directory = mkdtempSync(join(resource.dataDir, 'inspect-'));

  stack.defer(() => {
    rmdirSync(directory);
  });

  const zfs = createZfsCommands(fixture.command);

  await zfs.mount(dataset, directory, { isReadOnly: true });

  stack.defer(() => zfs.unmount(directory));

  return readFileSync(join(directory, file), 'utf8');
}
