import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeJsonPayload } from '@impz/agent-protocol';
import { openExecStream } from '@impz/daemon/host/vm/agent-client/exec-stream';
import { openListener } from '@impz/daemon/test-utils';
import { dialStubAgent } from '@impz/daemon/test-utils/vm/dial-stub-agent';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { readGuestReply } from '../../test-utils/read-guest-reply';
import { startTestGuest } from './start-test-guest';
import type { TestGuestStartOptions } from './start-test-guest';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = mkdtempSync(join(tmpdir(), 'imp-test-guest-'));

  stack.defer(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const vsockPath = join(directory, 'vsock.sock');

  const openSession = async (session: string) => {
    const stream = await openExecStream(dialStubAgent(vsockPath), {
      argv: ['sh'],
      tty: true,
      session,
    });

    stack.defer(() => {
      stream.close();
    });

    return stream;
  };

  return {
    vsockPath,
    openSession,
    startGuest: (options: Readonly<TestGuestStartOptions> = {}) =>
      startTestGuest(vsockPath, { ...options, stack }),
    readReply: async (request: Parameters<typeof readGuestReply>[1]) => {
      const reply = await readGuestReply(vsockPath, request);

      return decodeJsonPayload(reply);
    },
    buildReidentify: (claimId: string) => ({
      op: 'reidentify',
      reidentify: {
        claimId,
        hostname: 'forked',
        machineId: 'ab'.repeat(16),
        seed: new Uint8Array(64),
      },
    }),
  };
}

test('it answers a ping with the version, the boot and the inner container it was given', async () => {
  const ctx = setupTest();

  await ctx.startGuest({
    agentVersion: '0.17.0',
    bootId: 'boot-0',
    inner: { up: false, restarts: 3 },
  });

  const reply = await ctx.readReply({ op: 'ping' });

  expect(reply).toStrictEqual({
    ok: true,
    version: '0.17.0',
    uptime_ms: expect.toBeNumber(),
    boot_id: 'boot-0',
    boot_steps: [],
    inner: { up: false, restarts: 3 },
  });
});

test('it takes the place of a guest that listens on the socket already', async () => {
  const ctx = setupTest();

  await ctx.startGuest({ bootId: 'boot-0' });
  await ctx.startGuest({ bootId: 'boot-1' });

  const reply = await ctx.readReply({ op: 'ping' });

  expect(reply).toStrictEqual({
    ok: true,
    version: expect.toBeString(),
    uptime_ms: expect.toBeNumber(),
    boot_id: 'boot-1',
    boot_steps: [],
    inner: { up: true, restarts: 0 },
  });
});

test('it keeps the first frame of each connection, and the request it holds', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();

  await ctx.openSession('main');

  const kept = [
    guest.received.map((frame) => decodeJsonPayload(frame)),
    guest.requests.map((request) => request.op),
    guest.readExecs().map((request) => request.session),
  ];

  expect(kept).toStrictEqual([
    [{ op: 'exec', argv: ['sh'], tty: true, session: 'main' }],
    ['exec'],
    ['main'],
  ]);
});

test('it answers an op that its agent lacks with UNKNOWN_OP', async () => {
  const ctx = setupTest();

  await ctx.startGuest({ lacks: ['session.kill'] });

  const reply = await ctx.readReply({ op: 'session.kill', session: 'main' });

  expect(reply).toStrictEqual({
    error: { code: 'UNKNOWN_OP', message: 'unknown op session.kill' },
  });
});

test('it serves the ops that its agent has beside one it lacks', async () => {
  const ctx = setupTest();

  await ctx.startGuest({ lacks: ['session.kill'] });

  const reply = await ctx.readReply({ op: 'freeze' });

  expect(reply).toStrictEqual({ ok: true });
});

test('it answers every request of an op with the error it was told', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();

  guest.failOp('files.write', { code: 'NO_SPACE', message: 'the read-only files are full' });

  const reply = await ctx.readReply({ op: 'files.write', path: 'a.txt' });

  expect(reply).toStrictEqual({
    error: { code: 'NO_SPACE', message: 'the read-only files are full' },
  });
});

test('it leaves the output places out of its sessions as an agent from before them', async () => {
  const ctx = setupTest();

  await ctx.startGuest({ lacksOffsets: true });

  const stream = await ctx.openSession('main');
  const reply = await ctx.readReply({ op: 'activity' });

  expect(stream.output).toStrictEqual({ continuity: 'none' });

  expect(reply).toStrictEqual({
    tcp_established: 0,
    exec_sessions: 1,
    load1: 0,
    sessions: [
      {
        name: 'main',
        pid: stream.pid,
        argv: ['sh'],
        state: 'running',
        attached: true,
        cols: 80,
        rows: 24,
        started_unix_ms: expect.toBePositive(),
      },
    ],
  });
});

