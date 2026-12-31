import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { tryBuildWork } from './try-build-work';

test('it answers DISK_FULL for a write that finds the disk full', async () => {
  const refused = await tryBuildWork(() => writeFile('/dev/full', 'tar'));

  expect(refused).toMatchObject({ kind: 'refused', code: 'DISK_FULL' });
});

test('it throws a failure that is no refusal of a build again', async () => {
  const work = tryBuildWork(() => writeFile('/nonexistent/context.tar', 'tar'));

  await expect(work).rejects.toMatchObject({ code: 'ENOENT' });
});
