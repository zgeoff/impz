import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { buildImpPaths, buildTestVmPaths, updateImpMove } from '@impz/daemon/test-utils';
import { buildStubCpuCgroups } from '@impz/daemon/test-utils/vm/build-stub-cpu-cgroups';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { waitFor } from '@zgeoff/testing';
import { renderApp } from '../test-utils/render-app';
import { startDashboardImpd } from '../test-utils/start-dashboard-impd';

async function setupTest(options: Pick<TestImpdOptions, 'boundaries' | 'cgroups' | 'env'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dashboardImpd = await startDashboardImpd(stack, options);

  return {
    stack,
    harness: dashboardImpd.harness,
    client: dashboardImpd.harness.client,
    logIn: dashboardImpd.logIn,
    answeredStatuses: dashboardImpd.answeredStatuses,
  };
}

test('it shows the RAM and disk use of the imp', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  // the disk use comes from FIEMAP, which a tmpfs lacks
  const dataDir = await mkdtemp('/var/tmp/dashboard-imp-');

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const dashboardImpd = await startDashboardImpd(stack, { dataDir });

  const harness = dashboardImpd.harness;

  await harness.createTestImage('base');

  const web = await createReadyImp(harness.client, { name: 'web', diskMib: 32_768 });

  await harness.tickers.fire('disk-usage');
  await dashboardImpd.logIn();

  const rendered = renderApp(`/imps/${web.id}`);

  await rendered.findByRole('heading', { name: 'web' });

  expect(rendered.getByText('300 MiB owned, 340 MiB resident')).toBeInTheDocument();
  expect(rendered.getByText('4.0 KiB / 32.0 GiB, 0 B shared')).toBeInTheDocument();
});

test('it lists the checkpoints of the imp', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  const web = await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.checkpoints.create({ name: 'web', label: 'before-upgrade' });
  await ctx.logIn();

  const rendered = renderApp(`/imps/${web.id}`);

  const row = await rendered.findByRole('row', { name: /before-upgrade/u });

  expect(row).toBeInTheDocument();
});

test('it takes a checkpoint with a label', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  const web = await createReadyImp(ctx.client, { name: 'web' });

  await ctx.logIn();

  const rendered = renderApp(`/imps/${web.id}`);

  const field = await rendered.findByLabelText('Label');

  await user.type(field, 'v2');
  await user.click(rendered.getByRole('button', { name: 'Checkpoint now' }));
  await rendered.findByRole('row', { name: /v2/u });

  const checkpoints = await ctx.client.checkpoints.list({ name: 'web' });

  expect(checkpoints.map((checkpoint) => checkpoint.label)).toStrictEqual(['v2']);
});

test('it restores the named checkpoint after a confirm', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  const web = await createReadyImp(ctx.client, { name: 'web' });

  const disk = buildImpPaths(ctx.harness.dataDir, web.id).disk;

  await Bun.write(disk, 'before the upgrade');
  await ctx.client.checkpoints.create({ name: 'web', label: 'before-upgrade' });
  await Bun.write(disk, 'after the upgrade');
  await ctx.client.checkpoints.create({ name: 'web', label: 'after-upgrade' });
  await ctx.logIn();

  const rendered = renderApp(`/imps/${web.id}`);

  const row = await rendered.findByRole('row', { name: /before-upgrade/u });

  await user.click(within(row).getByRole('button', { name: 'Restore' }));

  const dialog = await rendered.findByRole('dialog', { name: 'Restore web?' });

  await user.click(within(dialog).getByRole('button', { name: 'Restore' }));

  await waitFor(async () => {
    const content = await Bun.file(disk).text();

    expect(content).toBe('before the upgrade');
  });
});

test('it opens the new imp after a fork from a checkpoint', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  const web = await createReadyImp(ctx.client, { name: 'web' });

  const disk = buildImpPaths(ctx.harness.dataDir, web.id).disk;

  await Bun.write(disk, 'before the upgrade');
  await ctx.client.checkpoints.create({ name: 'web', label: 'before-upgrade' });
  await Bun.write(disk, 'after the upgrade');
  await ctx.logIn();

  const rendered = renderApp(`/imps/${web.id}`);

  const row = await rendered.findByRole('row', { name: /before-upgrade/u });

  await user.click(within(row).getByRole('button', { name: 'Fork' }));

  const dialog = await rendered.findByRole('dialog', { name: 'Fork web' });

  await user.type(within(dialog).getByLabelText('New name'), 'web2');
  await user.click(within(dialog).getByRole('button', { name: 'Fork' }));
  await rendered.findByRole('heading', { name: 'web2' });

  const fork = await ctx.client.imps.get({ name: 'web2' });
  const forkDisk = await Bun.file(buildImpPaths(ctx.harness.dataDir, fork.id).disk).text();

  expect(rendered.router.state.location.pathname).toBe(`/imps/${fork.id}`);
  expect(forkDisk).toBe('before the upgrade');
});

