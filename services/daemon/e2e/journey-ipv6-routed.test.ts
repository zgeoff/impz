import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { instance, readImpdLogSince, runCommand, runDevScript } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, requireImp, runImp, runShellInImp } from '@impz/e2e-harness/run-imp';
import {
  buildGuestIpv6,
  buildV6Names,
  buildV6Plan,
  readV6HostAddress,
  startV6Instance,
  startV6Topology,
  stopV6Topology,
} from '@impz/e2e-harness/start-v6-topology';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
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

test('it moves a sleeping imp to the routed /64 on a cold boot, and it dials out from its own address there', async () => {
  const ctx = await setupTest();

  const open = `${ctx.prefix}open`;

  await startV6Topology(ctx.plan);

  ctx.stack.defer(() => stopV6Topology());

  await startV6Instance(ctx.plan, 'auto');

  ctx.stack.defer(() => runDevScript('reboot'));

  await runImp(
    'create',
    open,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, open));

  await waitForExec(open);
  await holdImp(open);

  const rebooted = new Date();

  // The reboot sleeps it, and its snapshot holds the old prefix.
  await startV6Instance(ctx.plan, `${ctx.plan.routed}/64`);

  const hostAddress = await readV6HostAddress();

  await runCommand([
    'docker',
    'exec',
    buildV6Names(instance.container).router,
    'ip',
    '-6',
    'route',
    'replace',
    `${ctx.plan.routed}/64`,
    'via',
    hostAddress,
  ]);

  await waitForExec(open);

  const row = await requireImp(open);

  // The guest holds the inside link's address; the server sees the slot's address in the routed /64.
  const expected = buildGuestIpv6(ctx.plan.routed, row.ip);

  const peer = await waitFor('the routed address to reach the server', async () => {
    const seen = await runShellInImp(
      open,
      `wget -q -T 10 -O- http://[${ctx.plan.server}]/cgi-bin/peer`,
    );

    if (seen !== `[${expected}]`) {
      throw new Error(`the server saw ${seen}`);
    }

    return seen;
  });

  const log = await readImpdLogSince(rebooted);

  expect(peer).toBe(`[${expected}]`);
  expect(log).toContain('the IPv6 prefix changed');
});
