import { expect, onTestFinished, test } from 'bun:test';
import { parseStoredStorageGc } from '@impz/api';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitForReport } from './wait-for-report';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  return { client: ctx.buildRawClient(TEST_TOKEN) };
}

test('it returns the report that impd answered with', async () => {
  const ctx = await setupTest();
  const changed = await ctx.client.system.gc({ dryRun: true, waitSeconds: 25 });
  const report = await waitForReport(ctx.client, changed, { parse: parseStoredStorageGc });

  expect({ answered: changed.result, report }).toStrictEqual({
    answered: { dryRun: true, dropped: [], kept: [] },
    report: { dryRun: true, dropped: [], kept: [] },
  });
});

test('it reads the report of work that impd answered before its end', async () => {
  const ctx = await setupTest();
  const changed = await ctx.client.system.gc({ dryRun: true });
  const report = await waitForReport(ctx.client, changed, { parse: parseStoredStorageGc });

  expect({ answered: changed.result, report }).toStrictEqual({
    answered: null,
    report: { dryRun: true, dropped: [], kept: [] },
  });
});
