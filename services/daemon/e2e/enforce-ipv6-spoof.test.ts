import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { instance, readImpdLogSince, runDevScript } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp, runShellInImp } from '@impz/e2e-harness/run-imp';
import {
  buildV6Plan,
  parseUlaNetwork,
  readGuestIpv6,
  readSlotIpv6,
  startV6Instance,
  startV6Topology,
  stopV6Topology,
} from '@impz/e2e-harness/start-v6-topology';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { tryDialFromImp } from '@impz/e2e-harness/try-in-imp';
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

test('it drops an imp’s IPv6 packets from outside its prefix or from another imp’s address', async () => {
  const ctx = await setupTest();

  const image = resolveImageName('e2e-tiny');
  const spoofer = `${ctx.prefix}spoof-a`;
  const victim = `${ctx.prefix}spoof-b`;
  const server = ctx.plan.server;

  await startV6Topology(ctx.plan);

  ctx.stack.defer(() => stopV6Topology());

  const started = new Date();

  await startV6Instance(ctx.plan, 'auto');

  ctx.stack.defer(() => runDevScript('reboot'));

  await runImp('create', spoofer, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, spoofer));

  await waitForExec(spoofer);
  await holdImp(spoofer);
  await runImp('create', victim, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, victim));

  await waitForExec(victim);
  await holdImp(victim);

  // The host's rpfilter drops both before the slot chain's own source check.
  const own = await readGuestIpv6(spoofer);
  const log = await readImpdLogSince(started);
  const victimAddress = await readSlotIpv6(victim, parseUlaNetwork(log));

  const farSpoof = `${ctx.plan.far}77`;

  // Before the spoofed addresses, which the guest would pick as its source.
  const spoofControl = await tryDialFromImp(spoofer, server, 80);

  await runShellInImp(
    spoofer,
    [
      'echo 0 > /proc/sys/net/ipv6/conf/eth0/accept_dad',
      `ip -6 addr add ${farSpoof}/128 dev eth0`,
      `ip -6 addr add ${victimAddress}/128 dev eth0`,
    ].join(' && '),
  );

  const fromOwn = await tryDialFromImp(spoofer, server, 80, own);
  const fromFar = await tryDialFromImp(spoofer, server, 80, farSpoof);
  const fromVictim = await tryDialFromImp(spoofer, server, 80, victimAddress);

  expect(spoofControl).toBeTrue();
  expect(fromOwn).toBeTrue();
  expect(fromFar).toBeFalse();
  expect(fromVictim).toBeFalse();
});
