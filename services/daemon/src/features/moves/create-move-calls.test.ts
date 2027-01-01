import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { waitForMove } from '@impz/client/internal';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { Procedure, call as callProcedure } from '@orpc/server';
import { isRecord, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { listColdBoots } from '../../core/state/list-cold-boots';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { removeTokenRecord } from '../../services/access/storage/list-token-records';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/features/create-move-hosts';
import type { MoveHostsOptions } from '../../test-utils/features/create-move-hosts';
import { NOTHING_LEFT, readMoveLeftovers } from '../../test-utils/features/read-move-leftovers';
import { seedServicePort } from '../../test-utils/platform/seed-service-port';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { buildRemovedAfterAccessPrincipal } from '../../test-utils/services/build-removed-after-access-principal';

// two hosts, with the running imp `dev` on the source
async function setupTest(options: MoveHostsOptions = {}) {
  const held = { call: '', reached: Promise.withResolvers<undefined>() };

  const hosts = await setupMoveHosts({
    ...options,
    targetHook: (request, forward) => {
      if (new URL(request.url).pathname !== held.call) {
        return forward(request);
      }

      held.reached.resolve(undefined);

      return new Promise<Response>(() => {});
    },
  });

  const client = hosts.source.client;

  await createUbuntuImage(hosts.source);

  const imp = await createReadyImp(client, { name: 'dev', image: 'ubuntu' });

  return {
    ...hosts,
    client,
    id: imp.id,

    // what a refused move leaves as it was
    readSource: async () => {
      const found = await client.imps.get({ name: 'dev' });

      return {
        state: found.state,
        moves: await client.moves.list(),
        kept: await readMoveLeftovers(hosts.source),
      };
    },
    countColdBoots: async () => {
      const boots = await listColdBoots(hosts.source.db, imp.id);

      return boots.length;
    },

    // a client that may do `scope` on the imp `on`
    createClient: async (scope: 'manage' | 'read', on: string) => {
      const made = await client.tokens.create({ name: `a-${scope}`, scope, imps: [on] });

      return hosts.source.buildClient(made.secret);
    },

    // moves `dev` until the target makes `call`, which the source never answers
    holdMove: async (call: '/move/accept' | '/move/done', by = client): Promise<string> => {
      held.call = call;

      const sent = await by.moves.send({ name: 'dev', to: 'target', stop: true });

      await held.reached.promise;

      return sent.ticket;
    },
  };
}

test.each([
  {
    why: 'this host has moves off',
    code: 'PRECONDITION_FAILED',
    options: { source: { env: { IMP_MOVE_SETS: 'false' } } },
  },
  {
    why: 'the target has moves off',
    code: 'PRECONDITION_FAILED',
    options: { target: { env: { IMP_MOVE_SETS: 'false' } } },
  },
  {
    why: 'the target does not answer',
    code: 'PEER_UNREACHABLE',
    options: { hook: () => Promise.reject(new TypeError('connection refused')) },
  },
  {
    why: 'the target has no room',
    code: 'DISK_FULL',
    options: {
      target: {
        boundaries: {
          readDiskSpace: () => Promise.resolve({ usedBytes: 1024, availableBytes: 0 }),
        },
      },
    },
  },
] satisfies { why: string; code: string; options: MoveHostsOptions }[])(
  'it refuses a move with --stop while $why, and leaves the imp running',
  async (row) => {
    const ctx = await setupTest(row.options);

    await expect(ctx.runMove('dev', true)).rejects.toMatchObject({ code: row.code });

    const left = await ctx.readSource();

    expect(left).toStrictEqual({ state: 'running', moves: [], kept: NOTHING_LEFT });
  },
);

test.each(['dev', 'api--dev'])(
  'it keeps an imp on its host when the target serves its API at the label %s',
  async (label) => {
    const ctx = await setupTest({
      target: {
        env: {
          IMP_DOMAIN: 'imp.test',
          IMP_API_HOST: `${label}.imp.test`,
          IMP_DNS_PROVIDER: 'challtestsrv',
          IMP_DNS_API_URL: 'http://127.0.0.1:1',
          IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
          IMP_E2E: '1',
        },
      },
    });

    await seedServicePort(ctx.source.db, ctx.id, { service: 'api', port: 8080 });

    await expect(ctx.runMove('dev', true)).rejects.toMatchObject({
      message: expect.stringContaining(`${label}.imp.test serves impd's API`),
    });

    const left = await ctx.readSource();

    expect(left).toStrictEqual({ state: 'running', moves: [], kept: NOTHING_LEFT });
  },
);

test.each([false, true])(
  'it leaves a sleeping imp its memory when the target has no room, with stop %p',
  async (stop) => {
    const ctx = await setupTest({
      isShared: true,
      target: {
        boundaries: {
          readDiskSpace: () => Promise.resolve({ usedBytes: 1024, availableBytes: 0 }),
        },
      },
    });

    await ctx.client.imps.sleep({ name: 'dev' });

    const boots = await ctx.countColdBoots();

    await expect(ctx.runMove('dev', stop)).rejects.toMatchObject({ code: 'DISK_FULL' });

    const left = await ctx.readSource();

    await ctx.client.imps.wake({ name: 'dev' });

    const bootsLater = await ctx.countColdBoots();

    expect({ left, bootsMore: bootsLater - boots }).toStrictEqual({
      left: { state: 'sleeping', moves: [], kept: NOTHING_LEFT },
      bootsMore: 0,
    });
  },
);

test('it refuses a move to a host that this one does not trust', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.moves.send({ name: 'dev', to: 'elsewhere' })).rejects.toMatchObject({
    code: 'UNTRUSTED_HOST',
  });
});

