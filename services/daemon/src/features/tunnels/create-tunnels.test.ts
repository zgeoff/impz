import { expect, mock, onTestFinished, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { TUNNEL_MAX_FRAME_BYTES, TUNNEL_WINDOW_BYTES, TunnelServerMessageSchema } from '@impz/api';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildStubDialStream, guestChannels } from '@impz/testing/test-utils/guest-channels';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import { createTunnels } from './create-tunnels';

async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { rootToken: 'root-token', ...options });

  const connect = async (headers: Record<string, string>) => {
    const socket = new WebSocket(new URL('/tunnel', harness.url).href.replace('http:', 'ws:'), {
      headers,
    });

    onTestFinished(() => {
      socket.close();
    });

    const opened = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<CloseEvent>();

    socket.addEventListener('open', () => {
      opened.resolve();
    });

    socket.addEventListener('close', closed.resolve);

    socket.addEventListener('error', () => {
      opened.reject(new Error('upgrade failed'));
    });

    const read = () => {
      const next = Promise.withResolvers<string>();

      socket.addEventListener(
        'message',
        (event) => {
          next.resolve(String(event.data));
        },
        { once: true },
      );

      return next.promise;
    };

    const send = (message: unknown) => {
      const reply = read();

      socket.send(JSON.stringify(message));

      return reply;
    };

    await opened.promise;

    return { socket, read, send, closed: closed.promise };
  };

  const openSocket = (token = 'root-token') => connect({ authorization: `Bearer ${token}` });

  const openTailnet = (address: string) =>
    connect({ 'x-imp-peer': harness.impd.peers.register(address) });

  return Object.assign(harness, { openSocket, openTailnet });
}

test('it refuses a tunnel into an imp to a token without exec', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'reader', scope: 'read' });
  const peer = await ctx.openSocket(made.secret);
  const reply = await peer.send({ type: 'open', name: 'dev', port: 5432 });

  expect(JSON.parse(reply)).toStrictEqual({
    type: 'error',
    code: 'FORBIDDEN',
    message: 'token reader has scope read; this needs exec',
  });
});

test.each(['prod', 'ghost'])(
  'it answers a tunnel into %s for a token that cannot see it as for a missing imp',
  async (name) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'prod' });

    const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev-*'] });
    const peer = await ctx.openSocket(made.secret);
    const reply = await peer.send({ type: 'open', name, port: 5432 });

    expect(JSON.parse(reply)).toStrictEqual({
      type: 'error',
      code: 'NOT_FOUND',
      message: `imp ${name} not found`,
    });
  },
);

test('it opens a tunnel into an imp that the grant of a token covers', async () => {
  const ctx = await setupTest({ guest: { dial: () => new PassThrough() } });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev-*'] });
  const peer = await ctx.openSocket(made.secret);
  const reply = await peer.send({ type: 'open', name: 'dev-a', port: 5432 });

  expect(JSON.parse(reply)).toStrictEqual({ type: 'opened' });
});

test('it finds an imp in a project by its project and name, and never by its name alone', async () => {
  const ctx = await setupTest({ guest: { dial: () => new PassThrough() } });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  const plain = await ctx.openSocket();
  const full = await ctx.openSocket();
  const missing = await plain.send({ type: 'open', name: 'pr-142', port: 5432 });
  const opened = await full.send({ type: 'open', name: 'shop/pr-142', port: 5432 });

  expect([JSON.parse(missing), JSON.parse(opened)]).toStrictEqual([
    { type: 'error', code: 'NOT_FOUND', message: 'imp pr-142 not found' },
    { type: 'opened' },
  ]);
});

