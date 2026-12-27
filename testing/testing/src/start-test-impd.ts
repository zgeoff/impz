import { createImpClient } from '@impz/client';
import { startTestImpd as startHarness } from '@impz/testing/stand-in/start-test-impd';
import { systemClock } from '@zgeoff/std';
import { startFaultProxy } from './fault-proxy/start-fault-proxy';
import { TEST_TOKEN } from './test-token';
import type { TestImpd, TestImpdOptions } from './types';

export async function startTestImpd(options: TestImpdOptions = {}): Promise<TestImpd> {
  const stack = new AsyncDisposableStack();

  try {
    const harness = await startHarness(stack, {
      ...(options.env !== undefined && { env: options.env }),
      ...(options.onLog !== undefined && { onLog: options.onLog }),
      hasStubRegistry: true,
      guest: options.guest ?? {},
      guestClock: systemClock,
    });

    const proxy = await startFaultProxy(stack, {
      impdUrl: harness.url,
      ...(options.version !== undefined && { version: options.version }),
      ...(options.features !== undefined && { features: options.features }),
      ...(options.isEgressEnforced !== undefined && {
        isEgressEnforced: options.isEgressEnforced,
      }),
    });

    const client = createImpClient({ url: proxy.url, token: TEST_TOKEN });

    return {
      url: proxy.url,
      impdUrl: harness.url,
      client,
      fail: proxy.fail,
      stall: proxy.stall,
      clearFaults: proxy.clearFaults,
      dropConnections: proxy.dropConnections,
      freeze: proxy.freeze,
      thaw: proxy.thaw,
      refuseExec: proxy.refuseExec,
      closeTunnels: proxy.closeTunnels,
      calls: proxy.calls,
      requests: proxy.requests,
      seedImage: async (name) => {
        await harness.createTestImage(name);
      },
      stubImage: harness.stubImage,
      startGuest: harness.startGuest,
      fireTicker: harness.tickers.fire,
      stop: () => stack.disposeAsync(),
    };
  } catch (error) {
    await stack.disposeAsync();

    throw error;
  }
}
