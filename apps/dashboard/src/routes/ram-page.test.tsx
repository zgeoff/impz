import { expect, onTestFinished, test } from 'bun:test';
import { readImpByName } from '@impz/daemon/test-utils';
import { getStubPid } from '@impz/daemon/test-utils/imps/get-stub-pid';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { within } from '@testing-library/react';
import invariant from 'tiny-invariant';
import { renderApp } from '../test-utils/render-app';
import { startDashboardImpd } from '../test-utils/start-dashboard-impd';

test('it lists imps by the RAM they own, largest first', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ramByPid = new Map<number, number>();

  const dashboardImpd = await startDashboardImpd(stack, {
    boundaries: {
      host: {
        readVmMemory: (handle) => {
          const pid = harness.fake.findPid(handle.vmId);
          const ramMib = pid === null ? null : (ramByPid.get(pid) ?? null);

          return Promise.resolve({ ramMib, rssMib: null });
        },
      },
    },
  });

  const harness = dashboardImpd.harness;

  await harness.createTestImage('base');

  await createReadyImp(harness.client, { name: 'idle' });

  await harness.client.imps.sleep({ name: 'idle' });

  await createReadyImp(harness.client, { name: 'small' });
  await createReadyImp(harness.client, { name: 'big' });

  const small = await readImpByName(harness.db, 'small');
  const big = await readImpByName(harness.db, 'big');

  invariant(small !== undefined && big !== undefined);

  ramByPid.set(getStubPid(harness.fake, small), 100);
  ramByPid.set(getStubPid(harness.fake, big), 900);

  // impd keeps the first sample of each VM, so a restart reads the table afresh
  await harness.restartImpd();
  await dashboardImpd.logIn();

  const rendered = renderApp('/ram');

  await rendered.findByRole('row', { name: /big.*900 MiB/u });

  const names = rendered
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getByRole('link').textContent);

  expect(names).toStrictEqual(['big', 'small', 'idle']);
});

test('it shows the RAM an imp owns, its resident memory and its size', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dashboardImpd = await startDashboardImpd(stack);

  await dashboardImpd.harness.createTestImage('base');

  await createReadyImp(dashboardImpd.harness.client, { name: 'small', memoryMib: 2048 });

  await dashboardImpd.logIn();

  const rendered = renderApp('/ram');

  const row = await rendered.findByRole('row', { name: /small/u });

  expect(row).toHaveTextContent('300 MiB340 MiB2.0 GiB');
});

test('it shows the RAM meter of the host', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dashboardImpd = await startDashboardImpd(stack);

  await dashboardImpd.logIn();

  const rendered = renderApp('/ram');

  const meter = await rendered.findByRole('meter', { name: 'RAM in use' });

  expect(meter).toBeInTheDocument();
});
