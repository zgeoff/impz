import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { runCommand } from '../../platform/process/run-command';
import { createStubUnsquashfs } from './create-stub-unsquashfs';

async function setupTest() {
  const directory = await mkdtemp(`${tmpdir()}/imp-stub-unsquashfs-`);

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory };
}

test('it prints an ELF agent of the machine it was made with', async () => {
  const ctx = await setupTest();

  const stub = createStubUnsquashfs({ directory: ctx.directoryPath, machine: 62 });

  const result = await runCommand(['unsquashfs', '-cat', 'drive.squashfs', 'imp-agent'], {
    env: { PATH: stub.path },
  });

  expect([result.exitCode, result.stdout.slice(1, 4), result.stdout.codePointAt(18)]).toStrictEqual(
    [0, 'ELF', 62],
  );
});