test('it sends the refusal of the guest, audits its code and counts no use', async () => {
  const ctx = await setupTest({
    guest: {
      dial: () => {
        throw new Error('connection refused');
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const peer = await ctx.openSocket();
  const reply = await peer.send({ type: 'open', name: 'dev', port: 5432 });

  expect(JSON.parse(reply)).toStrictEqual({
    type: 'error',
    code: 'DIAL_FAILED',
    message: 'connection refused',
  });

  expect(ctx.imps.tracker.count(imp.id, 'tunnel')).toBe(0);

  await waitFor(async () => {
    const calls = await ctx.client.audit.calls({ name: 'dev' });

    const opens = calls.filter((call) => call.procedure === 'tunnel:5432');

    expect(opens.map((call) => call.outcome)).toStrictEqual(['DIAL_FAILED']);
  });
});

test('it audits a tunnel open as the token, with the imp and the port', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const peer = await ctx.openSocket();

  await peer.send({ type: 'open', name: 'dev', port: 5432 });

  const tunnels = await waitFor(async () => {
    const calls = await ctx.client.audit.calls({ name: 'dev' });

    const opens = calls.filter((call) => call.procedure.startsWith('tunnel'));

    expect(opens).not.toBeEmpty();

    return opens.map((call) => [call.procedure, call.actor]);
  });

  expect(tunnels).toStrictEqual([['tunnel:5432', 'token']]);
});

test('it audits an open of a hidden imp by its ID without the name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'marsh' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const claimed = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token: owner.buildToken('work-item'),
        ownerMay: 'keep',
        isHidden: true,
        refusal: buildRefused('MOVING', 'Held by another operation.'),
      }),
    );

    invariant(!isRefused(claimed));
  });

  const peer = await ctx.openSocket();
  const reply = await peer.send({ type: 'open', name: imp.id, port: 5432 });

  expect(JSON.parse(reply)).toStrictEqual({
    type: 'error',
    code: 'NOT_FOUND',
    message: `imp ${imp.id} not found`,
  });

  await waitFor(async () => {
    const calls = await ctx.client.audit.calls({});

    const opens = calls.filter((call) => call.procedure === 'tunnel:5432');

    expect(opens).toStrictEqual([
      {
        at: expect.any(Date),
        procedure: 'tunnel:5432',
        actor: 'token',
        actorName: 'root',
        outcome: 'NOT_FOUND',
        durationMs: expect.any(Number),
      },
    ]);
  });
});

