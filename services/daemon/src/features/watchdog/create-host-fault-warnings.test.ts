import { expect, mock, test } from 'bun:test';
import { createHostFaultWarnings } from './create-host-fault-warnings';

type Deps = Parameters<typeof createHostFaultWarnings>[0]['imps'];

type Listener = Parameters<Deps['followImps']>[1];

function setupTest() {
  const listeners = new Set<Listener>();
  const stopping = new AbortController();

  const listImps = mock<Deps['listImps']>(() => Promise.resolve([]));

  const warnings = createHostFaultWarnings({
    imps: {
      listImps,
      followImps: (_which, listener) => {
        listeners.add(listener);

        return () => {
          listeners.delete(listener);
        };
      },
    },
    stopping: stopping.signal,
  });

  const sendChange: Listener = (change) => {
    for (const listener of listeners) {
      listener(change);
    }
  };

  return { listeners, stopping, listImps, warnings, sendChange };
}

test('it warns of nothing while the host lets every imp start', async () => {
  const ctx = setupTest();

  ctx.listImps.mockResolvedValue([{ id: 'alder-id', hasHostFaultHold: false }]);

  await ctx.warnings.afterImps();

  expect(ctx.warnings.listWarnings()).toStrictEqual([]);
});

test('it counts the imps that a fault held before impd started and since', async () => {
  const ctx = setupTest();

  ctx.listImps.mockResolvedValue([
    { id: 'alder-id', hasHostFaultHold: true },
    { id: 'birch-id', hasHostFaultHold: false },
  ]);

  await ctx.warnings.afterImps();

  ctx.sendChange({
    before: { id: 'birch-id', hasHostFaultHold: false },
    after: { id: 'birch-id', hasHostFaultHold: true },
  });

  expect(ctx.warnings.listWarnings()).toStrictEqual([
    {
      code: 'HOST_NEEDS_REBOOT',
      message:
        "The host's kernel failed under 2 imps, which can't start until it reboots. Put the other imps to sleep, and reboot the host.",
    },
  ]);
});

test('it stops counting an imp that is removed', async () => {
  const ctx = setupTest();

  ctx.listImps.mockResolvedValue([{ id: 'alder-id', hasHostFaultHold: true }]);

  await ctx.warnings.afterImps();

  ctx.sendChange({ before: { id: 'alder-id', hasHostFaultHold: true }, after: null });

  expect(ctx.warnings.listWarnings()).toStrictEqual([]);
});

test('it keeps a change that arrives while it reads the imps', async () => {
  const ctx = setupTest();

  ctx.listImps.mockImplementation(() => {
    ctx.sendChange({ before: { id: 'alder-id', hasHostFaultHold: true }, after: null });

    return Promise.resolve([{ id: 'alder-id', hasHostFaultHold: true }]);
  });

  await ctx.warnings.afterImps();

  expect(ctx.warnings.listWarnings()).toStrictEqual([]);
});

test('it follows no imp once impd stops', async () => {
  const ctx = setupTest();

  await ctx.warnings.afterImps();

  ctx.stopping.abort();

  expect(ctx.listeners.size).toBe(0);
});
