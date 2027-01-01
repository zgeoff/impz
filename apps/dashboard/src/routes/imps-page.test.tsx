import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { runEventPrune } from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { act, waitForElementToBeRemoved, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import { holdMutationRetry } from '../test-utils/hold-mutation-retry';
import { IMPD_ORIGIN } from '../test-utils/impd-origin';
import { renderApp } from '../test-utils/render-app';
import { startDashboardImpd } from '../test-utils/start-dashboard-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dashboardImpd = await startDashboardImpd(stack);

  return {
    // Let the next handler forward or drop the request exactly as before.
    recordRequests: (path: 'imps/create' | 'events/stream') => {
      const attempts: number[] = [];

      network.use(
        http.post(`${IMPD_ORIGIN}/rpc/${path}`, () => {
          attempts.push(performance.now());
        }),
      );

      return attempts;
    },
    readCancelledCreate: async (
      retry: Awaited<ReturnType<typeof holdMutationRetry>>,
      attempts: readonly number[],
    ) => {
      const retried = await toSettledResult(retry.resume());

      await waitFor(() => {
        expect(retry.status).not.toBe('pending');
      });

      const imps = await dashboardImpd.harness.client.imps.list();

      return {
        delay: retry.delay,
        retried: retried.status,
        status: retry.status,
        attempts: attempts.length,
        imps,
      };
    },
    harness: dashboardImpd.harness,
    client: dashboardImpd.harness.client,
    logIn: dashboardImpd.logIn,
    waitForEventStream: dashboardImpd.waitForEventStream,
    dropConnections: dashboardImpd.dropConnections,
    loseNextAnswer: dashboardImpd.loseNextAnswer,
  };
}

test('it lists a running imp with its state, RAM, disk and a sleep button', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web', diskMib: 32_768 });

  await ctx.logIn();

  const rendered = renderApp();

  const row = await rendered.findByRole('row', { name: /web/u });

  expect(within(row).getByText('running')).toBeInTheDocument();
  expect(within(row).getByText(/300 MiB/u)).toBeInTheDocument();
  expect(within(row).getByText('— / 32.0 GiB')).toBeInTheDocument();
  expect(within(row).getByRole('button', { name: 'Sleep' })).toBeInTheDocument();
});

test('it lists a sleeping imp with its notes and a wake button', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'old' });

  await ctx.client.imps.sleep({ name: 'old' });

  const before = ctx.harness.readIdentity();

  await ctx.harness.restartImpd({ ...before, hostKernel: '6.99.0' });
  await ctx.logIn();

  const rendered = renderApp();

  const row = await rendered.findByRole('row', { name: /old/u });

  expect(
    within(row).getByText(
      `next wake boots cold: hostKernel changed (${before.hostKernel} → 6.99.0)`,
    ),
  ).toBeInTheDocument();

  expect(within(row).getByRole('button', { name: 'Wake' })).toBeInTheDocument();
});

test('it lists a failed imp with its error and a restart button', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  ctx.harness.fake.queue('boot', 'fail');

  await createReadyImp(ctx.client, { name: 'bad' }).catch(() => null);

  await ctx.logIn();

  const failed = await ctx.client.imps.get({ name: 'bad' });

  const rendered = renderApp();

  const row = await rendered.findByRole('row', { name: /bad/u });

  expect(within(row).getByText(failed.error ?? 'no error')).toBeInTheDocument();
  expect(within(row).getByRole('button', { name: 'Restart' })).toBeInTheDocument();
});

test('it shows the RAM in use against the budget of the host', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dashboardImpd = await startDashboardImpd(stack, { env: { IMP_RAM_BUDGET_MIB: '4096' } });

  await dashboardImpd.harness.createTestImage('base');

  await createReadyImp(dashboardImpd.harness.client, { name: 'web' });

  await dashboardImpd.logIn();

  const rendered = renderApp();

  const meter = await rendered.findByRole('meter', { name: 'RAM in use' });

  expect(meter).toHaveAttribute('value', '300');
  expect(rendered.getByText('300 MiB of 4.0 GiB')).toBeInTheDocument();
});

test('it invites a first imp when there are none', async () => {
  const ctx = await setupTest();

  await ctx.logIn();

  const rendered = renderApp();

  const invite = await rendered.findByText('No imps yet. Make one with New imp.');

  expect(invite).toBeInTheDocument();
});

test('it moves the row of an imp to the state its lifecycle button asks for', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.logIn();

  const rendered = renderApp();

  const row = await rendered.findByRole('row', { name: /web/u });

  await user.click(within(row).getByRole('button', { name: 'Sleep' }));

  const state = await within(row).findByText('sleeping');
  const imp = await ctx.client.imps.get({ name: 'web' });

  expect(state).toBeInTheDocument();
  expect(imp.state).toBe('sleeping');
});