test('it names missing trust when a host that does not trust this one answers unsigned', async () => {
  const ctx = await setupTest();

  await ctx.target.client.hosts.untrust({ name: 'source' });

  await expect(ctx.runMove('dev')).rejects.toMatchObject({
    code: 'PEER_UNREACHABLE',
    message: expect.stringContaining('trusts this host'),
  });
});

test('it answers UNTRUSTED_HOST when the target signs that it refuses the call of this host', async () => {
  const delays: { advance: ((delayMs: number) => unknown) | null } = { advance: null };

  const ctx = await setupTest({
    hook: (request, forward) => {
      // a signed call counts for 60 s
      delays.advance?.(90_000);

      return forward(request);
    },
  });

  delays.advance = ctx.target.advance;

  await expect(ctx.runMove('dev')).rejects.toMatchObject({ code: 'UNTRUSTED_HOST' });
});

test('it refuses a move to a host that was trusted without a URL', async () => {
  const ctx = await setupTest();
  const own = await ctx.target.client.hosts.readKey();

  await ctx.client.hosts.untrust({ name: 'target' });
  await ctx.client.hosts.trust({ name: 'target', key: own.key });

  await expect(ctx.runMove('dev')).rejects.toMatchObject({ code: 'PEER_UNREACHABLE' });
});

test('it refuses a move to a host that has an imp of that name, and leaves both running', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.target);

  const other = await createReadyImp(ctx.target.client, { name: 'dev', image: 'ubuntu' });

  await expect(ctx.runMove('dev', true)).rejects.toMatchObject({ code: 'CONFLICT' });

  const source = await ctx.readSource();
  const target = await ctx.target.client.imps.get({ name: 'dev' });

  expect({ source, target }).toMatchObject({
    source: { state: 'running', moves: [], kept: NOTHING_LEFT },
    target: { id: other.id, state: 'running' },
  });
});

test('it moves a sleeping imp cold with --stop', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev', true);

  const arrived = await ctx.target.client.imps.get({ name: 'dev' });

  expect({ id: arrived.id, state: arrived.state }).toStrictEqual({ id: ctx.id, state: 'stopped' });
});

test('it refuses a sleeping imp that the target cannot wake, with the reason, and leaves it asleep', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.sleep({ name: 'dev' });

  await expect(ctx.runMove('dev')).rejects.toMatchObject({
    code: 'COLD',
    message: expect.stringContaining('the target takes no memory'),
  });

  const left = await ctx.readSource();

  expect(left).toMatchObject({ state: 'sleeping', kept: NOTHING_LEFT });
});

