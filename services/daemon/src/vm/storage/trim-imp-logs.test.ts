import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');

  return harness;
}

test('it trims the log of a running imp on impd’s timer', async () => {
  const ctx = await setupTest();
  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  const logFile = buildTestVmPaths(ctx.dataDir, imp.id).logFile;

  // sparse, so the size costs no write
  mkdirSync(dirname(logFile), { recursive: true });
  writeFileSync(logFile, '');
  truncateSync(logFile, 5 * 1024 * 1024);

  await ctx.tickers.fire('vm-logs');

  expect(statSync(logFile).size).toBe(1024 * 1024);
});
