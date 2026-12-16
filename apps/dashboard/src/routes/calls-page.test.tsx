import { expect, onTestFinished, test } from 'bun:test';
import { writeApiCall } from '@impz/daemon/test-utils';
import { renderApp } from '../test-utils/render-app';
import { startDashboardImpd } from '../test-utils/start-dashboard-impd';

test('it lists a call that another host signed, with the host as its actor and the name it was trusted under', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dashboardImpd = await startDashboardImpd(stack);

  const harness = dashboardImpd.harness;

  const admin = await harness.client.tokens.create({ name: 'admin', scope: 'manage' });

  await writeApiCall(harness.db, {
    at: new Date(),
    procedure: 'moves.commit',
    actor: 'host',
    actorName: 'harbor',
    impName: 'dev',
    impId: null,
    impProject: null,
    outcome: 'ok',
    durationMs: 12,
    detail: null,
  });

  await dashboardImpd.logIn(admin.secret);

  const rendered = renderApp('/calls');

  const row = await rendered.findByRole('row', { name: /moves\.commit/u });

  expect(row).toHaveTextContent('host harbor');
});
