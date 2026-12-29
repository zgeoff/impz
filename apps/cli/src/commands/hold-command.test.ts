import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { procedureOwners } from '@impz/api';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import invariant from 'tiny-invariant';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';
import { startStubSilentHost } from '../test-utils/start-stub-silent-host';

const hasHold = Object.hasOwn(procedureOwners, 'imps.hold');

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const home = await mkdtemp(join(tmpdir(), 'imp-cli-hold-'));

  stack.defer(() => rm(home, { recursive: true, force: true }));

  return { stack, home: { XDG_CONFIG_HOME: home } };
}

test.skipIf(!hasHold)('#hold prints the held imp as impd returns it', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['hold', 'dev', '2h'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const imp = await box.client.imps.get({ name: 'dev' });

  const stdout: unknown = JSON.parse(result.stdout);

  invariant(imp.holdUntil);

  expect({ ...result, stdout }).toStrictEqual({
    stdout: expect.objectContaining({ name: 'dev', holdUntil: imp.holdUntil.toISOString() }),
    stderr: '',
    code: 0,
  });
});

test.skipIf(!hasHold)('#hold says how long the imp is held for --human', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['hold', 'dev', '2h', '--human'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const imp = await box.client.imps.get({ name: 'dev' });

  invariant(imp.holdUntil);

  expect(result).toStrictEqual({
    stdout: `dev held until ${imp.holdUntil.toISOString()}\n`,
    stderr: '',
    code: 0,
  });
});

test.skipIf(hasHold)(
  '#hold reports that the local build lacks hold before contacting impd',
  async () => {
    const ctx = await setupTest();

    const host = startStubSilentHost(ctx.stack);

    const result = await runCLIInProcess({
      args: ['hold', 'dev', '2h'],
      env: { ...ctx.home, IMP_URL: host.url, IMP_TOKEN: 'fixture' },
    });

    expect({ ...result, requests: host.requests }).toStrictEqual({
      stdout: '',
      stderr:
        '{"error":{"kind":"refused","code":"MISSING_FEATURE","message":"This impz build does not support hold."}}\n',
      code: 1,
      requests: [],
    });
  },
);