test('it asks before destroying an imp', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.logIn();

  const rendered = renderApp();

  const row = await rendered.findByRole('row', { name: /web/u });

  await user.click(within(row).getByRole('button', { name: 'Destroy' }));

  const dialog = await rendered.findByRole('dialog', { name: 'Destroy web?' });
  const imps = await ctx.client.imps.list();

  expect(dialog).toBeInTheDocument();
  expect(imps.map((imp) => imp.name)).toStrictEqual(['web']);
});

test('it destroys an imp once the destroy is confirmed', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.logIn();

  const rendered = renderApp();

  const row = await rendered.findByRole('row', { name: /web/u });

  await user.click(within(row).getByRole('button', { name: 'Destroy' }));

  const dialog = await rendered.findByRole('dialog', { name: 'Destroy web?' });

  await user.click(within(dialog).getByRole('button', { name: 'Destroy' }));

  await waitFor(() => {
    expect(rendered.queryByRole('row', { name: /web/u })).toBeNull();
  });

  const imps = await ctx.client.imps.list();

  expect(imps).toStrictEqual([]);
});

test('it creates a new imp from only the fields that were filled in', async () => {
  const user = userEvent.setup();

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dashboardImpd = await startDashboardImpd(stack, { env: { IMP_DEFAULT_IMAGE: 'node' } });

  await dashboardImpd.harness.createTestImage('node');
  await dashboardImpd.logIn();

  const rendered = renderApp();

  const button = await rendered.findByRole('button', { name: 'New imp' });

  await user.click(button);

  const dialog = await rendered.findByRole('dialog', { name: 'New imp' });

  await user.type(within(dialog).getByLabelText('Name'), 'box');
  await user.type(within(dialog).getByLabelText('Memory (MiB)'), '512');
  await user.click(within(dialog).getByRole('button', { name: 'Create' }));
  await rendered.findByRole('row', { name: /box/u });

  const imp = await dashboardImpd.harness.client.imps.get({ name: 'box' });

  expect(imp).toMatchObject({ name: 'box', image: 'node', memoryMib: 512, vcpus: 2 });
});

test('it finds a create again after impd restarts', async () => {
  const user = userEvent.setup();

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const copying = Promise.withResolvers<undefined>();
  const copies: string[] = [];

  const dashboardImpd = await startDashboardImpd(stack, {
    cloneDisk: async (source, target) => {
      copies.push(target);

      if (copies.length === 1) {
        copying.resolve(undefined);

        await new Promise<never>(() => {});
      }

      await copyFile(source, target);
    },
  });

  await dashboardImpd.harness.createTestImage('base');
  await dashboardImpd.logIn();

  const rendered = renderApp();

  const button = await rendered.findByRole('button', { name: 'New imp' });

  await user.click(button);

  const dialog = await rendered.findByRole('dialog', { name: 'New imp' });

  await user.type(within(dialog).getByLabelText('Name'), 'box');
  await user.click(within(dialog).getByRole('button', { name: 'Create' }));

  await copying.promise;

  await act(async () => {
    dashboardImpd.dropConnections();

    await dashboardImpd.harness.restartImpd();
  });

  await waitForElementToBeRemoved(dialog, { timeout: 4000 });

  const imps = await dashboardImpd.harness.client.imps.list();

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([['box', 'running']]);
});

test('it finds a create whose answer was lost, and makes no second imp', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');
  await ctx.logIn();

  const rendered = renderApp();

  ctx.loseNextAnswer('/rpc/imps/create');

  const button = await rendered.findByRole('button', { name: 'New imp' });

  await user.click(button);

  const dialog = await rendered.findByRole('dialog', { name: 'New imp' });

  const attempts = ctx.recordRequests('imps/create');

  await user.click(within(dialog).getByRole('button', { name: 'Create' }));

  await within(dialog).findByRole('status');
  await waitForElementToBeRemoved(dialog, { timeout: 4000 });

  const imps = await ctx.client.imps.list();

  const [first, second] = attempts;

  expect(attempts).toHaveLength(2);

  invariant(first !== undefined && second !== undefined);

  expect(second - first).toBeGreaterThanOrEqual(1900);
  expect(imps).toHaveLength(1);
});

test('it sends a create again that never reached impd', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');
  await ctx.logIn();

  const rendered = renderApp();

  const button = await rendered.findByRole('button', { name: 'New imp' });

  await user.click(button);

  const dialog = await rendered.findByRole('dialog', { name: 'New imp' });

  network.use(
    http.post(`${IMPD_ORIGIN}/rpc/imps/create`, () => HttpResponse.error(), { once: true }),
  );

  await user.type(within(dialog).getByLabelText('Name'), 'box');

  const attempts = ctx.recordRequests('imps/create');
  const paused = holdMutationRetry(rendered.queryClient);

  await user.click(within(dialog).getByRole('button', { name: 'Create' }));

  const retry = await waitFor(() => paused, { timeoutMs: 4000 });

  const removed = waitForElementToBeRemoved(dialog, { timeout: 4000 });

  await retry.resume();

  await removed;

  expect({ delay: retry.delay, attempts: attempts.length }).toStrictEqual({
    delay: 2000,
    attempts: 2,
  });

  const imps = await ctx.client.imps.list();

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([['box', 'running']]);
});

