import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { instance, runDevScript } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp } from '@impz/e2e-harness/run-imp';
import {
  buildV6Plan,
  startV6Instance,
  startV6Topology,
  stopV6Topology,
} from '@impz/e2e-harness/start-v6-topology';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { tryGetFromImp, tryInImp } from '@impz/e2e-harness/try-in-imp';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return {
    prefix: getSuitePrefix('ipv6'),
    stack,
    client,
    plan: buildV6Plan(instance.portOffset),
  };
}

test('it holds box and none imps to their policies over IPv6, while an open imp reaches each address', async () => {
  const ctx = await setupTest();

  const image = resolveImageName('e2e-tiny');
  const open = `${ctx.prefix}open`;
  const box = `${ctx.prefix}box`;
  const none = `${ctx.prefix}none`;
  const server = ctx.plan.server;
  const other = ctx.plan.serverOther;

  await startV6Topology(ctx.plan);

  ctx.stack.defer(() => stopV6Topology());

  await startV6Instance(ctx.plan, 'auto');

  ctx.stack.defer(() => runDevScript('reboot'));

  await runImp('create', open, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, open));

  await waitForExec(open);
  await holdImp(open);

  await runImp(
    'create',
    box,
    '--image',
    image,
    '--memory',
    '256',
    '--policy',
    'box',
    '--allow',
    server,
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, box));

  await waitForExec(box);
  await holdImp(box);
  await runImp('create', none, '--image', image, '--memory', '256', '--policy', 'none', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, none));

  await waitForExec(none);
  await holdImp(none);

  const boxToServer = await tryGetFromImp(box, `http://[${server}]/`);
  const boxToOther = await tryGetFromImp(box, `http://[${other}]/`);
  const boxToRouter = await tryGetFromImp(box, `http://[${ctx.plan.routerNear}]/`);

  // DNS goes to impd's resolver over IPv4 only; port 53 over IPv6 meets the
  // policy like any other port.
  const boxLookup = await tryInImp(box, `nslookup example.com ${other}`);
  const boxToOther53 = await tryGetFromImp(box, `http://[${other}]:53/`);
  const boxToServer53 = await tryGetFromImp(box, `http://[${server}]:53/`);
  const openToOther = await tryGetFromImp(open, `http://[${other}]/`);
  const openToOther53 = await tryGetFromImp(open, `http://[${other}]:53/`);
  const noneReached = await tryGetFromImp(none, `http://[${server}]/`);

  expect(boxToServer).toBeTrue();
  expect(boxToOther).toBeFalse();
  expect(boxToRouter).toBeFalse();
  expect(boxLookup).toBeFalse();
  expect(boxToOther53).toBeFalse();
  expect(boxToServer53).toBeTrue();
  expect(openToOther).toBeTrue();
  expect(openToOther53).toBeTrue();
  expect(noneReached).toBeFalse();
});
