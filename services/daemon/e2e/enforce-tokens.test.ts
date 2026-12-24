import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent, removeTokenIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp } from '@impz/e2e-harness/run-imp';
import { runSsh, setupKeyClient } from '@impz/e2e-harness/run-ssh';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import invariant from 'tiny-invariant';

// One stack for every release, so a token goes before the imps it names.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('tokens'), stack, client };
}

test('it lets an ssh key bound to a limited exec token log in to its imp and no other', async () => {
  const ctx = await setupTest();

  const dev = `${ctx.prefix}key-dev`;
  const other = `${ctx.prefix}key-other`;
  const sshDev = `${ctx.prefix}ssh-dev`;
  const keyHost = 'imp-e2e-dev-key';

  await runImp(
    'create',
    dev,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, dev));

  await runImp(
    'create',
    other,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, other));

  await waitForExec(dev);
  await waitForExec(other);

  const keys = await setupKeyClient([keyHost]);

  ctx.stack.defer(() => keys.cleanup());

  const keyPath = keys.publicKeyPaths.get(keyHost);

  invariant(keyPath !== undefined);

  await runImp(
    'tokens',
    'create',
    sshDev,
    '--scope',
    'exec',
    '--imps',
    `${dev}*`,
    '--ssh-key',
    keyPath,
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeTokenIfPresent(ctx.client, sshDev));

  const own = await runSsh(keys, dev, ['echo', 'in'], { host: keyHost });
  const refused = await runSsh(keys, other, ['echo', 'in'], { host: keyHost });

  expect(own).toStrictEqual({ exitCode: 0, stdout: 'in\n', stderr: '' });

  expect(refused).toStrictEqual({
    exitCode: 255,
    stdout: '',
    stderr: expect.toInclude('Permission denied'),
  });
});
