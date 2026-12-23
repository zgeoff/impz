import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openToolExec } from '@impz/client';
import { createLocalExtractor, listLocalEntries, writeLocalEntries } from '@impz/local-tar';
import { TEST_TOKEN, startTestImpd } from '@impz/testing';
import { openBunWebSocket } from '../exec/open-bun-web-socket';
import { makeStubTarTool } from './make-stub-tar-tool';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'stub-tar-tool-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const root = join(directory, 'imp');
  const local = join(directory, 'local');

  await mkdir(root);
  await mkdir(local);

  const impd = await startTestImpd({ guest: { exec: makeStubTarTool(root, 5) } });

  onTestFinished(() => impd.stop());

  await impd.seedImage('ubuntu');
  await impd.client.imps.create({ name: 'box', image: 'ubuntu' });

  return { root, local, url: impd.url };
}

test('it unpacks the archive on stdin into the folder that an extract names', async () => {
  const ctx = await setupTest();

  const source = join(ctx.local, 'greeting');

  await writeFile(source, 'hello');
  await mkdir(join(ctx.root, 'srv'));

  const entries = await listLocalEntries(source);

  const exec = await openToolExec({
    baseUrl: ctx.url,
    token: TEST_TOKEN,
    connect: openBunWebSocket,
    name: 'box',
    tool: 'tar',
    args: ['extract', '/srv'],
    onStdout: () => Promise.resolve(),
    onStderr: () => {},
  });

  await writeLocalEntries(entries, exec.writeStdin, { add: () => {} }, () => {});

  exec.endStdin();

  const code = await exec.waitExit();
  const written = await readFile(join(ctx.root, 'srv', 'greeting'), 'utf8');

  expect({ code, written }).toStrictEqual({ code: 0, written: 'hello' });
});

test('it packs the path that a create names, with the total it was given', async () => {
  const ctx = await setupTest();

  await writeFile(join(ctx.root, 'greeting'), 'hello');

  const totals: number[] = [];

  const extractor = createLocalExtractor(
    ctx.local,
    {
      setTotal: (bytes) => {
        totals.push(bytes);
      },
      add: () => {},
    },
    () => {},
    'IMP.total',
  );

  const exec = await openToolExec({
    baseUrl: ctx.url,
    token: TEST_TOKEN,
    connect: openBunWebSocket,
    name: 'box',
    tool: 'tar',
    args: ['create', '/greeting'],
    onStdout: extractor.write,
    onStderr: () => {},
  });

  const code = await exec.waitExit();

  await extractor.end();

  const written = await readFile(join(ctx.local, 'greeting'), 'utf8');

  expect({ code, totals, written }).toStrictEqual({ code: 0, totals: [5], written: 'hello' });
});