test('it shows a refusal impd answers a create with, and does not ask again', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.logIn();

  const rendered = renderApp();

  const button = await rendered.findByRole('button', { name: 'New imp' });

  await user.click(button);

  const dialog = await rendered.findByRole('dialog', { name: 'New imp' });

  await user.type(within(dialog).getByLabelText('Name'), 'box');

  const attempts = ctx.recordRequests('imps/create');

  await user.click(within(dialog).getByRole('button', { name: 'Create' }));

  const alert = await within(dialog).findByRole('alert');

  expect(attempts).toHaveLength(1);
  expect(alert).toHaveTextContent(/box/u);
  expect(within(dialog).getByRole('button', { name: 'Create' })).toBeEnabled();
});

test('it sends no create again once its dialog is closed', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');
  await ctx.logIn();

  const rendered = renderApp();

  const button = await rendered.findByRole('button', { name: 'New imp' });

  await user.click(button);

  const dialog = await rendered.findByRole('dialog', { name: 'New imp' });

  // the first try never reaches impd, and a later one would
  network.use(
    http.post(`${IMPD_ORIGIN}/rpc/imps/create`, () => HttpResponse.error(), { once: true }),
  );

  const attempts = ctx.recordRequests('imps/create');
  const paused = holdMutationRetry(rendered.queryClient);

  await user.click(within(dialog).getByRole('button', { name: 'Create' }));

  await within(dialog).findByRole('status');

  const retry = await waitFor(() => paused);

  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

  const cancelled = await ctx.readCancelledCreate(retry, attempts);

  expect(cancelled).toStrictEqual({
    delay: 2000,
    retried: 'rejected',
    status: 'error',
    attempts: 1,
    imps: [],
  });

  expect(rendered.queryByRole('dialog', { name: 'New imp' })).toBeNull();
});

test('it sends no create again once the page is left', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');
  await ctx.logIn();

  const rendered = renderApp();

  const button = await rendered.findByRole('button', { name: 'New imp' });

  await user.click(button);

  const dialog = await rendered.findByRole('dialog', { name: 'New imp' });

  // the first try never reaches impd, and a later one would
  network.use(
    http.post(`${IMPD_ORIGIN}/rpc/imps/create`, () => HttpResponse.error(), { once: true }),
  );

  const attempts = ctx.recordRequests('imps/create');
  const paused = holdMutationRetry(rendered.queryClient);

  await user.click(within(dialog).getByRole('button', { name: 'Create' }));

  await within(dialog).findByRole('status');

  const retry = await waitFor(() => paused);

  await act(() => rendered.router.navigate({ to: '/images' }));

  const cancelled = await ctx.readCancelledCreate(retry, attempts);

  expect(cancelled).toStrictEqual({
    delay: 2000,
    retried: 'rejected',
    status: 'error',
    attempts: 1,
    imps: [],
  });

  expect(rendered.router.state.location.pathname).toBe('/images');
});

test('it keeps a dialog open that was opened while an earlier create still refreshed the page', async () => {
  const user = userEvent.setup();

  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');
  await ctx.logIn();

  const rendered = renderApp();

  const button = await rendered.findByRole('button', { name: 'New imp' });

  await user.click(button);

  const first = await rendered.findByRole('dialog', { name: 'New imp' });

  const refreshed = Promise.withResolvers<undefined>();

  const refresh = spyOn(rendered.queryClient, 'invalidateQueries').mockImplementation(
    () => refreshed.promise,
  );

  await user.click(within(first).getByRole('button', { name: 'Create' }));

  await waitFor(() => {
    expect(refresh).toHaveBeenCalledWith();
  });

  await user.click(within(first).getByRole('button', { name: 'Cancel' }));

  await waitFor(() => {
    expect(first).not.toBeInTheDocument();
  });

  await user.click(button);

  const second = await rendered.findByRole('dialog', { name: 'New imp' });

  await act(async () => {
    refreshed.resolve(undefined);

    await refreshed.promise;
  });

  expect(second).toBeInTheDocument();
});