test('it refuses a sleeping imp on a private network, and moves it with --stop without the network', async () => {
  const ctx = await setupTest({ isShared: true });

  await ctx.client.networks.create({ name: 'lab' });
  await ctx.client.networks.join({ network: 'lab', name: 'dev' });
  await ctx.client.imps.sleep({ name: 'dev' });

  await expect(ctx.runMove('dev')).rejects.toMatchObject({ code: 'ON_NETWORK' });

  const left = await ctx.readSource();
  const sent = await ctx.runMove('dev', true);
  const move = await ctx.client.moves.status({ ticket: sent.ticket });

  expect({ left, behind: move.left }).toStrictEqual({
    left: { state: 'sleeping', moves: [], kept: NOTHING_LEFT },
    behind: [{ what: 'private network lab', why: 'a private network belongs to one host' }],
  });
});

test('it refuses a sleeping imp that joins a private network between the check and the claim', async () => {
  const joins: { join: (() => Promise<unknown>) | null } = { join: null };

  const ctx = await setupTest({
    isShared: true,
    source: {
      boundaries: {
        moves: {
          // the last fact of the memory that the source reads before it claims the imp
          readNetnsTapMac: async () => {
            await joins.join?.();

            // the gateway that every guest in a namespace has
            return '06:00:0a:00:00:01';
          },
        },
      },
    },
  });

  await ctx.client.networks.create({ name: 'lab' });
  await ctx.client.imps.sleep({ name: 'dev' });

  joins.join = () => ctx.client.networks.join({ network: 'lab', name: 'dev' });

  await expect(ctx.runMove('dev')).rejects.toMatchObject({ code: 'ON_NETWORK' });

  const left = await ctx.readSource();

  expect(left).toStrictEqual({ state: 'sleeping', moves: [], kept: NOTHING_LEFT });
});

test('it refuses a fork that has not woken since it was made', async () => {
  const ctx = await setupTest({ isShared: true });

  // an agent that can take the identity of a fork, which the imp has from its next start
  ctx.source.fake.agent.version = '0.22.0';

  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.client.imps.start({ name: 'dev' });
  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  await expect(ctx.runMove('copy')).rejects.toMatchObject({ code: 'NEVER_WOKEN' });
});

test('it carries the project, the labels and the policy of an imp', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.update({ name: 'dev', project: 'garden', labels: { tier: 'green' } });
  await ctx.client.imps.setPolicy({ name: 'garden/dev', policy: { mode: 'none' } });
  await ctx.runMove('garden/dev', true);

  const imp = await ctx.target.client.imps.get({ name: 'garden/dev' });
  const policy = await ctx.target.client.imps.policy({ name: 'garden/dev' });

  expect({ imp, policy }).toMatchObject({
    imp: { project: 'garden', labels: { tier: 'green' } },
    policy: { mode: 'none' },
  });
});

test('it brings more checkpoints than the budget allows along in a move', async () => {
  const ctx = await setupTest({ target: { env: { IMP_CHECKPOINT_MAX_COUNT: '1' } } });

  await ctx.client.checkpoints.create({ name: 'dev', label: 'first' });
  await ctx.client.checkpoints.create({ name: 'dev', label: 'second' });
  await ctx.runMove('dev', true);

  const arrived = await ctx.target.client.checkpoints.list({ name: 'dev' });

  await expect(ctx.target.client.checkpoints.create({ name: 'dev' })).rejects.toMatchObject({
    code: 'CHECKPOINT_BUDGET_EXCEEDED',
  });

  expect(arrived.map((checkpoint) => checkpoint.label)).toIncludeSameMembers(['first', 'second']);
});

test('it refuses to send for a credential that was removed after the access check, and leaves the imp running', async () => {
  const removals: { remove: (() => Promise<unknown>) | null } = { remove: null };

  const ctx = await setupTest({
    hook: async (request, forward) => {
      await removals.remove?.();

      return forward(request);
    },
  });

  const sender = await ctx.createClient('manage', 'dev');

  removals.remove = () => ctx.client.tokens.remove({ name: 'a-manage' });

  await expect(sender.moves.send({ name: 'dev', to: 'target', stop: true })).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });

  const left = await ctx.readSource();

  expect(left).toStrictEqual({ state: 'running', moves: [], kept: NOTHING_LEFT });
});

