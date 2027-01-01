import { expect, test } from 'bun:test';
import { ignoreRejection, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Caller } from '../../../api/types';
import { createTransactions } from '../../../core/tables/create-transactions';
import { buildRefused } from '../../../core/tables/refused';
import type { ImpID } from '../../../core/tables/types';
import type { Ask } from '../../../core/write-imp/ask';
import { buildMockCoreImp } from '../../../test-utils/imps/build-mock-core-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { buildMockPrincipal } from '../../../test-utils/services/build-mock-principal';
import { buildStubSshBackend } from './build-stub-ssh-backend';
import { waitForOpen } from './wait-for-open';

async function setupTest() {
  const database = await createTestDatabase();

  const ssh = buildStubSshBackend(createTransactions(database.db));
  const imp = buildMockCoreImp({ id: 'imp-1', name: 'box', project: null });
  const ask: Ask = { id: imp.id, by: () => Promise.resolve(null) };

  const caller: Caller = {
    principal: buildMockPrincipal({ display: 'ci' }),
    ended: new AbortController().signal,
  };

  const openExec = () =>
    waitForOpen(
      ssh.backend.openProgram(caller, imp.id, () => Promise.resolve(null), {
        start: { kind: 'program', request: { argv: ['cat'], tty: false, env: ['A=1'] } },
        wakes: true,
        needsSetUp: false,
        signal: new AbortController().signal,
      }),
    );

  return { ...ssh, imp, ask, caller, openExec };
}

test('it finds an imp by its name in its project, and by its ID', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ id: 'imp-2', name: 'pr-1', project: 'shop' });

  ctx.putImp(imp);

  const found = await Promise.all([
    ctx.backend.readImp({ kind: 'name', project: 'shop', name: 'pr-1' }),
    ctx.backend.readImp({ kind: 'id', id: 'imp-2' }),
    ctx.backend.readImp({ kind: 'name', project: null, name: 'pr-1' }),
  ]);

  expect(found).toStrictEqual([imp, imp, null]);
  expect(ctx.stub.lookups).toBe(3);
});

test('it rejects a lookup with the find error a test sets', async () => {
  const ctx = await setupTest();

  ctx.stub.findError = new Error('database is locked');

  await expect(ctx.backend.readImp({ kind: 'id', id: 'imp-1' })).rejects.toThrowWithMessage(
    Error,
    'database is locked',
  );
});

test('it holds only the latest record of an imp, until a test removes it', async () => {
  const ctx = await setupTest();

  const moved = { ...ctx.imp, project: 'vault' };

  ctx.putImp(ctx.imp);
  ctx.putImp(moved);

  const latest = await ctx.backend.readImp({ kind: 'id', id: 'imp-1' });

  ctx.removeImp('imp-1');

  const removed = await ctx.backend.readImp({ kind: 'id', id: 'imp-1' });

  expect([latest, removed]).toStrictEqual([moved, null]);
});

test('it runs a check on the imp as it holds it', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const checked: unknown[] = [];

  const refused = await ctx.backend.checkStoredImp(ctx.imp.id, (_trx, imp) => {
    checked.push(imp);

    return Promise.resolve(buildRefused('FORBIDDEN', 'no'));
  });

  expect({ checked, refused }).toStrictEqual({
    checked: [ctx.imp],
    refused: buildRefused('FORBIDDEN', 'no'),
  });
});

test('it refuses a check of an imp it does not hold as NOT_FOUND', async () => {
  const ctx = await setupTest();

  const refused = await ctx.backend.checkStoredImp(toTagged<ImpID>('imp-9'), () =>
    Promise.resolve(null),
  );

  expect(refused?.code).toBe('NOT_FOUND');
});

test('it answers a wake with the VM it holds and the wake time a test sets', async () => {
  const ctx = await setupTest();

  ctx.putImp({ ...ctx.imp, vmID: 'v_101' });

  ctx.stub.wokeMs = 840;

  const guest = await ctx.backend.openGuest(ctx.caller, ctx.ask, { countAs: 'ssh' });

  expect(guest).toStrictEqual({ vmID: 'v_101', wokeMs: 840 });
  expect(ctx.wakes).toStrictEqual([ctx.caller]);
});

test('it counts a login on the tracker until its signal aborts', async () => {
  const ctx = await setupTest();

  const leaving = new AbortController();

  ctx.putImp(ctx.imp);

  await ctx.backend.openGuest(
    ctx.caller,
    { ...ctx.ask, signal: leaving.signal },
    { countAs: 'ssh' },
  );

  const whileOpen = ctx.tracker.count('imp-1', 'ssh');

  leaving.abort();

  expect([whileOpen, ctx.tracker.count('imp-1')]).toStrictEqual([1, 0]);
  expect(ctx.activity).toStrictEqual(['box', 'box']);
});