test('it shows why a create was refused, and does not ask again', async () => {
  const user = userEvent.setup();

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dashboardImpd = await startDashboardImpd(stack, { env: { IMP_RAM_BUDGET_MIB: '256' } });

  await dashboardImpd.harness.createTestImage('base');
  await dashboardImpd.logIn();

  const rendered = renderApp();

  const button = await rendered.findByRole('button', { name: 'New imp' });

  await user.click(button);

  const dialog = await rendered.findByRole('dialog', { name: 'New imp' });

  await user.type(within(dialog).getByLabelText('Memory (MiB)'), '512');
  await user.click(within(dialog).getByRole('button', { name: 'Create' }));

  const alert = await within(dialog).findByRole('alert');

  expect(alert).toHaveTextContent(/256 MiB/u);
  expect(within(dialog).getByRole('button', { name: 'Create' })).toBeEnabled();
});

// the views refetch on a timer far longer than a find waits, so only the event
// stream can show the change in time
test('it shows a change impd streams without waiting for the next poll', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.logIn();

  const rendered = renderApp();

  const row = await rendered.findByRole('row', { name: /web/u });

  await ctx.waitForEventStream();
  await ctx.client.imps.sleep({ name: 'web' });

  const state = await within(row).findByText('sleeping');

  expect(state).toBeInTheDocument();
});

test('it resumes its event stream after impd restarts, with no refetch of every query', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.logIn();

  const rendered = renderApp();

  const row = await rendered.findByRole('row', { name: /web/u });

  await ctx.waitForEventStream();
  await ctx.client.imps.sleep({ name: 'web' });

  await within(row).findByText('sleeping');

  const invalidate = spyOn(rendered.queryClient, 'invalidateQueries');
  const streams = ctx.recordRequests('events/stream');
  const dropped = performance.now();

  ctx.dropConnections();

  await ctx.harness.restartImpd();
  await ctx.client.imps.wake({ name: 'web' });

  // the dashboard waits 2 s before it opens the stream again
  const state = await within(row).findByText('running', {}, { timeout: 4000 });

  const [reconnected] = streams;

  expect(state).toBeInTheDocument();

  invariant(reconnected !== undefined);

  expect(reconnected - dropped).toBeGreaterThanOrEqual(1900);
  expect(invalidate.mock.calls).toSatisfyAll((call: readonly unknown[]) => call[0] !== undefined);
});

test('it refetches every query when impd resets its stream', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.logIn();

  const rendered = renderApp();

  const row = await rendered.findByRole('row', { name: /web/u });

  await ctx.waitForEventStream();
  await ctx.client.imps.sleep({ name: 'web' });

  await within(row).findByText('sleeping');

  // Include a view outside the active imp and system queries.
  const inactive = ['recent-images'];

  rendered.queryClient.setQueryData(inactive, ['base']);

  const invalidate = spyOn(rendered.queryClient, 'invalidateQueries');

  ctx.dropConnections();

  await ctx.client.imps.wake({ name: 'web' });

  await runEventPrune(ctx.harness.db, Date.now() + 8 * 86_400_000);

  // the dashboard waits 2 s before it opens the stream again
  const state = await within(row).findByText('running', {}, { timeout: 4000 });

  expect(state).toBeInTheDocument();
  expect(invalidate.mock.calls).toContainEqual([]);
  expect(rendered.queryClient.getQueryState(inactive)?.isInvalidated).toBeTrue();
});

test('it shows an imp made while its stream was down, before it had a cursor', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');
  await ctx.logIn();

  const rendered = renderApp();

  await rendered.findByText(/no imps yet/iu);
  await ctx.waitForEventStream();

  ctx.dropConnections();

  await createReadyImp(ctx.client, { name: 'web' });

  // the dashboard waits 2 s before it opens the stream again
  const row = await rendered.findByRole('row', { name: /web/u }, { timeout: 4000 });

  expect(row).toBeInTheDocument();
});

test('it drops an imp removed while its stream was down, before it had a cursor', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.logIn();

  const rendered = renderApp();

  await rendered.findByRole('row', { name: /web/u });
  await ctx.waitForEventStream();

  ctx.dropConnections();

  await ctx.client.imps.remove({ name: 'web' });

  // the dashboard waits 2 s before it opens the stream again
  const empty = await rendered.findByText(/no imps yet/iu, {}, { timeout: 4000 });

  expect(empty).toBeInTheDocument();
});

test('it lists an imp in a project as project/name with its labels, linked by the imp’s ID', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base');

  const shop = await createReadyImp(ctx.client, {
    name: 'pr-142',
    project: 'shop',
    labels: { tier: 'web' },
  });

  await ctx.logIn();

  const rendered = renderApp();

  const row = await rendered.findByRole('row', { name: /shop\/pr-142/u });

  expect(within(row).getByText('tier=web')).toBeInTheDocument();

  expect(within(row).getByRole('link', { name: 'shop/pr-142' })).toHaveAttribute(
    'href',
    `/ui/imps/${shop.id}`,
  );
});