test('it refuses a second move, a start and a removal of an imp that moves', async () => {
  const ctx = await setupTest();

  await ctx.holdMove('/move/accept');

  const refused = await Promise.all([
    toSettledResult(ctx.runMove('dev')),
    toSettledResult(ctx.client.imps.start({ name: 'dev' })),
    toSettledResult(ctx.client.imps.remove({ name: 'dev' })),
  ]);

  expect(refused).toMatchObject([
    { reason: { code: 'MOVING' } },
    { reason: { code: 'MOVING' } },
    { reason: { code: 'MOVING' } },
  ]);
});

test('it answers the status of a hidden imp to whoever sent it, and NOT_FOUND to a stranger', async () => {
  const ctx = await setupTest();
  const sender = await ctx.createClient('manage', 'dev');
  const stranger = await ctx.createClient('read', 'other');
  const ticket = await ctx.holdMove('/move/done', sender);
  const imps = await ctx.client.imps.list();
  const shown = await sender.moves.status({ id: ctx.id });

  await expect(stranger.moves.status({ ticket })).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect({ imps, shown }).toStrictEqual({
    imps: [],
    shown: {
      ticket,
      side: 'source',
      peer: 'target',
      imp: { id: ctx.id, name: 'dev', project: null },
      phase: 'moved',
      isOpen: true,
      why: null,
      left: [],
      changedAtMs: expect.any(Number),
    },
  });
});

test('it shows an open move on the imp in a snapshot, an event and imps.get alike', async () => {
  const ctx = await setupTest();
  const before = await ctx.client.events.snapshot();

  await ctx.holdMove('/move/accept');

  const shown = await ctx.client.imps.get({ name: 'dev' });
  const snapshot = await ctx.client.events.snapshot();
  const page = await ctx.client.events.list(before.position);

  const last = page.events.findLast((event) => event.ev === 'ImpChanged');

  expect({
    shown: shown.move,
    snapshot: snapshot.imps.map((imp) => imp.move),
    event: last?.imp.move,
  }).toStrictEqual({ shown: 'sending', snapshot: ['sending'], event: 'sending' });
});

test('it lists an open move only to a caller that may read its imp', async () => {
  const ctx = await setupTest();
  const reader = await ctx.createClient('read', 'dev');
  const stranger = await ctx.createClient('manage', 'other');
  const ticket = await ctx.holdMove('/move/accept');
  const toReader = await reader.moves.list();
  const toStranger = await stranger.moves.list();

  expect({ toReader, toStranger }).toMatchObject({
    toReader: [{ ticket, isOpen: true }],
    toStranger: [],
  });
});

test('it lets a reader of the imp see its move, and not give it up', async () => {
  const ctx = await setupTest();
  const reader = await ctx.createClient('read', 'dev');
  const ticket = await ctx.holdMove('/move/accept');

  await expect(reader.moves.abort({ ticket })).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const seen = await reader.moves.status({ id: ctx.id });

  expect(seen).toMatchObject({ ticket, phase: 'offered' });
});

test('it lets a manager of the imp give its move up at the source, and frees the imp', async () => {
  const ctx = await setupTest();
  const manager = await ctx.createClient('manage', 'dev');
  const ticket = await ctx.holdMove('/move/accept');
  const ended = await manager.moves.abort({ ticket });
  const imp = await manager.imps.start({ name: 'dev' });

  expect({ ended, state: imp.state }).toMatchObject({
    ended: { ticket, phase: 'aborted', isOpen: false },
    state: 'running',
  });
});

test('it refuses to give a move up for a credential that was removed after the access check', async () => {
  const ctx = await setupTest();
  const ticket = await ctx.holdMove('/move/accept');

  await ctx.client.tokens.create({ name: 'manager', scope: 'manage' });

  const token = await ctx.source.db
    .selectFrom('tokens')
    .select('id')
    .where('name', '=', 'manager')
    .executeTakeFirstOrThrow();

  const storage = await openStandaloneAccessTables(ctx.source.db);

  const removed = buildRemovedAfterAccessPrincipal(
    buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] }),
    () => removeTokenRecord(storage, token.id),
    { afterReads: 1 },
  );

  const moves = new Map<string, unknown>(Object.entries(ctx.source.impd.api.router)).get('moves');

  const procedure = isRecord(moves) ? moves['abort'] : undefined;

  invariant(procedure instanceof Procedure, 'moves.abort is no procedure');

  const aborting = callProcedure(
    procedure,
    { ticket },
    { context: { principal: removed, ends: null }, path: ['moves', 'abort'] },
  );

  await expect(aborting).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const kept = await ctx.client.moves.list();

  expect(kept).toMatchObject([
    { ticket, imp: { id: ctx.id, name: 'dev' }, phase: 'offered', isOpen: true },
  ]);
});