test('it counts nothing for a guest opened as no use', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  await ctx.backend.openGuest(ctx.caller, ctx.ask, { countAs: null });

  expect(ctx.tracker.count('imp-1')).toBe(0);
  expect(ctx.wakes).toStrictEqual([]);
});

test('it answers a wake with the refusal a test sets, and throws an error', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  ctx.stub.wakeError = buildRefused('MOVING', 'try again');

  const refused = await ctx.backend.openGuest(ctx.caller, ctx.ask, { countAs: 'ssh' });

  ctx.stub.wakeError = new Error('lost the host');

  const thrown = ctx.backend.openGuest(ctx.caller, ctx.ask, { countAs: 'ssh' });

  await expect(thrown).rejects.toThrowWithMessage(Error, 'lost the host');

  expect(refused).toStrictEqual(buildRefused('MOVING', 'try again'));
});

test('it opens nothing for an ask whose check refuses', async () => {
  const ctx = await setupTest();

  const refusal = buildRefused('FORBIDDEN', 'no');

  ctx.putImp(ctx.imp);

  const ask: Ask = { id: ctx.imp.id, by: () => Promise.resolve(refusal) };

  const answers = await Promise.all([
    ctx.backend.openGuest(ctx.caller, ask, { countAs: 'ssh' }),
    ctx.backend.openDial(ctx.caller, ask, { network: 'tcp', address: '127.0.0.1:80' }),
    ctx.backend.openListener(ctx.caller, ask, { network: 'ssh-agent' }),
    ctx.backend.openAccept(ctx.caller, ask, { listenerID: 'stub1', id: 1 }),
  ]);

  expect(answers).toStrictEqual([refusal, refusal, refusal, refusal]);
  expect(ctx.tracker.count('imp-1')).toBe(0);
});

test('it records a program’s caller, start, input, resizes and signals', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const stream = await ctx.openExec();

  stream.writeStdin(new TextEncoder().encode('input'));
  stream.closeStdin();
  stream.resize(80, 24);
  stream.sendSignal(2);

  expect(ctx.execs).toStrictEqual([
    {
      caller: ctx.caller,
      start: { kind: 'program', request: { argv: ['cat'], tty: false, env: ['A=1'] } },
      argv: ['cat'],
      env: ['A=1'],
      stdin: ['input', '<eof>'],
      resizes: ['80x24'],
      signals: [2],
      emit: expect.toBeFunction(),
    },
  ]);
});

test('it yields the events a test emits on a program, until null', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  ctx.stub.onExec = (run) => {
    run.emit({ type: 'stdout', data: new TextEncoder().encode('hi') });
    run.emit({ type: 'exit', code: 0, signal: 0 });
    run.emit(null);
  };

  const stream = await ctx.openExec();
  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode('hi') },
    { type: 'exit', code: 0, signal: 0 },
  ]);
});

test('it holds a program’s stdin drain until the gate a test sets opens', async () => {
  const ctx = await setupTest();

  const gate = Promise.withResolvers<void>();

  ctx.putImp(ctx.imp);

  ctx.stub.stdinGate = gate.promise;

  const stream = await ctx.openExec();

  const drain = stream.stdinDrained();
  const statusBefore = Bun.peek.status(drain);

  gate.resolve();

  await drain;

  expect(statusBefore).toBe('pending');
});

test('it counts an open program as an exec until it closes', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const stream = await ctx.openExec();

  const whileOpen = ctx.tracker.count('imp-1', 'exec');

  stream.close();

  expect([whileOpen, ctx.tracker.count('imp-1')]).toStrictEqual([1, 0]);
});

test('it answers a dial with got and its input once the client half-closes', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const dial = await waitForOpen(
    ctx.backend.openDial(ctx.caller, ctx.ask, { network: 'tcp', address: '127.0.0.1:80' }),
  );

  dial.write(new TextEncoder().encode('request'));
  dial.end();

  const events = await Array.fromAsync(dial.events());

  expect(events).toStrictEqual([
    { type: 'data', data: new TextEncoder().encode('got request') },
    { type: 'eof' },
  ]);

  expect(ctx.dials).toStrictEqual([
    {
      caller: ctx.caller,
      target: { network: 'tcp', address: '127.0.0.1:80' },
      input: ['request'],
    },
  ]);
});