test('it closes every tunnel socket for a removed credential with 1008, and its guest connection', async () => {
  const connections: PassThrough[] = [];

  const ctx = await setupTest({
    guest: {
      dial: () => {
        const connection = new PassThrough();

        connections.push(connection);

        return connection;
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const issued = await ctx.client.tokens.create({ name: 'map', scope: 'exec' });
  const live = await ctx.openSocket(issued.secret);
  const idle = await ctx.openSocket(issued.secret);
  const other = await ctx.openSocket();
  const opened = await live.send({ type: 'open', name: 'dev', port: 5432 });

  await ctx.client.tokens.remove({ name: 'map' });

  const closed = await Promise.all([live.closed, idle.closed]);

  expect(opened).toBe('{"type":"opened"}');
  expect(closed.map((event) => event.code)).toStrictEqual([1008, 1008]);
  expect(other.socket.readyState).toBe(WebSocket.OPEN);
  expect(ctx.imps.tracker.count(imp.id, 'tunnel')).toBe(0);

  await waitFor(() => {
    expect(connections.map((connection) => connection.destroyed)).toStrictEqual([true]);
  });
});

test('it opens no guest and says nothing for a credential removed during the lookup', async () => {
  const ctx = await setupTest();

  const principal = ctx.impd.tokens.authenticate('root-token');

  invariant(principal);

  const lookup = Promise.withResolvers<null>();
  const recordCall = mock<() => void>();
  const openGuest = mock(() => Promise.reject(new Error('unexpected guest')));

  const [route] = createTunnels({
    readImp: () =>
      Promise.resolve({ id: toTagged<ImpID>('imp-reed'), name: 'reed', project: null }),
    checkStoredImp: () => lookup.promise,
    access: { checkImp: () => () => Promise.resolve(null), recordCall },
    openGuest,
    guest: {
      dial: () => Promise.reject(new Error('unexpected dial')),
      listen: () => Promise.reject(new Error('unexpected listener')),
      accept: () => Promise.reject(new Error('unexpected accept')),
    },
    channels: guestChannels,
    nowMs: () => 0,
  }).routes;

  invariant(route.requiresCaller);

  const ended = new AbortController();

  const send = mock(() => Promise.resolve());
  const close = mock<() => void>();
  const session = route.accept({ send, close }, { principal, ended: ended.signal });

  invariant(session);

  session.receive(JSON.stringify({ type: 'open', name: 'reed', port: 8080 }));
  ended.abort();
  session.close();
  lookup.resolve(null);

  await waitFor(() => {
    expect(recordCall).toHaveBeenCalledOnce();
  });

  expect(close).toHaveBeenCalledExactlyOnceWith(1008, 'the token was removed');
  expect(send).not.toHaveBeenCalled();
  expect(openGuest).not.toHaveBeenCalled();
});

test('it ends the caller’s listener with 1000 and an idle guest’s lost listener with 4000', async () => {
  const ctx = await setupTest({ guest: {}, frozenClockMs: Date.UTC(2026, 2, 1) });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'rose' });
  const first = await ctx.openSocket();
  const second = await ctx.openSocket();

  for (const [index, peer] of [first, second].entries()) {
    const listening = await peer.send({
      type: 'listen',
      name: imp.name,
      network: 'tcp',
      port: 4200 + index,
    });

    expect(JSON.parse(listening)).toMatchObject({ type: 'listening' });
  }

  first.socket.close(1000);

  const normal = await first.closed;

  ctx.advance(30 * 60_000);

  await ctx.impd.idle.runCheck();

  const after = await ctx.client.imps.get({ name: imp.name });

  expect(after.state).toBe('sleeping');

  const lost = await second.closed;

  expect([normal.code, lost.code]).toStrictEqual([1000, 4000]);
});

test('it audits refused opens and listens once each and skips accepts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'vine' });
  const reader = await ctx.client.tokens.create({ name: 'logs', scope: 'read' });

  for (const request of [
    { type: 'open', port: 1234 },
    { type: 'listen', network: 'unix', path: '/tmp/berry.sock' },
    { type: 'accept', listener: 'other', connection: 1 },
  ]) {
    const peer = await ctx.openSocket(reader.secret);
    const answer = await peer.send({ ...request, name: imp.name });

    expect(JSON.parse(answer)).toMatchObject({ type: 'error', code: 'FORBIDDEN' });

    const close = await peer.closed;

    expect(close.code).toBe(1000);
  }

  await waitFor(async () => {
    const calls = await ctx.client.audit.calls({ name: imp.name });

    const rows = calls.filter((call) => call.actorName === 'logs');
    const ordered = rows.toSorted((left, right) => left.procedure.localeCompare(right.procedure));

    expect(ordered.map((row) => [row.procedure, row.outcome])).toStrictEqual([
      ['reverse:/tmp/berry.sock', 'FORBIDDEN'],
      ['tunnel:1234', 'FORBIDDEN'],
    ]);
  });
});

test('it lets a tagged node without a stable ID dial but refuses a reverse listener before waking the guest', async () => {
  const ctx = await setupTest({
    env: { IMP_TAILNET_IDENTITIES: '[{"match":"tag:relay","scope":"exec"}]' },
    guest: { dial: () => new PassThrough() },
    boundaries: {
      whois: () =>
        Promise.resolve({ node: 'trellis', tags: ['tag:relay'], login: null, stableId: null }),
    },
  });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const name = imp.name;

  await ctx.client.imps.sleep({ name });

  const reverse = await ctx.openTailnet('100.90.8.1');
  const refusal = await reverse.send({ type: 'listen', name, network: 'tcp', port: 7200 });

  expect(JSON.parse(refusal)).toMatchObject({ type: 'error', code: 'FORBIDDEN' });

  const closed = await reverse.closed;

  expect(closed.code).toBe(1000);

  const sleeping = await ctx.client.imps.get({ name });

  expect(sleeping.state).toBe('sleeping');

  const forward = await ctx.openTailnet('100.90.8.1');
  const answer = await forward.send({ type: 'open', name, port: 7200 });

  expect(JSON.parse(answer)).toStrictEqual({ type: 'opened' });

  await waitFor(async () => {
    const calls = await ctx.client.audit.calls({ name });

    const rows = calls.filter(
      (call) => call.actorName === 'trellis' && call.procedure === 'reverse:7200',
    );

    expect(rows.map((call) => call.outcome)).toStrictEqual(['FORBIDDEN']);
  });
});

test.each([
  { kind: 'user', login: 'trellis', tags: [], stableId: null },
  { kind: 'tagged node with a stable ID', login: null, tags: ['tag:relay'], stableId: 'relay-3' },
])(
  'it reserves the listener for a $kind when a tagged node without a stable ID shares its name',
  async (row) => {
    const owner = '100.90.8.2';
    const stranger = '100.90.8.3';

    const ctx = await setupTest({
      env: { IMP_TAILNET_IDENTITIES: '[{"match":"*","scope":"exec"}]' },
      guest: {},
      boundaries: {
        whois: (address) => {
          const peer =
            address === owner
              ? { node: 'trellis', login: row.login, tags: row.tags, stableId: row.stableId }
              : { node: 'trellis', login: null, tags: ['tag:relay'], stableId: null };

          return Promise.resolve(peer);
        },
      },
    });

    await ctx.createTestImage('base');

    const imp = await createReadyImp(ctx.client, { name: 'oak' });

    const name = imp.name;

    const guest = await ctx.startGuest(name);
    const control = await ctx.openTailnet(owner);
    const listening = await control.send({ type: 'listen', name, network: 'tcp', port: 7200 });

    const listener = TunnelServerMessageSchema.parse(JSON.parse(listening));

    invariant(listener.type === 'listening');

    const next = control.read();
    const stream = guest.connect(7200);

    const frame = await next;

    const connection = TunnelServerMessageSchema.parse(JSON.parse(frame));

    invariant(connection.type === 'connection');

    const accept = { type: 'accept', name, listener: listener.listener, connection: connection.id };

    const wrong = await ctx.openTailnet(stranger);
    const refused = await wrong.send(accept);

    expect(JSON.parse(refused)).toMatchObject({ type: 'error', code: 'NOT_FOUND' });

    const closed = await wrong.closed;

    expect(closed.code).toBe(1000);

    const relay = await ctx.openTailnet(owner);
    const accepted = await relay.send(accept);

    expect(JSON.parse(accepted)).toStrictEqual({ type: 'opened' });

    const connected = await stream;

    connected.destroy();
  },
);

test('it waits for the checkpoint before accepting the client and audits only the listen', async () => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;

  const ctx = await setupTest({
    guest: {},
    cloneDisk: async (source, target) => {
      if (held) {
        reached.resolve();

        await release.promise;
      }

      await copyFile(source, target);
    },
  });

  onTestFinished(() => {
    release.resolve();
  });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'rush' });
  const guest = await ctx.startGuest(imp.name);
  const control = await ctx.openSocket();
  const reply = await control.send({ type: 'listen', name: imp.name, network: 'tcp', port: 6080 });

  const listener = TunnelServerMessageSchema.parse(JSON.parse(reply));

  invariant(listener.type === 'listening');

  const next = control.read();
  const stream = guest.connect(6080);

  const frame = await next;

  const client = TunnelServerMessageSchema.parse(JSON.parse(frame));

  invariant(client.type === 'connection');

  held = true;

  const checkpoint = ctx.client.checkpoints.create({ name: imp.name, label: 'before' });

  await Promise.race([checkpoint, reached.promise]);

  const relay = await ctx.openSocket();

  const accepted = relay.send({
    type: 'accept',
    name: imp.name,
    listener: listener.listener,
    connection: client.id,
  });

  try {
    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
    });
  } finally {
    release.resolve();
  }

  await checkpoint;

  const result = await accepted;
  const connected = await stream;

  connected.destroy();

  expect(JSON.parse(result)).toStrictEqual({ type: 'opened' });

  const calls = await ctx.client.audit.calls({ name: imp.name });

  const openings = calls.filter((row) => /^(?:tunnel|reverse|accept)/u.test(row.procedure));

  expect(openings.map((row) => row.procedure)).toStrictEqual(['reverse:6080']);
});

