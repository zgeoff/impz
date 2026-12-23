import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import {
  instance,
  readImpdLogSince,
  runCommand,
  runDevScript,
  runInContainer,
} from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp } from '@impz/e2e-harness/run-imp';
import {
  buildV6Names,
  buildV6Plan,
  parseUlaNetwork,
  readImpNetns,
  readSlotIpv6,
  readV6HostAddress,
  startV6Instance,
  startV6Topology,
  stopV6Topology,
} from '@impz/e2e-harness/start-v6-topology';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { tryDialFromImp, tryGetFromImp, tryInImp } from '@impz/e2e-harness/try-in-imp';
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

test('it isolates an imp over IPv6 from another imp, the host and the router, while the router reaches the host', async () => {
  const ctx = await setupTest();

  const image = resolveImageName('e2e-tiny');
  const open = `${ctx.prefix}iso-a`;
  const peer = `${ctx.prefix}iso-b`;

  await startV6Topology(ctx.plan);

  ctx.stack.defer(() => stopV6Topology());

  const started = new Date();

  await startV6Instance(ctx.plan, 'auto');

  ctx.stack.defer(() => runDevScript('reboot'));

  await runImp('create', open, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, open));

  await waitForExec(open);
  await holdImp(open);
  await runImp('create', peer, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, peer));

  await waitForExec(peer);
  await holdImp(peer);

  // Every guest holds the same inside address, so the peer is dialed at its slot's address.
  const log = await readImpdLogSince(started);

  const network = parseUlaNetwork(log);

  const peerAddress = await readSlotIpv6(peer, network);
  const hostAddress = await readV6HostAddress();

  await runCommand([
    'docker',
    'exec',
    '-d',
    instance.container,
    'bun',
    '-e',
    String.raw`Bun.listen({ hostname: '::', port: 7099, socket: { open: (s) => { s.end('hi\n'); }, data: () => {} } })`,
  ]);

  // Before the reboot back, while the container that runs it is there.
  ctx.stack.defer(async () => {
    await runInContainer(['pkill', '-f', 'port: 7099']);
  });

  // A listener in the guest's own namespace, on its gateway address: a dial that the namespace's
  // firewall lets through would reach it, where a dial to a port that nobody holds is refused.
  const netns = await readImpNetns(open);

  const gateway = 'fd00:696d:70::1';

  await runCommand([
    'docker',
    'exec',
    '-d',
    instance.container,
    'ip',
    'netns',
    'exec',
    netns,
    'bun',
    '-e',
    String.raw`Bun.listen({ hostname: '::', port: 7098, socket: { open: (s) => { s.end('hi\n'); }, data: () => {} } })`,
  ]);

  ctx.stack.defer(async () => {
    await runInContainer(['pkill', '-f', 'port: 7098']);
  });

  // The host container has no nc, so bun dials, as it listens.
  const fromNamespace = await waitFor('the namespace listener', async () => {
    const result = await runInContainer([
      'ip',
      'netns',
      'exec',
      netns,
      'timeout',
      '5',
      'bun',
      '-e',
      `Bun.connect({ hostname: '${gateway}', port: 7098, socket: { data: (_s, d) => { process.stdout.write(d); process.exit(0); }, connectError: () => process.exit(1) } })`,
    ]);

    if (result.stdout.trim() !== 'hi') {
      throw new Error(
        `the namespace read ${JSON.stringify(result.stdout)}: ${result.stderr.trim()}`,
      );
    }

    return result.stdout.trim();
  });

  const fromRouter = await waitFor('the host listener', async () => {
    const result = await runCommand([
      'docker',
      'exec',
      buildV6Names(instance.container).router,
      'sh',
      '-c',
      `echo | nc -w 3 ${hostAddress} 7099`,
    ]);

    if (result.stdout.trim() !== 'hi') {
      throw new Error(`the router read ${JSON.stringify(result.stdout)}`);
    }

    return result.stdout.trim();
  });

  const toPeer = await tryGetFromImp(open, `http://[${peerAddress}]:8080/`);
  const toHost = await tryDialFromImp(open, hostAddress, 7099);
  const toLinkLocalHost = await tryDialFromImp(open, 'fe80::1%eth0', 7099);
  const toNamespaceGateway = await tryDialFromImp(open, gateway, 7098);
  const toRouterNear = await tryInImp(open, `ping -c 1 -W 2 ${ctx.plan.routerNear}`);
  const farControl = await tryInImp(open, `ping -c 1 -W 2 ${ctx.plan.routerFar}`);

  expect(fromRouter).toBe('hi');
  expect(fromNamespace).toBe('hi');
  expect(toPeer).toBeFalse();
  expect(toHost).toBeFalse();
  expect(toLinkLocalHost).toBeFalse();
  expect(toNamespaceGateway).toBeFalse();
  expect(toRouterNear).toBeFalse();
  expect(farControl).toBeTrue();
});