test.each([
  ['read', []],
  ['exec', ['Console', 'Sleep', 'Stop']],
  [
    'manage',
    [
      'Console',
      'Fork',
      'Sleep',
      'Stop',
      'Destroy',
      'Save',
      'Checkpoint now',
      'Restore',
      'Fork',
      'Delete',
    ],
  ],
] as const)(
  'it shows only the actions that the caller may take, for a caller with %s',
  async (scope, actions) => {
    const ctx = await setupTest();

    await ctx.harness.createTestImage('base');

    const web = await createReadyImp(ctx.client, { name: 'web' });

    await ctx.client.checkpoints.create({ name: 'web', label: 'before-upgrade' });

    const token = await ctx.client.tokens.create({ name: 'visitor', scope });

    await ctx.logIn(token.secret);

    const rendered = renderApp(`/imps/${web.id}`);

    await rendered.findByRole('row', { name: /before-upgrade/u });

    const page = within(rendered.getByRole('main'));

    const controls = [
      ...page.queryAllByRole('link', { name: 'Console' }),
      ...page.queryAllByRole('button'),
    ];

    expect(controls.map((control) => control.textContent)).toStrictEqual([...actions]);
  },
);

test('it offers no action on an imp that is moving to another host', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  const web = await createReadyImp(ctx.client, { name: 'web' });

  await updateImpMove(ctx.harness.db, web.id, 'sending');

  await ctx.logIn();

  const rendered = renderApp(`/imps/${web.id}`);

  await rendered.findByText('No checkpoints yet.');

  const page = within(rendered.getByRole('main'));

  expect(page.queryByRole('button')).not.toBeInTheDocument();
  expect(page.queryByRole('link', { name: 'Console' })).not.toBeInTheDocument();
});

test('it says so when the imp does not exist', async () => {
  const ctx = await setupTest();

  await ctx.logIn();

  const rendered = renderApp('/imps/no-such-imp');

  const alert = await rendered.findByRole('alert');

  expect(alert).toHaveTextContent('imp no-such-imp not found');
});

test('it goes back to the list without asking for the imp it destroyed', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  const web = await createReadyImp(ctx.client, { name: 'web' });

  await ctx.logIn();

  const answeredBefore = ctx.answeredStatuses.length;
  const rendered = renderApp(`/imps/${web.id}`);

  const button = await rendered.findByRole('button', { name: 'Destroy' });

  await user.click(button);

  const dialog = await rendered.findByRole('dialog', { name: 'Destroy web?' });

  await user.click(within(dialog).getByRole('button', { name: 'Destroy' }));
  await rendered.findByRole('heading', { name: 'Imps' });

  expect(rendered.router.state.location.pathname).toBe('/');

  const answered = ctx.answeredStatuses.slice(answeredBefore);

  expect(answered).toContain(200);
  expect(answered).not.toContain(404);
});

test('it shows the network use and awake time of the running imp', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const counters = { rxBytes: 0, txBytes: 0 };

  const dashboardImpd = await startDashboardImpd(stack, {
    frozenClockMs: Date.UTC(2026, 0, 1),
    boundaries: { imps: { readNetBytes: () => counters } },
  });

  const harness = dashboardImpd.harness;

  await harness.createTestImage('base');

  const web = await createReadyImp(harness.client, { name: 'web' });

  counters.rxBytes = 2048;
  counters.txBytes = 512;

  harness.advance(200 * 60_000);

  await harness.tickers.fire('telemetry.resources');
  await dashboardImpd.logIn();

  const rendered = renderApp(`/imps/${web.id}`);

  const network = await rendered.findByText('2.0 KiB in, 512 B out');

  expect(network).toBeInTheDocument();
  expect(rendered.getByText('3h 20m')).toBeInTheDocument();
});