test.each([
  {
    visibility: 'visible',
    isHidden: false,
    error: { type: 'error', code: 'MOVING', message: 'Held by another operation.' },
  },
  {
    visibility: 'hidden',
    isHidden: true,
    error: { type: 'error', code: 'NOT_FOUND', message: 'imp marsh not found' },
  },
])('it gives open, listen and accept the same $visibility claim refusal', async (row) => {
  const ctx = await setupTest({ guest: {} });

  const name = 'marsh';
  const open = { type: 'open', name, port: 5432 };
  const listen = { type: 'listen', name, network: 'tcp', port: 6081 };

  const missing = await Promise.all(
    [open, listen, { type: 'accept', name, listener: 'fwd1', connection: 1 }].map(async (frame) => {
      const peer = await ctx.openSocket();

      return peer.send(frame);
    }),
  );

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name });
  const guest = await ctx.startGuest(name);
  const control = await ctx.openSocket();
  const listening = await control.send({ ...listen, port: 6080 });

  const listener = TunnelServerMessageSchema.parse(JSON.parse(listening));

  invariant(listener.type === 'listening');

  const first = control.read();
  const opening = guest.connect(6080);

  const firstFrame = await first;

  const firstClient = TunnelServerMessageSchema.parse(JSON.parse(firstFrame));

  invariant(firstClient.type === 'connection');

  const established = await ctx.openSocket();

  const opened = await established.send({
    type: 'accept',
    name,
    listener: listener.listener,
    connection: firstClient.id,
  });

  const connection = await opening;

  onTestFinished(() => {
    connection.destroy();
  });

  expect(opened).toBe('{"type":"opened"}');

  const next = control.read();
  const connected = toSettledResult(guest.connect(6080));

  const offered = await next;

  const client = TunnelServerMessageSchema.parse(JSON.parse(offered));

  invariant(client.type === 'connection');

  const accept = { type: 'accept', name, listener: listener.listener, connection: client.id };
  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const turn = ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    entered.resolve();

    await release.promise;

    const claimed = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token: owner.buildToken('work-item'),
        ownerMay: 'keep',
        isHidden: row.isHidden,
        refusal: buildRefused('MOVING', 'Held by another operation.'),
      }),
    );

    invariant(!isRefused(claimed));
  });

  await entered.promise;

  const frames = [open, listen, accept];

  const peers = await Promise.all(frames.map(() => ctx.openSocket()));

  const queued = Promise.all(peers.map((peer, index) => peer.send(frames[index])));

  try {
    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBe(4);
    });
  } finally {
    release.resolve();

    await turn;
  }

  const queuedReplies = await queued;

  const claimedReplies = await Promise.all(
    frames.map(async (frame) => {
      const peer = await ctx.openSocket();

      return peer.send(frame);
    }),
  );

  const keptOpen = {
    listener: control.socket.readyState,
    relay: established.socket.readyState,
    uses: ctx.imps.tracker.count(imp.id, 'tunnel'),
  };

  control.socket.close();

  const refused = await connected;

  const absent = '{"type":"error","code":"NOT_FOUND","message":"imp marsh not found"}';
  const error = JSON.stringify(row.error);
  const expected = [error, error, error];

  expect(missing).toStrictEqual([absent, absent, absent]);
  expect(queuedReplies).toStrictEqual(expected);
  expect(claimedReplies).toStrictEqual(expected);
  expect(keptOpen).toStrictEqual({ listener: WebSocket.OPEN, relay: WebSocket.OPEN, uses: 1 });
  expect(refused.status).toBe('rejected');

  established.socket.close();

  await waitFor(() => {
    expect(ctx.imps.tracker.count(imp.id, 'tunnel')).toBe(0);
  });
});

