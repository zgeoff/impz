import { createImpClient } from '@impz/client';
import { startTestImpd as startHarness } from '@impz/testing/stand-in/start-test-impd';
import { startFaultProxy } from './fault-proxy/start-fault-proxy';
import { createTestGuests } from './guest/create-test-guests';
import { TEST_TOKEN } from './test-token';
import type { TestImpd, TestImpdOptions } from './types';

// the first agent release with every feature an exec, a reverse forward and a sleep need
const GUEST_AGENT_VERSION = '0.20.0';

export async function startTestImpd(options: TestImpdOptions = {}): Promise<TestImpd> {
  const stack = new AsyncDisposableStack();

  try {
    const harness = await startHarness(stack, {
      ...(options.env !== undefined && { env: options.env }),
      ...(options.onLog !== undefined && { onLog: options.onLog }),
      hasStubRegistry: true,
    });

    harness.fake.agent.version = GUEST_AGENT_VERSION;

    const guests = createTestGuests(stack, {
      readImpName: harness.readGuestImpName,
      exec: options.guest?.exec,
    });

    harness.fake.hooks.onUp = guests.startOnVm;
    harness.fake.hooks.onDown = guests.endOnVm;

    // deferred after impd's own stop, so the running execs end before impd does
    stack.defer(guests.stop);

    const proxy = await startFaultProxy(stack, {
      impdUrl: harness.url,
      prepareImageAdd: harness.seedBuilderImage,
      ...(options.version !== undefined && { version: options.version }),
      ...(options.features !== undefined && { features: options.features }),
      ...(options.isEgressEnforced !== undefined && {
        isEgressEnforced: options.isEgressEnforced,
      }),
    });

    const client = createImpClient({ url: proxy.url, token: TEST_TOKEN });

    // the guest's own calls reach impd directly, so they stay out of the proxy's call log
    const guestClient = createImpClient({ url: harness.url, token: TEST_TOKEN });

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
      startGuest: async (impName) => {
        const imp = await guestClient.imps.get({ name: impName });

        return guests.readGuest(imp.id);
      },
      fireTicker: harness.tickers.fire,
      stop: async () => {
        await stack.disposeAsync();

        throwHandlerErrors(guests.takeErrors());
      },
    };
  } catch (error) {
    await stack.disposeAsync();

    throw error;
  }
}

// a broken exec handler fails its test here, where no command's result could hide it
function throwHandlerErrors(errors: readonly unknown[]): void {
  if (errors.length > 1) {
    throw new AggregateError(errors, 'the exec handler threw more than once');
  }

  if (errors.length === 1) {
    throw errors[0];
  }
}