test.each(['session.tap', 'session.attach-checked'])(
  'it has no %s as an agent from before the output places',
  async (op) => {
    const ctx = setupTest();

    await ctx.startGuest({ lacksOffsets: true });

    const reply = await ctx.readReply({ op, session: 'main' });

    expect(reply).toStrictEqual({
      error: { code: 'UNKNOWN_OP', message: `the test guest has no op ${op}` },
    });
  },
);

test.each([
  {
    name: 'the kill grace it was asked for',
    askedMs: 50,
    tty: false,
    grace: { kill_grace_ms: 50 },
  },
  {
    name: 'a minute for a longer kill grace',
    askedMs: 120_000,
    tty: false,
    grace: { kill_grace_ms: 60_000 },
  },
  { name: 'no kill grace for a terminal', askedMs: 50, tty: true, grace: {} },
])('it names $name as an exec starts', async (row) => {
  const ctx = setupTest();

  await ctx.startGuest();

  const reply = await ctx.readReply({
    op: 'exec',
    argv: ['sh'],
    tty: row.tty,
    killGraceMs: row.askedMs,
  });

  expect(reply).toStrictEqual({ pid: expect.toBeNumber(), ...row.grace });
});

test('it ignores the kill grace as an agent from before it', async () => {
  const ctx = setupTest();

  await ctx.startGuest({ lacksKillGrace: true });

  const stream = await openExecStream(dialStubAgent(ctx.vsockPath), {
    argv: ['sh'],
    tty: false,
    killGraceMs: 2000,
  });

  onTestFinished(stream.close);

  expect(stream.groupKill).toBeFalse();
});

test('it connects a process in the imp to a listener that impd opened', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();

  const listener = await openListener(dialStubAgent(ctx.vsockPath), {
    network: 'unix',
    path: '/tmp/app.sock',
  });

  onTestFinished(listener.close);
  ignoreRejection(guest.connect('/tmp/app.sock'), 'nobody accepts the connection');

  const first = await listener.connections()[Symbol.asyncIterator]().next();

  expect(first).toStrictEqual({ done: false, value: 1 });
});

test('it runs a session until the test ends its program', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();
  const stream = await ctx.openSession('main');

  guest.writeOutput('main', 'hello');
  guest.exitProgram('main', { code: 3 });

  const events = await Array.fromAsync(stream.events());

  expect(events).toStrictEqual([
    { type: 'stdout', data: new TextEncoder().encode('hello') },
    { type: 'exit', code: 3, signal: 0 },
  ]);
});

test('it tells whether a client is attached to a session', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();
  const stream = await ctx.openSession('main');

  const before = guest.readSession('main');

  stream.close();

  await waitFor(() => {
    expect(guest.readSession('main')?.isAttached).toBeFalse();
  });

  expect(before).toStrictEqual({
    generation: expect.toBeString(),
    state: 'running',
    isAttached: true,
  });
});

test('it loses its sessions and draws a new boot ID on a reboot', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();

  const bootId = guest.readBootId();

  await ctx.openSession('main');
  await guest.reboot();

  expect(guest.readBootId()).not.toBe(bootId);
  expect(guest.readSession('main')).toBeUndefined();

  expect(() => {
    guest.writeOutput('main', 'late');
  }).toThrow();
});

test('it takes a new boot ID with a new identity', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest({ bootId: 'boot-0' });
  const reply = await ctx.readReply(ctx.buildReidentify('claim-1'));

  expect(guest.readBootId()).not.toBe('boot-0');
  expect(guest.readClaims()).toStrictEqual(['claim-1']);
  expect(reply).toStrictEqual({ boot_id: guest.readBootId() });
});

test('it answers a repeat of the last claim with the boot ID it took', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();
  const first = await ctx.readReply(ctx.buildReidentify('claim-1'));
  const repeat = await ctx.readReply(ctx.buildReidentify('claim-1'));

  expect(repeat).toStrictEqual(first);
  expect(guest.readClaims()).toStrictEqual(['claim-1']);
});

test('it takes a claim from before the last one as a new identity', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();

  await ctx.readReply(ctx.buildReidentify('claim-1'));
  await ctx.readReply(ctx.buildReidentify('claim-2'));

  const reply = await ctx.readReply(ctx.buildReidentify('claim-1'));

  expect(reply).toStrictEqual({ boot_id: guest.readBootId() });
  expect(guest.readClaims()).toStrictEqual(['claim-1', 'claim-2', 'claim-1']);
});

test('it takes the last claim as a new identity after a reboot', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();

  await ctx.readReply(ctx.buildReidentify('claim-1'));
  await guest.reboot();

  const reply = await ctx.readReply(ctx.buildReidentify('claim-1'));

  expect(reply).toStrictEqual({ boot_id: guest.readBootId() });
  expect(guest.readClaims()).toStrictEqual(['claim-1', 'claim-1']);
});

