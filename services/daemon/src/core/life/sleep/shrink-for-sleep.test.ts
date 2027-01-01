import { expect, test } from 'bun:test';
import { awaitWithClock } from '@impz/shared/test-utils/await-with-clock';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildMockImpRecord } from '../../../test-utils/core/build-mock-imp-record';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { buildStubGuestMemory } from '../../../test-utils/vm/build-stub-guest-memory';
import { shrinkForSleep } from './shrink-for-sleep';

function setupTest() {
  const clock = createFakeClock();
  const guests = buildStubGuestMemory();
  const handle = { vmm: 'firecracker', vmId: 'v_dev' } as const;
  const imp = buildMockImpRecord({ name: 'dev', memoryMib: 512, maxMemoryMib: 1536 });

  const deps = {
    now: clock.now,
    sleep: clock.sleep,
    vms: { hotplug: guests.hotplug },
    pluggedSizes: { write: () => {} },
    swapActivity: { isHolding: () => false, observe: () => {} },
  };

  return {
    guests,
    handle,
    shrink: () => awaitWithClock(clock, shrinkForSleep(deps, imp, handle)),
  };
}

test('it logs the target when the unplug before a sleep stops above it', async () => {
  const ctx = setupTest();

  ctx.guests.addGuest(ctx.handle, {
    pluggedMib: 1024,
    requestedMib: 1024,
    usedMib: 100,
    unplugFloorMib: 700,
  });

  const lines = captureImpdLogs();

  const pluggedMib = await ctx.shrink();

  expect({ pluggedMib, lines }).toStrictEqual({
    pluggedMib: 700,
    lines: [
      'INFO impd.imps imp=dev shrink before the sleep stopped at 700 MiB of its 0 MiB target',
    ],
  });
});

test('it logs nothing when the unplug before a sleep reaches its target', async () => {
  const ctx = setupTest();

  ctx.guests.addGuest(ctx.handle, { pluggedMib: 1024, requestedMib: 1024, usedMib: 100 });

  const lines = captureImpdLogs();

  const pluggedMib = await ctx.shrink();

  expect({ pluggedMib, lines }).toStrictEqual({ pluggedMib: 0, lines: [] });
});

test('it logs nothing when a plug under way holds the guest above the target and no unplug runs', async () => {
  const ctx = setupTest();

  ctx.guests.addGuest(ctx.handle, {
    pluggedMib: 256,
    requestedMib: 512,
    usedMib: 400,
    isSlow: true,
  });

  const lines = captureImpdLogs();

  const pluggedMib = await ctx.shrink();

  expect({ pluggedMib, lines, requests: ctx.guests.requests }).toStrictEqual({
    pluggedMib: 512,
    lines: [],
    requests: [],
  });
});
