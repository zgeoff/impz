import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createForwardedPeers } from '../../services/wake-proxy/forwarded-peers';
import { seedLoopbackImp } from '../core/seed-loopback-imp';
import { startStubHeaderEcho } from './start-stub-header-echo';
import { startTestWakeProxy } from './start-test-wake-proxy';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const proxy = startTestWakeProxy({
    config: harness.config,
    db: harness.db,
    imps: harness.impd.imps,
    peers: createForwardedPeers(harness.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  stack.defer(() => proxy.stop());

  // assigned, not spread: a spread reads the harness's parts once
  return Object.assign(harness, { stack, proxy });
}

test('it serves an imp by its name from the call on', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  await seedLoopbackImp(ctx, { name: 'web', httpPort: upstream.port });

  const response = await fetch(`http://127.0.0.1:${String(ctx.proxy.port)}/`, {
    headers: { host: 'web.imp.localhost' },
  });

  expect(response.status).toBe(200);
});

test('it opens the port of an imp on a sync', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const upstream = startStubHeaderEcho(ctx.stack);

  const imp = await seedLoopbackImp(ctx, { name: 'web', httpPort: upstream.port });

  await ctx.proxy.syncListeners();

  const response = await fetch(`http://127.0.0.1:${String(ctx.proxy.readImpPort(imp.id))}/`);

  expect(response.status).toBe(200);
});
