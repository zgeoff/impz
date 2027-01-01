import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { openHostDatabase } from '../../impd/open-host-database';
import { runWithStack } from '../platform/run-with-stack';
import { captureHost } from './capture-host';
import { createHostCopy } from './create-host-copy';
import { createUbuntuImage } from './create-move-hosts';

test('it starts a host that wakes the captured imp from its memory, and removes its folder', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const records = new Database(':memory:');

  const host = await startTestImpd(stack, {
    openDatabase: (now) => openHostDatabase(records, now),
  });

  await createUbuntuImage(host);

  const imp = await createReadyImp(host.client, { name: 'dev', image: 'ubuntu' });

  await host.client.imps.sleep({ name: 'dev' });

  const captured = captureHost(host.dataDir, records);

  const copied = await runWithStack(async (copyStack) => {
    const copy = await startTestImpd(copyStack, createHostCopy(copyStack, captured));
    const woken = await copy.client.imps.start({ name: 'dev' });

    return {
      dataDir: copy.dataDir,
      imp: woken.id,
      state: woken.state,
      loads: copy.fake.loads.length,
    };
  });

  const original = await host.client.imps.get({ name: 'dev' });

  expect({
    ...copied,
    hasOwnFolder: copied.dataDir !== host.dataDir,
    original: original.state,
    isFolderLeft: existsSync(copied.dataDir),
  }).toStrictEqual({
    dataDir: expect.any(String),
    hasOwnFolder: true,
    imp: imp.id,
    state: 'running',
    loads: 1,
    original: 'sleeping',
    isFolderLeft: false,
  });
});