test('it rejects invalid text and a binary frame before opening with 1002', async () => {
  const ctx = await setupTest();

  for (const input of ['not json', new Uint8Array([42])]) {
    const peer = await ctx.openSocket();

    peer.socket.send(input);

    const closed = await peer.closed;

    expect(closed.code).toBe(1002);
  }
});

test('it refuses an accept after the imp woke again', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'marsh' });

  const name = imp.name;

  const guest = await ctx.startGuest(name);
  const control = await ctx.openSocket();
  const listening = await control.send({ type: 'listen', name, network: 'tcp', port: 6080 });

  const listener = TunnelServerMessageSchema.parse(JSON.parse(listening));

  invariant(listener.type === 'listening');

  const next = control.read();
  const connected = toSettledResult(guest.connect(6080));

  const frame = await next;

  const connection = TunnelServerMessageSchema.parse(JSON.parse(frame));

  invariant(connection.type === 'connection');

  await ctx.client.imps.sleep({ name });
  await ctx.client.imps.wake({ name });

  const lost = await control.closed;
  const relay = await ctx.openSocket();

  const reply = await relay.send({
    type: 'accept',
    name,
    listener: listener.listener,
    connection: connection.id,
  });

  const client = await connected;

  expect([lost.code, JSON.parse(reply), client.status]).toStrictEqual([
    4000,
    {
      type: 'error',
      code: 'NOT_FOUND',
      message: `no reverse forward ${listener.listener} of yours on marsh`,
    },
    'rejected',
  ]);
});