test('it says it waits in its template, with no container and no boot ID', async () => {
  const ctx = setupTest();

  await ctx.startGuest({ isParked: true });

  const reply = await ctx.readReply({ op: 'ping' });

  expect(reply).toStrictEqual({
    ok: true,
    version: expect.toBeString(),
    uptime_ms: expect.toBeNumber(),
    boot_steps: [],
    stage: 'template',
  });
});

test.each([
  { title: 'an op other than claim', request: { op: 'activity' }, code: 'UNKNOWN_OP' },
  { title: 'a claim with no identity', request: { op: 'claim' }, code: 'BAD_REQUEST' },
  {
    title: 'a claim with a short seed',
    request: {
      op: 'claim',
      claim: { hostname: 'alpha', ip: '10.100.0.2', seed: new Uint8Array(31) },
    },
    code: 'INTERNAL',
  },
])('it refuses $title while it waits in its template', async (row) => {
  const ctx = setupTest();

  await ctx.startGuest({ isParked: true });

  const reply = await ctx.readReply(row.request);

  expect(reply).toStrictEqual({ error: { code: row.code, message: expect.toBeString() } });
});

test('it serves once it is claimed, and lists the steps of its boot', async () => {
  const ctx = setupTest();

  await ctx.startGuest({ isParked: true, bootId: 'boot-0' });

  await ctx.readReply({
    op: 'claim',
    claim: { hostname: 'alpha', ip: '10.100.0.2', seed: new Uint8Array(32) },
  });

  const reply = await ctx.readReply({ op: 'ping' });

  expect(reply).toStrictEqual({
    ok: true,
    version: expect.toBeString(),
    uptime_ms: expect.toBeNumber(),
    boot_id: 'boot-0',
    boot_steps: [
      { name: 'claim', ms: 3 },
      { name: 'mount', ms: 40 },
      { name: 'ready', ms: 2 },
    ],
    inner: { up: true, restarts: 0 },
  });
});

test('it lists no steps of its claim after a reboot', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest({ isParked: true });

  await ctx.readReply({
    op: 'claim',
    claim: { hostname: 'alpha', ip: '10.100.0.2', seed: new Uint8Array(32) },
  });

  await guest.reboot();

  const reply = await ctx.readReply({ op: 'ping' });

  expect(reply).toHaveProperty('boot_steps', []);
});

test('it runs a service that names no user as the user of its image', async () => {
  const ctx = setupTest();
  const users: (string | null)[] = [];

  await ctx.startGuest({
    imageUser: '1050',
    exec: (run) => {
      users.push(run.user);

      return { code: 0 };
    },
  });

  await ctx.readReply({
    op: 'services.add',
    def: { name: 'web', argv: ['serve'], restart: 'never' },
  });

  expect(users).toStrictEqual(['1050']);
});

test.each([
  { imageUser: 'root', root: true },
  { imageUser: '0', root: true },
  { imageUser: '1050', root: false },
])('it lists the image user $imageUser, and a service of it as root $root', async (row) => {
  const ctx = setupTest();

  await ctx.startGuest({ imageUser: row.imageUser });
  await ctx.readReply({ op: 'services.add', def: { name: 'web', argv: ['serve'] } });

  const listed = await ctx.readReply({ op: 'services.list' });

  expect(listed).toStrictEqual({
    services: [
      {
        name: 'web',
        state: 'running',
        pid: expect.toBeNumber(),
        restarts: 0,
        root: row.root,
        def: { name: 'web', argv: ['serve'], env: [], restart: 'always', source: 'api' },
      },
    ],
    image_user: row.imageUser,
  });
});

test('it loses a service that the test removes', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();

  await ctx.readReply({ op: 'services.add', def: { name: 'web', argv: ['serve'] } });
  await guest.removeService('web');

  const listed = await ctx.readReply({ op: 'services.list' });

  expect(listed).toStrictEqual({ services: [], image_user: 'dev' });
});

test('it cuts its open connections, and takes new ones', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();
  const stream = await ctx.openSession('main');

  const before = guest.countConnections();

  guest.cutConnections();

  const events = await Array.fromAsync(stream.events());

  const after = guest.countConnections();

  const reply = await ctx.readReply({ op: 'ping' });

  expect({ before, events, after, reply }).toStrictEqual({
    before: 1,
    events: [],
    after: 0,
    reply: expect.toContainEntry(['ok', true]),
  });
});

test('it answers no connection once it is closed', async () => {
  const ctx = setupTest();

  const guest = await ctx.startGuest();

  guest.close();

  await expect(ctx.readReply({ op: 'ping' })).toReject();
});
