import { expect, onTestFinished, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTarArchive } from '@impz/shared/test-utils/build-tar-archive';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'impd-image-publishing-test-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const harness = await startTestImpd(stack);

  const tarPath = join(directory, 'root.tar');

  return {
    client: harness.client,
    createTestImage: harness.createTestImage,
    writeTar: (content: string | Uint8Array) => {
      writeFileSync(tarPath, content);
    },
    writeImage: (name: string) =>
      harness.impd.writeImageArtifact({
        name,
        ref: 'registry.example/web:1',
        digest: `sha256:${'a'.repeat(64)}`,
        arch: 'x86_64',
        config: {},
        tarPath,
        isBuilder: false,
        withTarRoomCredit: (write) => write(),
      }),
    listSavedFiles: () => harness.impd.files.listFiles({}),
  };
}

test('it refuses a file that is not a tar, and keeps no files of it', async () => {
  const ctx = await setupTest();

  ctx.writeTar('plain text');

  const written = await ctx.writeImage('web');
  const saved = await ctx.listSavedFiles();

  expect({ written, saved }).toStrictEqual({
    written: {
      kind: 'refused',
      code: 'BAD_REQUEST',
      message: expect.stringContaining("the image's tar has an entry that impd cannot read"),
    },
    saved: [],
  });
});

test('it refuses a name that an alias took during the write, and keeps no files for it', async () => {
  const ctx = await setupTest();
  const base = await ctx.createTestImage('base');

  await ctx.client.images.alias({ alias: 'web', image: 'base' });

  ctx.writeTar(
    buildTarArchive([
      { name: 'hello', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'hello\n' },
    ]),
  );

  const written = await ctx.writeImage('web');
  const saved = await ctx.listSavedFiles();

  expect({ written, saved: saved.map((file) => file.id) }).toMatchObject({
    written: {
      kind: 'refused',
      code: 'CONFLICT',
      message: 'Image name web is held by an alias.',
    },
    saved: [base.id],
  });
});