test('it refuses an accept when a restore replaces the VM ahead of it', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'marsh' });

  const name = imp.name;

  await ctx.client.checkpoints.create({ name, label: 'before' });

  const original = await ctx.impd.tableCore.imps.readImpByRef({ kind: 'id', id: imp.id });

  invariant(original !== null && original.vmID !== null);

  const guest = await ctx.startGuest(name);
  const control = await ctx.openSocket();
  const relay = await ctx.openSocket();
  const listening = await control.send({ type: 'listen', name, network: 'tcp', port: 6080 });

  const listener = TunnelServerMessageSchema.parse(JSON.parse(listening));

  invariant(listener.type === 'listening');

  const next = control.read();
  const connected = toSettledResult(guest.connect(6080));

  const frame = await next;

  const connection = TunnelServerMessageSchema.parse(JSON.parse(frame));

  invariant(connection.type === 'connection');

  const stop = ctx.fake.hold('stop');

  onTestFinished(stop.release);

  const restoring = ctx.client.checkpoints.restore({ name, checkpoint: 'before' });

  await Promise.race([stop.reached, restoring]);

  const accepted = relay.send({
    type: 'accept',
    name,
    listener: listener.listener,
    connection: connection.id,
  });

  try {
    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
      expect(ctx.imps.tracker.count(imp.id, 'tunnel')).toBe(1);
    });

    const waiting = await ctx.impd.tableCore.imps.readImpByRef({ kind: 'id', id: imp.id });

    expect(waiting?.vmID).toBe(original.vmID);
  } finally {
    stop.release();
  }

  await restoring;

  const replacement = await ctx.impd.tableCore.imps.readImpByRef({ kind: 'id', id: imp.id });

  invariant(replacement !== null && replacement.vmID !== null);

  expect(replacement.vmID).not.toBe(original.vmID);

  const [reply, closed, client] = await Promise.all([accepted, relay.closed, connected]);

  expect([
    reply,
    closed.code,
    client.status,
    ctx.imps.tracker.count(imp.id, 'tunnel'),
  ]).toStrictEqual([
    '{"type":"error","code":"NOT_FOUND","message":"the listener is gone from this guest; listen again"}',
    1000,
    'rejected',
    0,
  ]);
});

