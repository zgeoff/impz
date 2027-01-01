import { expect, mock, onTestFinished, test } from 'bun:test';
import { buildMockCoreImp } from '../../test-utils/core/build-mock-core-imp';
import { createPortListeners } from './create-port-listeners';
import { startProxyServer } from './start-proxy-server';

function setupTest() {
  const started: string[] = [];

  const taken = new Set<number>();

  const warning = mock(() => {});

  const ports = createPortListeners({
    portOfSlot: (slot) => 40_000 + slot,
    log: { warn: warning },
    startServer: (port, owner) => {
      if (taken.has(port)) {
        throw new Error('the port is taken');
      }

      started.push(`${owner.label} on ${String(port)}`);

      return startProxyServer(
        { port: 0, hostname: '127.0.0.1' },
        () => Promise.resolve(new Response(owner.label)),
        { message: () => {} },
      );
    },
  });

  onTestFinished(() => ports.closePorts());

  return { ports, started, taken, warning };
}

test('it opens no port before impd opens the ports', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ id: 'imp-1', name: 'web', project: null, slot: 4 });

  await ctx.ports.syncPorts([imp]);
  await ctx.ports.followImp('imp-1', imp);

  const before = [...ctx.started];

  await ctx.ports.openPorts();

  expect({ before, after: ctx.started }).toStrictEqual({ before: [], after: ['web on 40004'] });
});

test('it leaves the port alone for a change that keeps the slot and the label', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ id: 'imp-1', name: 'web', project: null, slot: 4 });

  await ctx.ports.openPorts();
  await ctx.ports.followImp('imp-1', imp);

  const port = ctx.ports.readPort('imp-1');

  await ctx.ports.followImp('imp-1', { ...imp, state: 'sleeping', httpPort: 9000 });

  expect({ started: ctx.started, port: ctx.ports.readPort('imp-1') }).toStrictEqual({
    started: ['web on 40004'],
    port,
  });
});

test.each([
  { change: { slot: 5 }, expected: 'web on 40005' },
  { change: { project: 'shop' }, expected: 'web--shop on 40004' },
])('it opens the port again for $change', async (row) => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ id: 'imp-1', name: 'web', project: null, slot: 4 });

  await ctx.ports.openPorts();
  await ctx.ports.followImp('imp-1', imp);

  const old = ctx.ports.readPort('imp-1');

  await ctx.ports.followImp('imp-1', { ...imp, ...row.change });

  expect(ctx.started).toStrictEqual(['web on 40004', row.expected]);

  await expect(fetch(`http://127.0.0.1:${String(old)}/`)).rejects.toThrow();
});

test('it closes the port of an imp that is gone before it opens the port for the next imp on the slot', async () => {
  const ctx = setupTest();
  const old = buildMockCoreImp({ id: 'imp-1', name: 'old', project: null, slot: 4 });
  const next = buildMockCoreImp({ id: 'imp-2', name: 'next', project: null, slot: 4 });

  await ctx.ports.openPorts();
  await ctx.ports.followImp('imp-1', old);
  await Promise.all([ctx.ports.followImp('imp-1', null), ctx.ports.followImp('imp-2', next)]);

  expect({
    started: ctx.started,
    old: ctx.ports.readPort('imp-1'),
    next: ctx.ports.readPort('imp-2'),
  }).toStrictEqual({
    started: ['old on 40004', 'next on 40004'],
    old: null,
    next: expect.toBeNumber(),
  });
});

test('it reports a taken port, warns once, and opens it on the sync after it is free', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ id: 'imp-1', name: 'web', project: 'shop', slot: 4 });

  ctx.taken.add(40_004);

  await ctx.ports.openPorts();
  await ctx.ports.syncPorts([imp]);
  await ctx.ports.syncPorts([imp]);

  const failures = ctx.ports.listFailures();

  ctx.taken.clear();

  await ctx.ports.syncPorts([imp]);

  expect({
    failures,
    warnings: ctx.warning.mock.calls.length,
    left: ctx.ports.listFailures(),
    started: ctx.started,
  }).toStrictEqual({
    failures: [{ port: 40_004, imp: 'shop/web', error: 'the port is taken' }],
    warnings: 1,
    left: [],
    started: ['web--shop on 40004'],
  });
});

test('it stops reporting the port of an imp that is gone', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ id: 'imp-1', slot: 4 });

  ctx.taken.add(40_004);

  await ctx.ports.openPorts();
  await ctx.ports.followImp('imp-1', imp);

  const before = ctx.ports.listFailures().length;

  await ctx.ports.followImp('imp-1', null);

  expect({ before, after: ctx.ports.listFailures() }).toStrictEqual({ before: 1, after: [] });
});

test('it opens no port once the ports are closed', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ id: 'imp-1', slot: 4 });

  await ctx.ports.openPorts();
  await ctx.ports.closePorts();
  await ctx.ports.followImp('imp-1', imp);
  await ctx.ports.syncPorts([imp]);

  expect(ctx.started).toStrictEqual([]);
});
