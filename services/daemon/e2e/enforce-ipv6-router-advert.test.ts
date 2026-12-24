import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { instance, runDevScript } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp, runShellInImp } from '@impz/e2e-harness/run-imp';
import {
  buildRaCounterTable,
  buildV6Plan,
  readHostRouting,
  readImpNetns,
  readNetnsRouting,
  readRaCounts,
  startRaCounter,
  startV6Instance,
  startV6Topology,
  stopRaCounter,
  stopV6Topology,
} from '@impz/e2e-harness/start-v6-topology';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';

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

test('it ignores a guest’s router advertisement, and still accepts its router solicitation', async () => {
  const ctx = await setupTest();

  const rogue = `${ctx.prefix}ra`;

  await startV6Topology(ctx.plan);

  ctx.stack.defer(() => stopV6Topology());

  await startV6Instance(ctx.plan, 'auto');

  ctx.stack.defer(() => runDevScript('reboot'));

  await runImp(
    'create',
    rogue,
    '--image',
    resolveImageName('e2e-ra'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, rogue));

  await waitForExec(rogue);

  // Ingress counts what arrives, and input counts what the namespace's firewall lets
  // through. A solicitation ends at the namespace, the guest's router, so it must accept it.
  const tap = 'tap0';

  const netns = await readImpNetns(rogue);

  const table = buildRaCounterTable(ctx.prefix);

  await startRaCounter(table, tap, netns);

  ctx.stack.defer(() => stopRaCounter(table, netns));

  const routingBefore = await readHostRouting();
  const netnsRoutingBefore = await readNetnsRouting(netns);

  await runShellInImp(rogue, 'ra-send eth0 2001:db8:66::/64');

  const arrived = await waitFor('the advertisement to reach the tap', async () => {
    const counts = await readRaCounts(table, netns);

    if (!(counts.adverts > 0)) {
      throw new Error(`${String(counts.adverts)} advertisements on ${tap}`);
    }

    return counts;
  });

  const routingAfter = await readHostRouting();
  const netnsRoutingAfter = await readNetnsRouting(netns);

  // The guest solicits only while it takes RAs, and the toggle drops its IPv6,
  // so the control comes last.
  await runShellInImp(
    rogue,
    'cd /proc/sys/net/ipv6/conf/eth0 && echo 1 > accept_ra && echo 3 > router_solicitations && echo 1 > disable_ipv6 && echo 0 > disable_ipv6',
  );

  const solicited = await waitFor('the namespace to accept a solicitation', async () => {
    const counts = await readRaCounts(table, netns);

    if (!(
      counts.solicits > arrived.solicits && counts.acceptedSolicits > arrived.acceptedSolicits
    )) {
      throw new Error(
        `${String(counts.solicits)} solicitations on ${tap}, ${String(counts.acceptedSolicits)} accepted, ${String(arrived.acceptedSolicits)} before`,
      );
    }

    return counts;
  });

  expect(arrived.adverts).toBeGreaterThan(0);
  expect(solicited.acceptedAdverts).toBe(0);
  expect(routingAfter).toBe(routingBefore);
  expect(routingAfter).not.toContain('2001:db8:66:');
  expect(netnsRoutingAfter).toBe(netnsRoutingBefore);
  expect(netnsRoutingAfter).not.toContain('2001:db8:66:');
  expect(solicited.solicits).toBeGreaterThan(arrived.solicits);
  expect(solicited.acceptedSolicits).toBeGreaterThan(arrived.acceptedSolicits);
});
