import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { HOST_B, readMoveHosts } from '@impz/e2e-harness/move-hosts';
import { registerMoveRemoval } from '@impz/e2e-harness/register-move-removal';
import {
  createInstanceClient,
  readImp,
  requireImp,
  runImp,
  runImpWith,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec, writeGuestFile } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const hosts = readMoveHosts({ tailnet: 'off', env: { IMP_MOVE_SETS: 'true' } });

  const client = await createInstanceClient();
  const clientB = await createInstanceClient(hosts.hostB);

  return { prefix: getSuitePrefix('moves-sets'), stack, hosts, client, clientB };
}

test('it moves a running imp over a set with one call, and boots it on the target with its disk', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}run`;

  await runImp(
    'new',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, name);

  await waitForExec(name);
  await writeGuestFile(name, '/root/moved', 'set-ok');

  const out = await runImpWith({ env: ctx.hosts.cliEnv }, 'move', name, HOST_B);
  const left = await readImp(name);

  expect(out).toContain(`${name}: moved to ${HOST_B}`);
  expect(left).toBeUndefined();

  const row = await requireImp(name, ctx.hosts.hostB);

  expect(row.state).toBe('stopped');

  await runImpWith({ target: ctx.hosts.hostB }, 'start', name);

  const content = await waitFor(`${name} to boot on B`, () =>
    runImpWith({ target: ctx.hosts.hostB }, 'exec', name, '--', 'cat', '/root/moved'),
  );

  expect(content).toBe('set-ok\n');
});

test('it carries the owner, project and labels of a running imp over a set, and runs it on the target only', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}placed`;
  const ref = `mvs/${name}`;

  await runImp(
    'new',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--project',
    'mvs',
    '--label',
    'tier=test',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, ref);

  await waitForExec(ref);

  const before = await ctx.client.imps.get({ name: ref });

  await runImpWith({ env: ctx.hosts.cliEnv }, 'move', ref, HOST_B);

  const after = await ctx.clientB.imps.get({ name: ref });
  const left = await readImp(ref);
  const running = await readImp(ref, ctx.hosts.hostB);

  expect({
    placement: { owner: after.owner, project: after.project, labels: after.labels },
    left,
    state: running?.state,
  }).toStrictEqual({
    placement: { owner: before.owner, project: 'mvs', labels: { tier: 'test' } },
    left: undefined,
    state: 'stopped',
  });

  expect(before.owner).toBeDefined();
});

test('it moves a stopped imp over a set, with the file written before it stopped', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}stopped`;

  await runImp(
    'new',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, name);

  await waitForExec(name);
  await writeGuestFile(name, '/root/kept', 'stopped-ok');
  await runImp('stop', name);

  const out = await runImpWith({ env: ctx.hosts.cliEnv }, 'move', name, HOST_B);
  const left = await readImp(name);

  expect({ out: out.includes(`${name}: moved to ${HOST_B}`), left }).toStrictEqual({
    out: true,
    left: undefined,
  });

  await runImpWith({ target: ctx.hosts.hostB }, 'start', name);

  const content = await waitFor(`${name} to boot on B`, () =>
    runImpWith({ target: ctx.hosts.hostB }, 'exec', name, '--', 'cat', '/root/kept'),
  );

  expect(content).toBe('stopped-ok\n');
});