test('it sets a CPU limit on the running imp and keeps its weight', async () => {
  const user = userEvent.setup();
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.harness.createTestImage('base');

  const web = await createReadyImp(ctx.client, { name: 'web', cpuWeight: 200 });

  await ctx.logIn();

  const rendered = renderApp(`/imps/${web.id}`);

  const field = await rendered.findByLabelText('Limit (CPUs)');

  await user.type(field, '0.5');
  await user.click(rendered.getByRole('button', { name: 'Save' }));

  const cpu = await rendered.findByText(/ \/ 0\.5$/u);
  const imp = await ctx.client.imps.get({ name: 'web' });

  expect(cpu).toBeInTheDocument();
  expect(imp.cpu).toStrictEqual({ limit: 0.5, weight: 200 });
  expect(stub.readGroup(web.id)?.cpu).toStrictEqual({ limit: 0.5, weight: 200 });
});

test('it names an imp in a project as project/name and lists its labels', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  const shop = await createReadyImp(ctx.client, {
    name: 'pr-142',
    project: 'shop',
    labels: { tier: 'web', env: 'dev' },
  });

  await ctx.logIn();

  const rendered = renderApp(`/imps/${shop.id}`);

  await rendered.findByRole('heading', { name: 'shop/pr-142' });

  expect(rendered.getByText('tier=web env=dev')).toBeInTheDocument();
});

test('it sets the CPU limit of the imp in the project, not the imp that shares its name', async () => {
  const user = userEvent.setup();
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.harness.createTestImage('base');

  const plain = await createReadyImp(ctx.client, { name: 'pr-142' });
  const shop = await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  await ctx.logIn();

  const rendered = renderApp(`/imps/${shop.id}`);

  const field = await rendered.findByLabelText('Limit (CPUs)');

  await user.type(field, '0.5');
  await user.click(rendered.getByRole('button', { name: 'Save' }));
  await rendered.findByText(/ \/ 0\.5$/u);

  const [changed, untouched] = await Promise.all([
    ctx.client.imps.get({ name: shop.id }),
    ctx.client.imps.get({ name: plain.id }),
  ]);

  expect([changed.cpu?.limit, untouched.cpu?.limit]).toStrictEqual([0.5, null]);

  expect([stub.readGroup(shop.id)?.cpu.limit, stub.readGroup(plain.id)?.cpu.limit]).toStrictEqual([
    0.5,
    null,
  ]);
});

test('it forks the imp in the project, not the imp that shares its name', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pr-142' });

  const shop = await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  await ctx.client.checkpoints.create({ name: shop.id, label: 'start' });
  await ctx.logIn();

  const rendered = renderApp(`/imps/${shop.id}`);

  const row = await rendered.findByRole('row', { name: /start/u });

  await user.click(within(row).getByRole('button', { name: 'Fork' }));

  const dialog = await rendered.findByRole('dialog', { name: 'Fork shop/pr-142' });

  await user.type(within(dialog).getByLabelText('New name'), 'pr-143');
  await user.click(within(dialog).getByRole('button', { name: 'Fork' }));
  await rendered.findByRole('heading', { name: 'shop/pr-143' });
});

test('it names the part whose URLs impd could not read', async () => {
  const ctx = await setupTest({
    env: { IMP_TAILSCALE_NODE: '1' },
    boundaries: { readTailscale: () => Promise.reject(new Error('tailscaled is down')) },
  });

  await ctx.harness.createTestImage('base');

  const web = await createReadyImp(ctx.client, { name: 'web' });

  await ctx.logIn();

  const rendered = renderApp(`/imps/${web.id}`);

  const note = await rendered.findByText('impd could not read the URLs of wake-proxy');

  expect(note).toBeInTheDocument();
});

test('it links the URL of each service that has a port', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  ctx.harness.fake.agent.version = '0.10.0';

  const web = await createReadyImp(ctx.client, { name: 'web' });

  await startTestGuest(buildTestVmPaths(ctx.harness.dataDir, web.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.client.services.add({
    name: 'web',
    service: { name: 'api', argv: ['serve'] },
    port: 3000,
  });

  await ctx.logIn();

  const rendered = renderApp(`/imps/${web.id}`);

  const link = await rendered.findByRole('link', { name: /api--web/u });
  const urls = await ctx.client.imps.url({ name: 'web' });

  expect(link).toHaveAttribute(
    'href',
    urls.addresses.find((address) => address.service === 'api')?.url,
  );
});