test('it counts an open dial as ssh until it closes', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const dial = await waitForOpen(
    ctx.backend.openDial(ctx.caller, ctx.ask, { network: 'tcp', address: '127.0.0.1:80' }),
  );

  const whileOpen = ctx.tracker.count('imp-1', 'ssh');

  dial.close();

  expect([whileOpen, ctx.tracker.count('imp-1')]).toStrictEqual([1, 0]);
});

test('it puts each listener where its spec asks, and picks a port for port 0', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const listeners = [
    await waitForOpen(ctx.backend.openListener(ctx.caller, ctx.ask, { network: 'ssh-agent' })),
    await waitForOpen(
      ctx.backend.openListener(ctx.caller, ctx.ask, { network: 'unix', path: '/home/app.sock' }),
    ),
    await waitForOpen(
      ctx.backend.openListener(ctx.caller, ctx.ask, { network: 'tcp', port: 9000 }),
    ),
    await waitForOpen(ctx.backend.openListener(ctx.caller, ctx.ask, { network: 'tcp', port: 0 })),
  ];

  expect(listeners.map((listener) => listener.path ?? listener.port)).toStrictEqual([
    '/run/imp/ssh-agent/stub1/agent.sock',
    '/home/app.sock',
    9000,
    40_004,
  ]);

  expect(ctx.tracker.count('imp-1')).toBe(0);
});

test('it yields the guest clients a test connects, until the listener ends', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const listener = await waitForOpen(
    ctx.backend.openListener(ctx.caller, ctx.ask, { network: 'ssh-agent' }),
  );

  const [stub] = ctx.listeners;

  invariant(stub);

  stub.connect(1);
  stub.connect(2);
  stub.end();

  const connections = await Array.fromAsync(listener.connections());

  expect(connections).toStrictEqual([1, 2]);
});

test('it marks a listener closed when the gateway closes it', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const listener = await waitForOpen(
    ctx.backend.openListener(ctx.caller, ctx.ask, { network: 'ssh-agent' }),
  );

  listener.close();

  expect(ctx.listeners[0]?.state.closed).toBeTrue();
});

test('it counts a held listen before the gate a test sets opens', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  ctx.stub.listenGate = Promise.withResolvers<void>().promise;

  ignoreRejection(
    ctx.backend.openListener(ctx.caller, ctx.ask, { network: 'ssh-agent' }),
    'the gate never opens, so the listen never settles',
  );

  expect(ctx.stub.listenCalls).toBe(1);
  expect(ctx.listeners).toStrictEqual([]);
});

test('it relays what a test sends for a guest client, and records what comes back', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const relay = await waitForOpen(
    ctx.backend.openAccept(
      ctx.caller,
      { id: ctx.imp.id, by: 'impd' },
      { listenerID: 'stub1', id: 1 },
    ),
  );

  const [accept] = ctx.accepts;

  invariant(accept);

  accept.send('list');
  relay.write(new TextEncoder().encode('agent:list'));
  accept.sendEof();
  relay.end();

  const events = await Array.fromAsync(relay.events());

  expect(events).toStrictEqual([
    { type: 'data', data: new TextEncoder().encode('list') },
    { type: 'eof' },
  ]);

  expect(accept).toStrictEqual({
    by: 'impd',
    listener: 'stub1',
    id: 1,
    input: ['agent:list', '<eof>'],
    send: expect.toBeFunction(),
    sendEof: expect.toBeFunction(),
    state: { closed: false, ended: true },
  });
});

// the agent sends stdinEof on and keeps relaying the guest client's answer
test('it keeps a relay open after the gateway half-closes, until the guest client closes', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const relay = await waitForOpen(
    ctx.backend.openAccept(ctx.caller, ctx.ask, { listenerID: 'stub1', id: 1 }),
  );

  const [accept] = ctx.accepts;

  invariant(accept);

  relay.end();
  accept.send('late answer');
  accept.sendEof();

  const events = await Array.fromAsync(relay.events());

  expect(events).toStrictEqual([
    { type: 'data', data: new TextEncoder().encode('late answer') },
    { type: 'eof' },
  ]);
});

test('it counts an open relay as ssh until the gateway closes it', async () => {
  const ctx = await setupTest();

  ctx.putImp(ctx.imp);

  const relay = await waitForOpen(
    ctx.backend.openAccept(ctx.caller, ctx.ask, { listenerID: 'stub1', id: 1 }),
  );

  const whileOpen = ctx.tracker.count('imp-1', 'ssh');

  relay.close();

  expect([whileOpen, ctx.tracker.count('imp-1')]).toStrictEqual([1, 0]);
  expect(ctx.accepts[0]?.state).toStrictEqual({ closed: true, ended: true });
});