test('it refuses to give up a move that has handed its imp over', async () => {
  const ctx = await setupTest();
  const ticket = await ctx.holdMove('/move/done');

  await expect(ctx.client.moves.abort({ ticket })).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'move', name: ticket },
  });
});

test('it warns of a move that has waited 10 minutes for the other host, and names no imp', async () => {
  const ctx = await setupTest();

  await ctx.holdMove('/move/done');

  const before = await ctx.client.system.info();

  // impd counts the moves that wait as it starts, and every few seconds after that
  ctx.source.advance(11 * 60_000);

  await ctx.source.restartImpd();

  const after = await ctx.source.client.system.info();

  expect({ before: before.warnings ?? [], after: after.warnings }).toStrictEqual({
    before: [],
    after: [
      {
        code: 'MOVE_WAITS',
        message:
          '1 move(s) wait for another host to answer: moves.list names them. Bring that host back, or trust it again',
      },
    ],
  });
});

test('it answers NOT_FOUND for a move that never was', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.moves.status({ ticket: randomUUID() })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it answers a status with the phase of the move once its whole wait is over', async () => {
  const ctx = await setupTest();
  const ticket = await ctx.holdMove('/move/accept');

  const before = ctx.source.now();
  const settled = { isDone: false };

  const waitForAnswer = async () => {
    const answer = await ctx.client.moves.status({ ticket, waitSeconds: 60 });

    settled.isDone = true;

    return answer;
  };

  const waiting = waitForAnswer();

  await waitFor(() => {
    ctx.source.advance(10_000);

    expect(settled.isDone).toBeTrue();
  });

  const seen = await waiting;

  expect([seen.ticket, seen.phase, seen.isOpen]).toStrictEqual([ticket, 'offered', true]);
  expect(ctx.source.now() - before).toBeGreaterThanOrEqual(60_000);
});

test('it answers a send with its ticket before the target has the imp', async () => {
  const opening = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    hook: async (request, forward) => {
      if (new URL(request.url).pathname === '/move/open') {
        await opening.promise;
      }

      return forward(request);
    },
  });

  const sent = await ctx.client.moves.send({ name: 'dev', to: 'target', stop: true });
  const shown = await ctx.client.moves.status({ ticket: sent.ticket });

  opening.resolve(undefined);

  const ended = await waitForMove(ctx.client, sent.ticket);
  const arrived = await ctx.target.client.imps.get({ name: 'dev' });

  const ticket = {
    ticket: sent.ticket,
    side: 'source',
    peer: 'target',
    imp: { id: ctx.id, name: 'dev', project: null },
    why: null,
    left: [],
    changedAtMs: expect.any(Number),
  } as const;

  expect({ shown, ended, arrived: arrived.id }).toStrictEqual({
    shown: { ...ticket, phase: expect.toBeOneOf(['preparing', 'offered']), isOpen: true },
    ended: { ...ticket, phase: 'removed', isOpen: false },
    arrived: ctx.id,
  });
});

test('it frees the imp, and says why in the ticket, when the target refuses it after the send has answered', async () => {
  const space = { usedBytes: 1024, availableBytes: 2 ** 40 };

  const ctx = await setupTest({
    target: { boundaries: { readDiskSpace: () => Promise.resolve({ ...space }) } },
    hook: (request, forward) => {
      // the target fills up once it has said that it would take the imp
      if (new URL(request.url).pathname === '/move/open') {
        space.availableBytes = 0;
      }

      return forward(request);
    },
  });

  const sent = await ctx.client.moves.send({ name: 'dev', to: 'target', stop: true });
  const ended = await waitForMove(ctx.client, sent.ticket);
  const left = await ctx.readSource();

  expect({ ended: [ended.phase, ended.isOpen, ended.why?.code], left }).toStrictEqual({
    ended: ['aborted', false, 'DISK_FULL'],
    left: { state: 'stopped', moves: [], kept: NOTHING_LEFT },
  });
});
