import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveArtifactPartPath } from './resolve-artifact-part-path';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-part-path-test-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directory };
}

test('#resolveArtifactPartPath picks the captured disk', async () => {
  const ctx = await setupTest();

  await writeFile(join(ctx.directory, 'disk.ext4'), 'disk');

  expect(resolveArtifactPartPath(ctx.directory, 'disk')).toBe(join(ctx.directory, 'disk.ext4'));
});

test('#resolveArtifactPartPath picks the root filesystem when no disk was captured', async () => {
  const ctx = await setupTest();

  await writeFile(join(ctx.directory, 'rootfs.ext4'), 'rootfs');

  expect(resolveArtifactPartPath(ctx.directory, 'disk')).toBe(join(ctx.directory, 'rootfs.ext4'));
});

test.each([{ part: 'vmstate' as const }, { part: 'mem' as const }])(
  '#resolveArtifactPartPath picks the file of the $part part',
  (row) => {
    const directory = '/artifacts/sl-0193';

    expect(resolveArtifactPartPath(directory, row.part)).toBe(`${directory}/${row.part}`);
  },
);

test('#resolveArtifactPartPath refuses a part that artifact files do not hold yet', async () => {
  const ctx = await setupTest();

  expect(() => resolveArtifactPartPath(ctx.directory, 'config')).toThrowWithMessage(
    Error,
    'artifact files hold no config part yet',
  );
});