test('it closes a live tunnel with 1012 and gives back the use before shutdown sleep', async () => {
  const ctx = await setupTest({ guest: { dial: () => new PassThrough() } });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'fern' });
  const peer = await ctx.openSocket();
  const response = await peer.send({ type: 'open', name: imp.name, port: 8022 });

  expect(JSON.parse(response)).toStrictEqual({ type: 'opened' });
  expect(ctx.imps.tracker.count(imp.id, 'tunnel')).toBe(1);

  const writing = ctx.fake.holdCall('writeMemory', 'before');
  const stopping = ctx.impd.stop({ sleepImps: true });

  try {
    const at = await Promise.race([writing.reached, stopping]);

    expect(at).toBeUndefined();

    const closed = await peer.closed;

    expect(closed.code).toBe(1012);
    expect(ctx.imps.tracker.count(imp.id, 'tunnel')).toBe(0);
  } finally {
    writing.release();

    await stopping;
  }
});

test('it keeps a listener private when another token can also run commands', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'moss' });
  const owner = await ctx.openSocket();
  const reply = await owner.send({ type: 'listen', name: imp.name, network: 'tcp', port: 7200 });

  const listener = TunnelServerMessageSchema.parse(JSON.parse(reply));

  invariant(listener.type === 'listening');

  const issued = await ctx.client.tokens.create({ name: 'other', scope: 'exec' });
  const peer = await ctx.openSocket(issued.secret);

  const result = await peer.send({
    type: 'accept',
    name: imp.name,
    listener: listener.listener,
    connection: 1,
  });

  expect(JSON.parse(result)).toMatchObject({ code: 'NOT_FOUND', type: 'error' });

  const closed = await peer.closed;

  expect(closed.code).toBe(1000);
});

test.each([
  { count: TUNNEL_WINDOW_BYTES / TUNNEL_MAX_FRAME_BYTES + 1, size: TUNNEL_MAX_FRAME_BYTES },
  { count: 1025, size: 1 },
])(
  'it delivers $count frames of $size bytes in one burst while the guest is blocked',
  async (row) => {
    const ctx = await setupTest();

    const dial = buildStubDialStream();
    const id = toTagged<ImpID>('imp-reed');

    const [route] = createTunnels({
      readImp: () => Promise.resolve({ id, name: 'reed', project: null }),
      checkStoredImp: () => Promise.resolve(null),
      access: { checkImp: () => () => Promise.resolve(null), recordCall: () => {} },
      openGuest: () =>
        Promise.resolve({
          id,
          vmID: 'vm-1',
          dial: { connect: () => Promise.reject(new Error('unexpected connection')) },
          wokeMs: null,
          end: () => {},
        }),
      guest: {
        dial: () => Promise.resolve(dial.stream),
        listen: () => Promise.reject(new Error('unexpected listener')),
        accept: () => Promise.reject(new Error('unexpected accept')),
      },
      channels: guestChannels,
      nowMs: () => 0,
    }).routes;

    const principal = ctx.impd.tokens.authenticate('root-token');

    invariant(principal);

    const release = dial.holdDrain();

    onTestFinished(() => {
      release();
    });

    const closed: number[] = [];
    const sent: unknown[] = [];

    const socket = ctx.impd.api.routes.open(
      {
        getBufferedAmount: () => 0,
        close: (code) => {
          closed.push(code);
        },
        send: (data) => {
          sent.push(data);

          return 1;
        },
      },
      route,
      new Request(new URL('/tunnel', ctx.url).href),
      {
        listener: 'api',
        path: '/tunnel',
        host: null,
        hasAuthorization: false,
        bearer: null,
        sessionCookies: [],
        takesCookies: false,
        isSameOrigin: true,
        isAmbientOrigin: true,
        isSecure: false,
        peerAddress: '',
        inProcess: null,
        authenticated: { principal, ended: new AbortController().signal },
      },
    );

    onTestFinished(socket.close);

    socket.receive(JSON.stringify({ type: 'open', name: 'reed', port: 8080 }));

    await waitFor(() => {
      expect(sent).toContain('{"type":"opened"}');
    });

    const frame = new Uint8Array(row.size);

    for (let index = 0; index < row.count; index += 1) {
      socket.receive(frame);
    }

    expect(closed).toBeEmpty();
    expect(dial.state.written).toHaveLength(row.count);

    if (row.size === TUNNEL_MAX_FRAME_BYTES) {
      socket.receive(new Uint8Array(1));

      expect(closed).toStrictEqual([1002]);
    }
  },
);
