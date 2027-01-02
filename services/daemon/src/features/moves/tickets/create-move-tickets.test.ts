import { expect, test } from 'bun:test';
import { copyFile, open } from 'node:fs/promises';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { toImpDefinition } from '../../../core/definition/to-imp-definition';
import { listColdBoots, writeUnknownBoot } from '../../../core/state/list-cold-boots';
import { readStoredImp } from '../../../core/write-imp/read-stored-imp';
import {
  createUbuntuImage,
  createZfsUbuntuImage,
  setupMoveHosts,
} from '../../../test-utils/features/create-move-hosts';
import type { MoveHostsOptions, PeerHook } from '../../../test-utils/features/create-move-hosts';
import { NOTHING_LEFT, readMoveLeftovers } from '../../../test-utils/features/read-move-leftovers';
import { runMoveTrial } from '../../../test-utils/features/run-move-trial';
import { buildQueryGate } from '../../../test-utils/platform/build-query-gate';
import { runSql } from '../../../test-utils/platform/run-sql';
import { listGrants } from '../../../test-utils/services/list-grants';
import { buildStubZfsStorage } from '../../../test-utils/vm/build-stub-zfs-storage';
import { createXfsBackend } from '../../../vm/storage/create-xfs-backend';

async function setupTest(options: MoveHostsOptions = {}) {
  // what each host does when it sees a call or a read, which a test may set later
  const hooks: { onSourceCall?: PeerHook; onTargetCall?: PeerHook } = {};

  const hosts = await setupMoveHosts({
    ...options,
    hook: (request, forward) => hooks.onSourceCall?.(request, forward) ?? forward(request),
    targetHook: (request, forward) => hooks.onTargetCall?.(request, forward) ?? forward(request),
  });

  return {
    ...hosts,
    hooks,
    writeLetter: async (host: TestImpd, letter: string): Promise<void> => {
      const imp = await host.client.imps.get({ name: 'dev' });
      const file = await open(host.storage.resolveImpPaths(imp.id).disk, 'r+');

      try {
        await file.write(letter, 0);
      } finally {
        await file.close();
      }
    },
    readDefinition: async (host: TestImpd, id: string) => {
      const imp = await readStoredImp(host.db, id);
      const boots = await listColdBoots(host.db, id);

      invariant(imp);

      return toImpDefinition(
        imp,
        boots.map((boot) => ({
          bootID: boot.bootID,
          atMs: Date.parse(boot.at),
          cause: boot.cause,
        })),
      );
    },
    readLetter: async (host: TestImpd): Promise<string> => {
      const imp = await host.client.imps.get({ name: 'dev' });

      return Bun.file(host.storage.resolveImpPaths(imp.id).disk).slice(0, 1).text();
    },
    createStopped: async () => {
      await createUbuntuImage(hosts.source);

      const imp = await createReadyImp(hosts.source.client, { name: 'dev', image: 'ubuntu' });

      await hosts.source.client.imps.stop({ name: 'dev' });

      return imp;
    },

    // the secrets `gh` and `npm` on both hosts, each granted to `dev` on the source
    createGrants: async () => {
      for (const host of [hosts.source, hosts.target]) {
        await host.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_fixture' });
        await host.client.secrets.add({ name: 'npm', kind: 'npm', value: 'npm_fixture' });
      }

      await hosts.source.client.grants.add({ name: 'dev', secret: 'gh' });
      await hosts.source.client.grants.add({ name: 'dev', secret: 'npm' });
    },

    // loses the first answer to a call on its way, so the caller asks again, and keeps each answer
    loseFirstAnswer: (call: string) => {
      const answers: unknown[] = [];
      const asked = Promise.withResolvers<undefined>();

      const hook: PeerHook = async (request, forward) => {
        if (!request.url.endsWith(`/move/${call}`)) {
          return forward(request);
        }

        const answer = await forward(request);
        const body: unknown = await answer.clone().json();

        answers.push(body);

        if (answers.length === 1) {
          throw new Error('the connection was cut');
        }

        asked.resolve(undefined);

        return answer;
      };

      return { answers, asked: asked.promise, hook };
    },
    waitForEnd: async (ticket: string): Promise<void> => {
      await waitFor(async () => {
        const sent = await hosts.source.client.moves.status({ ticket });
        const received = await hosts.target.client.moves.status({ ticket });

        invariant(!sent.isOpen && !received.isOpen, `${sent.phase} and ${received.phase} are open`);
      });
    },
  };
}

test.each(['stopped', 'sleeping', 'running'] as const)(
  'it moves a %s imp with its checkpoints and its grants, and leaves nothing at the source',
  async (state) => {
    const trial = await runMoveTrial({ victim: 'source', state, stopAt: Number.MAX_SAFE_INTEGER });

    expect(trial).toStrictEqual({
      deaths: [null, null],
      endedAt: 'target',
      wrong: [],
    });
  },
);

test.each(['source', 'target'] as const)(
  'it gives the source its imp back when the %s gives the move up',
  async (givenUpAt) => {
    const trial = await runMoveTrial({
      victim: 'source',
      state: 'sleeping',
      givenUpAt,
      stopAt: Number.MAX_SAFE_INTEGER,
    });

    expect(trial).toStrictEqual({
      deaths: [null, null],
      endedAt: 'source',
      wrong: [],
    });
  },
);

test.each([
  ['source', '/move/check'],
  ['source', '/move/open'],
  ['target', '/move/set/index'],
  ['target', '/move/set/blob/'],
  ['target', '/move/accept'],
] as const)(
  'it leaves no grant on either host that was taken back as the %s calls %s',
  async (caller, path) => {
    const ctx = await setupTest({ isGrantsKept: true });

    await ctx.createStopped();
    await ctx.createGrants();

    let revoked = 0;

    const revokeFirst: PeerHook = async (request, forward) => {
      if (revoked === 0 && new URL(request.url).pathname.startsWith(path)) {
        revoked += 1;

        await ctx.source.client.grants.remove({ name: 'dev', secret: 'gh' });
      }

      return forward(request);
    };

    ctx.hooks[caller === 'source' ? 'onSourceCall' : 'onTargetCall'] = revokeFirst;

    const sent = await ctx.runMove('dev');

    await ctx.waitForEnd(sent.ticket);

    const kept = await listGrants(ctx.target, 'dev');
    const left = await runSql(ctx.source.db, 'SELECT * FROM grants');

    expect({ revoked, kept: kept.map((grant) => grant.secret), left }).toStrictEqual({
      revoked: 1,
      kept: ['npm'],
      left: [],
    });
  },
);

test('it brings no grant once the target stops keeping them before the hand-over, and says so', async () => {
  const ctx = await setupTest({ isGrantsKept: true });

  await ctx.createStopped();
  await ctx.createGrants();

  const own = await ctx.source.client.hosts.readKey();

  ctx.hooks.onTargetCall = async (request, forward) => {
    if (request.url.endsWith('/move/accept')) {
      await ctx.target.client.hosts.trust({
        name: 'source',
        key: own.key,
        url: 'http://100.100.0.1:7070',
        isGrantsKept: false,
      });
    }

    return forward(request);
  };

  const sent = await ctx.runMove('dev');

  await ctx.waitForEnd(sent.ticket);

  const kept = await listGrants(ctx.target, 'dev');
  const status = await ctx.source.client.moves.status({ ticket: sent.ticket });

  const why = 'this host keeps no grants of imps from that host';

  expect({ kept, left: status.left }).toStrictEqual({
    kept: [],
    left: [
      { what: 'grant gh', why },
      { what: 'grant npm', why },
    ],
  });
});

test('it frees the imp at the source when the target gives up, with the reason', async () => {
  const space = { availableBytes: 1024 ** 4 };

  const ctx = await setupTest({
    target: {
      boundaries: {
        readDiskSpace: () =>
          Promise.resolve({ usedBytes: 0, availableBytes: space.availableBytes }),
      },
    },
  });

  const created = await ctx.createStopped();

  ctx.hooks.onTargetCall = (request, forward) => {
    space.availableBytes = 0;

    return forward(request);
  };

  await expect(ctx.runMove('dev')).rejects.toMatchObject({ code: 'DISK_FULL' });

  const status = await ctx.source.client.moves.status({ id: created.id });

  await ctx.waitForEnd(status.ticket);

  const imp = await ctx.source.client.imps.start({ name: 'dev' });
  const arrived = await ctx.target.client.imps.list();

  expect({
    phase: status.phase,
    why: status.why?.code,
    state: imp.state,
    arrived,
    left: await readMoveLeftovers(ctx.source),
    leftAtTarget: await readMoveLeftovers(ctx.target),
  }).toStrictEqual({
    phase: 'aborted',
    why: 'DISK_FULL',
    state: 'running',
    arrived: [],
    left: NOTHING_LEFT,
    leftAtTarget: NOTHING_LEFT,
  });
});

test('it gives an offer up that nobody reads for 30 minutes, and frees the imp', async () => {
  const ctx = await setupTest();
  const imp = await ctx.createStopped();

  let opens = 0;

  ctx.hooks.onSourceCall = (request, forward) => {
    if (!request.url.endsWith('/move/open')) {
      return forward(request);
    }

    opens += 1;

    return Promise.reject(new Error('the connection was refused'));
  };

  const sending = ctx.runMove('dev');

  await waitFor(() => {
    expect(opens).toBeGreaterThan(0);
  });

  ctx.source.advance(31 * 60_000);

  await expect(sending).rejects.toThrow('the target did not take dev in time');

  const status = await ctx.source.client.moves.status({ id: imp.id });

  expect({
    phase: status.phase,
    why: status.why?.code,
    left: await readMoveLeftovers(ctx.source),
  }).toStrictEqual({ phase: 'aborted', why: 'TIMEOUT', left: NOTHING_LEFT });
});

test('it keeps an offer that the target reads again just as the source gives it up', async () => {
  const gate = buildQueryGate('send_tickets');
  const boundaries = { moves: { pickWaitMs: () => 5 } };

  const ctx = await setupTest({
    source: { boundaries, wrapDatabase: gate.wrap },
    target: { boundaries },
  });

  await ctx.createStopped();

  ctx.hooks.onTargetCall = () => Promise.reject(new Error('the connection was refused'));

  // the target hears of the move, and the source goes on asking because no answer reaches it
  ctx.hooks.onSourceCall = async (request, forward) => {
    const answer = await forward(request);

    if (request.url.endsWith('/move/open')) {
      throw new Error('the connection was cut');
    }

    return answer;
  };

  const move = await ctx.source.client.moves.send({ name: 'dev', to: 'target' });

  await waitFor(async () => {
    const arriving = await ctx.target.client.moves.list();

    expect(arriving).toHaveLength(1);
  });

  ctx.source.advance(31 * 60_000);
  ctx.target.advance(31 * 60_000);
  gate.arm(move.ticket);

  await gate.reached;

  const read = Promise.withResolvers<undefined>();

  ctx.hooks.onTargetCall = async (request, forward) => {
    ctx.hooks.onTargetCall = () => Promise.reject(new Error('the connection was refused'));

    const answer = await forward(request);

    read.resolve(undefined);

    return answer;
  };

  await read.promise;

  gate.release();

  const seen = await ctx.source.client.moves.status({ ticket: move.ticket });

  ctx.hooks.onTargetCall = (request, forward) => forward(request);

  await ctx.waitForEnd(move.ticket);

  const ended = await ctx.source.client.moves.status({ ticket: move.ticket });

  expect([seen.phase, ended.phase]).toStrictEqual(['offered', 'removed']);
});

test('it answers that a sleeping imp was given up while the source read its files', async () => {
  const steps = {
    onRename: () => {},
    onOpen: () => Promise.resolve(),
  };

  const ctx = await setupTest({
    isShared: true,
    source: {
      createStorage: (dataDir) => {
        const storage = createXfsBackend({
          dataDir,
          run: runCommand,
          now: Date.now,
          cloneFile: copyFile,
        });

        return {
          ...storage,
          renameArtifact: async (...args) => {
            await storage.renameArtifact(...args);

            steps.onRename();
          },
          openPart: async (...args) => {
            await steps.onOpen();

            return storage.openPart(...args);
          },
        };
      },
    },
  });

  const imp = await ctx.createStopped();

  await ctx.source.client.imps.start({ name: 'dev' });
  await ctx.source.client.imps.sleep({ name: 'dev' });

  // the first file that the source opens once it has saved the disk, before it reads the memory
  steps.onRename = () => {
    steps.onOpen = async () => {
      steps.onOpen = () => Promise.resolve();

      await ctx.source.client.moves.abort({ id: imp.id });
    };
  };

  await expect(ctx.runMove('dev')).rejects.toThrow('somebody gave the move up');

  const status = await ctx.source.client.moves.status({ id: imp.id });
  const left = await ctx.source.client.imps.get({ name: 'dev' });

  expect({
    phase: status.phase,
    why: status.why?.code,
    state: left.state,
    kept: await readMoveLeftovers(ctx.source),
  }).toStrictEqual({ phase: 'aborted', why: 'ABORTED', state: 'sleeping', kept: NOTHING_LEFT });
});

test('it ends a move under way after both hosts turn their settings off', async () => {
  const ctx = await setupTest();

  await ctx.createStopped();

  const reached = Promise.withResolvers<undefined>();

  // the target never gets its first answer to `accept`, so both hosts restart in the middle
  let isCut = true;

  ctx.hooks.onTargetCall = (request, forward) => {
    if (isCut && request.url.endsWith('/move/accept')) {
      reached.resolve(undefined);

      return Promise.reject(new Error('the connection was refused'));
    }

    return forward(request);
  };

  const sending = ctx.runMove('dev');
  const cut = expect(sending).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  await reached.promise;

  const [move] = await ctx.source.client.moves.list();

  await ctx.target.restartImpd(undefined, { env: { IMP_MOVE_SETS: 'false' } });
  await ctx.source.restartImpd(undefined, { env: { IMP_MOVE_SETS: 'false' } });

  await cut;

  isCut = false;

  invariant(move, 'the move is under way');

  await ctx.waitForEnd(move.ticket);

  const moved = await ctx.target.client.imps.get({ name: 'dev' });

  expect({ state: moved.state, left: await ctx.source.client.imps.list() }).toStrictEqual({
    state: 'stopped',
    left: [],
  });
});

test('it still knows that it handed an imp over when it starts again a year later', async () => {
  const ctx = await setupTest();

  await ctx.createStopped();

  const sent = await ctx.runMove('dev');

  await ctx.waitForEnd(sent.ticket);

  const before = await ctx.source.client.moves.status({ ticket: sent.ticket });

  ctx.source.advance(365 * 86_400_000);

  await ctx.source.restartImpd();

  const after = await ctx.source.client.moves.status({ ticket: sent.ticket });

  expect({ phase: after.phase, after }).toStrictEqual({ phase: 'removed', after: before });
});

test('it names no hand-over of a year ago as the last move of an imp', async () => {
  const ctx = await setupTest();
  const imp = await ctx.createStopped();
  const sent = await ctx.runMove('dev');

  await ctx.waitForEnd(sent.ticket);

  ctx.source.advance(365 * 86_400_000);

  await expect(ctx.source.client.moves.status({ id: imp.id })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it forgets a move that it gave up when it starts again a year later', async () => {
  const ctx = await setupTest();

  await ctx.createStopped();

  const asked = Promise.withResolvers<undefined>();

  ctx.hooks.onSourceCall = (request, forward) => {
    if (!request.url.endsWith('/move/open')) {
      return forward(request);
    }

    asked.resolve(undefined);

    return Promise.reject(new Error('the connection was refused'));
  };

  const ended = expect(ctx.runMove('dev')).rejects.toThrow('the target did not take dev in time');

  await asked.promise;

  const [move] = await ctx.source.client.moves.list();

  invariant(move, 'the move is under way');

  ctx.source.advance(31 * 60_000);

  await ended;

  ctx.source.advance(365 * 86_400_000);

  await ctx.source.restartImpd();

  await expect(ctx.source.client.moves.status({ ticket: move.ticket })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it answers the call open twice with the same answer, and brings one imp', async () => {
  const ctx = await setupTest();

  await ctx.createStopped();

  const lost = ctx.loseFirstAnswer('open');

  ctx.hooks.onSourceCall = lost.hook;

  // a source whose files are read asks no more
  ctx.hooks.onTargetCall = async (request, forward) => {
    await lost.asked;

    return forward(request);
  };

  const sent = await ctx.runMove('dev');

  await ctx.waitForEnd(sent.ticket);

  const arrived = await ctx.target.client.imps.list();

  expect({ answers: lost.answers, arrived: arrived.length }).toStrictEqual({
    answers: [{ kind: 'heard' }, { kind: 'heard' }],
    arrived: 1,
  });
});

test.each(['accept', 'done'])(
  'it answers the call %s twice with the same answer, and removes the imp once',
  async (call) => {
    const ctx = await setupTest();

    await ctx.createStopped();

    const lost = ctx.loseFirstAnswer(call);

    ctx.hooks.onTargetCall = lost.hook;

    const sent = await ctx.runMove('dev');

    await lost.asked;

    await ctx.waitForEnd(sent.ticket);

    const arrived = await ctx.target.client.imps.list();

    const [first, second] = lost.answers;

    expect({
      isSame: Bun.deepEquals(first, second),
      arrived: arrived.length,
      left: await ctx.source.client.imps.list(),
    }).toStrictEqual({ isSame: true, arrived: 1, left: [] });
  },
);

test('it gives two accepts at once the same answer, and removes the imp once', async () => {
  const ctx = await setupTest();

  await ctx.createStopped();

  const held: Request[] = [];
  const answers: unknown[] = [];

  // keeps the first accept back, and hands it on beside the second
  ctx.hooks.onTargetCall = async (request, forward) => {
    if (!request.url.endsWith('/move/accept')) {
      return forward(request);
    }

    held.push(request);

    if (held.length === 1) {
      throw new Error('the connection was cut');
    }

    const both = await Promise.all(held.map((each) => forward(each)));

    const bodies = both.map((answer): Promise<unknown> => answer.clone().json());
    const last = both.at(-1);

    answers.push(...(await Promise.all(bodies)));

    invariant(last, 'two accepts were handed on');

    return last;
  };

  const sent = await ctx.runMove('dev');

  await ctx.waitForEnd(sent.ticket);

  const arrived = await ctx.target.client.imps.list();

  const [first, second] = answers;

  expect({
    first,
    isSame: Bun.deepEquals(first, second),
    arrived: arrived.length,
    left: await ctx.source.client.imps.list(),
  }).toStrictEqual({
    first: { kind: 'moved', rights: expect.anything() },
    isSame: true,
    arrived: 1,
    left: [],
  });
});

test('it answers the call drop twice with the same answer', async () => {
  const ctx = await setupTest();

  await ctx.createStopped();

  const lost = ctx.loseFirstAnswer('drop');

  ctx.hooks.onTargetCall = async (request, forward) => {
    if (request.url.endsWith('/move/set/index')) {
      const [move] = await ctx.target.client.moves.list();

      invariant(move, 'the target takes the imp');

      await ctx.target.client.moves.abort({ ticket: move.ticket });
    }

    return lost.hook(request, forward);
  };

  await expect(ctx.runMove('dev')).rejects.toMatchObject({ code: 'ABORTED' });

  await lost.asked;

  expect(lost.answers).toStrictEqual([{ kind: 'heard' }, { kind: 'heard' }]);
});

test.each(['xfs', 'zfs'] as const)(
  'it goes on at the byte that a cut read of a file reached, between hosts on %s',
  async (backend) => {
    const createStorage = (root: string) =>
      backend === 'zfs' ? { createStorage: buildStubZfsStorage(root).createStorage } : {};

    const ctx = await setupTest({
      source: createStorage('tank/source'),
      target: createStorage('tank/target'),
    });

    await (backend === 'zfs' ? createZfsUbuntuImage(ctx.source) : createUbuntuImage(ctx.source));
    await createReadyImp(ctx.source.client, { name: 'dev', image: 'ubuntu' });

    await ctx.source.client.imps.stop({ name: 'dev' });

    const ranges: (string | null)[] = [];

    ctx.hooks.onTargetCall = async (request, forward) => {
      const answer = await forward(request);

      if (!new URL(request.url).pathname.startsWith('/move/set/blob/')) {
        return answer;
      }

      ranges.push(request.headers.get('range'));

      if (ranges.length > 1) {
        return answer;
      }

      const bytes = await answer.bytes();

      // four bytes, and then a connection that drops
      const cut = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(bytes.subarray(0, 4));
        },
        pull: (controller) => {
          controller.error(new Error('the connection dropped'));
        },
      });

      return new Response(cut, answer);
    };

    const sent = await ctx.runMove('dev');

    await ctx.waitForEnd(sent.ticket);

    const moved = await ctx.target.client.imps.get({ name: 'dev' });

    expect({ state: moved.state, ranges: ranges.slice(0, 2) }).toStrictEqual({
      state: 'stopped',
      ranges: [null, 'bytes=4-'],
    });
  },
);

test('it runs no zfs send and no zfs recv for a move between two ZFS hosts', async () => {
  const source = buildStubZfsStorage('tank/source');
  const target = buildStubZfsStorage('tank/target');

  const ctx = await setupTest({
    source: { createStorage: source.createStorage },
    target: { createStorage: target.createStorage },
  });

  await createZfsUbuntuImage(ctx.source);
  await createReadyImp(ctx.source.client, { name: 'dev', image: 'ubuntu' });

  await ctx.source.client.checkpoints.create({ name: 'dev', label: 'v1' });
  await ctx.source.client.imps.stop({ name: 'dev' });

  const sent = await ctx.runMove('dev');

  await ctx.waitForEnd(sent.ticket);

  const moved = await ctx.target.client.imps.get({ name: 'dev' });

  const commands = [...source.readPool().commands, ...target.readPool().commands];

  expect({
    state: moved.state,
    streams: commands.filter((command) => /^zfs (?:send|recv|receive) /v.test(command)),
  }).toStrictEqual({ state: 'stopped', streams: [] });
});

test.each(['xfs', 'zfs'] as const)(
  'it moves an imp there and back, with its checkpoints, between hosts on %s',
  async (backend) => {
    const createStorage = (root: string) =>
      backend === 'zfs' ? { createStorage: buildStubZfsStorage(root).createStorage } : {};

    const ctx = await setupTest({
      source: createStorage('tank/source'),
      target: createStorage('tank/target'),
    });

    await (backend === 'zfs' ? createZfsUbuntuImage(ctx.source) : createUbuntuImage(ctx.source));

    const imp = await createReadyImp(ctx.source.client, { name: 'dev', image: 'ubuntu' });

    await ctx.source.client.imps.stop({ name: 'dev' });
    await ctx.writeLetter(ctx.source, 'A');

    const first = await ctx.source.client.checkpoints.create({ name: 'dev', label: 'v1' });

    await ctx.writeLetter(ctx.source, 'B');

    const there = await ctx.runMove('dev');

    await ctx.waitForEnd(there.ticket);
    await ctx.writeLetter(ctx.target, 'C');

    const second = await ctx.target.client.checkpoints.create({ name: 'dev', label: 'v2' });

    await ctx.writeLetter(ctx.target, 'D');
    await ctx.runMoveBack('dev');

    const back = await ctx.source.client.imps.get({ name: 'dev' });
    const letter = await ctx.readLetter(ctx.source);
    const checkpoints = await ctx.source.client.checkpoints.list({ name: 'dev' });

    await ctx.source.client.checkpoints.restore({ name: 'dev', checkpoint: 'v1' });

    const restoredFirst = await ctx.readLetter(ctx.source);

    await ctx.source.client.checkpoints.restore({ name: 'dev', checkpoint: 'v2' });

    expect({
      id: back.id,
      letter,
      checkpoints: checkpoints
        .map((each) => ({ id: each.id, label: each.label }))
        .toSorted((left, right) => String(left.label).localeCompare(String(right.label))),
      restoredFirst,
      restoredSecond: await ctx.readLetter(ctx.source),
      left: await ctx.target.client.imps.list(),
    }).toStrictEqual({
      id: imp.id,
      letter: 'D',
      checkpoints: [
        { id: first.id, label: 'v1' },
        { id: second.id, label: 'v2' },
      ],
      restoredFirst: 'A',
      restoredSecond: 'C',
      left: [],
    });
  },
);

test('it carries every field of an imp, each with a value other than its default', async () => {
  const ctx = await setupTest();

  await ctx.source.createTestImage('base');

  await createUbuntuImage(ctx.source);

  const plain = await ctx.source.imps.createImp({ name: 'plain', start: false });

  const imp = await ctx.source.imps.createImp({
    name: 'maple',
    project: 'garden',
    owner: { iss: 'https://id.example', sub: 'gardener' },
    labels: { team: 'trees' },
    image: 'ubuntu',
    vcpus: 1,
    memoryMib: 512,
    maxMemoryMib: 1024,
    cpuLimit: 0.5,
    cpuWeight: 200,
    diskMib: 2,
    httpPort: 8088,
    servicePorts: { api: 9000 },
    isBackedUp: false,
    isIdentityResetPending: false,
    isDiskGrowPending: true,
    start: false,
  });

  await writeUnknownBoot(ctx.source.db, imp.id, 'boot-a', new Date(1000));
  await writeUnknownBoot(ctx.source.db, imp.id, 'boot-b', new Date(2000));

  const defaults = await ctx.readDefinition(ctx.source, plain.id);
  const sent = await ctx.readDefinition(ctx.source, imp.id);

  await ctx.runMove('garden/maple');

  const arrived = await ctx.readDefinition(ctx.target, imp.id);

  expect({
    atDefault: Object.entries(sent).filter(([field, value]) =>
      Bun.deepEquals(value, new Map(Object.entries(defaults)).get(field)),
    ),
    arrived,
  }).toStrictEqual({ atDefault: [], arrived: sent });
});

test.each([
  { label: 'early', isIdentityReset: true },
  { label: 'late', isIdentityReset: false },
])('it rolls a moved imp back to its $label checkpoint with the right identity', async (row) => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.source.imps.createImp({
    name: 'birch',
    image: 'ubuntu',
    isIdentityResetPending: true,
    start: false,
  });

  await ctx.source.client.checkpoints.create({ name: 'birch', label: 'early' });
  await ctx.source.client.imps.start({ name: 'birch' });
  await ctx.source.client.imps.stop({ name: 'birch' });
  await ctx.source.client.checkpoints.create({ name: 'birch', label: 'late' });
  await ctx.runMove('birch');
  await ctx.target.client.checkpoints.restore({ name: 'birch', checkpoint: row.label });
  await ctx.target.client.imps.start({ name: 'birch' });

  expect(ctx.target.fake.boots.at(-1)?.isIdentityReset).toBe(row.isIdentityReset);
});

// A lost SQLite worker ends impd before anything hears of the commit, as the tests of
// openHostDatabase show. These kills do the same.
test.each([
  { victim: 'source', commit: 'offer', phase: 'offered', moment: 'after' },
  { victim: 'source', commit: 'hand-over', phase: 'moved', moment: 'before' },
  { victim: 'source', commit: 'hand-over', phase: 'moved', moment: 'after' },
  { victim: 'target', commit: 'activation', phase: 'here', moment: 'before' },
  { victim: 'target', commit: 'activation', phase: 'here', moment: 'after' },
] as const)(
  'it ends with one usable imp when the $victim loses its database worker just $moment the $commit commit',
  async (row) => {
    const trial = await runMoveTrial({
      victim: row.victim,
      state: 'sleeping',
      stopAt: (point, writes) =>
        point.kind === 'commit' &&
        point.moment === row.moment &&
        writes.some(
          (write) => write.sql.includes('_tickets"') && write.parameters.includes(row.phase),
        ),
    });

    expect(trial).toStrictEqual({
      deaths: [`${row.moment} commit`, null],
      endedAt: 'target',
      wrong: [],
    });
  },
);

test('it wakes and restores a sleeping imp on the first restart after committing its arrival', async () => {
  const trial = await runMoveTrial({
    victim: 'target',
    state: 'sleeping',
    stopAt: (point, writes) =>
      point.kind === 'commit' &&
      point.moment === 'after' &&
      writes.some((write) => write.sql.includes('"imps"')) &&
      writes.some(
        (write) => write.sql.includes('"receive_tickets"') && write.parameters.includes('fetching'),
      ),
  });

  expect(trial).toStrictEqual({ deaths: ['after commit', null], endedAt: 'target', wrong: [] });
});

test('it moves a sleeping imp into another slot, and wakes it there on its memory', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.target);

  const other = await createReadyImp(ctx.target.client, { name: 'other', image: 'ubuntu' });

  await createUbuntuImage(ctx.source);

  const imp = await createReadyImp(ctx.source.client, { name: 'dev', image: 'ubuntu' });

  await ctx.source.client.imps.sleep({ name: 'dev' });

  const bootsBefore = await listColdBoots(ctx.source.db, imp.id);

  await ctx.runMove('dev');

  const woken = await ctx.target.client.imps.wake({ name: 'dev' });
  const boots = await listColdBoots(ctx.target.db, imp.id);

  expect({
    isSameSlotTaken: imp.slot === other.slot,
    isSlotKept: woken.slot === imp.slot,
    state: woken.state,
    boots,
  }).toStrictEqual({
    isSameSlotTaken: true,
    isSlotKept: false,
    state: 'running',
    boots: bootsBefore,
  });
});

test.each([
  { action: 'stop', needed: [] },
  { action: 'sleep', needed: ['sleep'] },
] as const)(
  "it keeps no file that the arrived imp doesn't need, once the checkpoint that it had before its $action is deleted",
  async (row) => {
    const ctx = await setupTest({ isShared: true });

    await createUbuntuImage(ctx.source);
    await createReadyImp(ctx.source.client, { name: 'dev', image: 'ubuntu' });

    await ctx.source.client.checkpoints.create({ name: 'dev', label: 'one' });
    await ctx.source.client.imps[row.action]({ name: 'dev' });

    const sent = await ctx.runMove('dev');

    await ctx.waitForEnd(sent.ticket);
    await ctx.target.client.checkpoints.remove({ name: 'dev', checkpoint: 'one' });

    await waitFor(async () => {
      // the host looks for files that nothing holds once in a while
      ctx.target.advance(60_000);

      const artifacts = await runSql(ctx.target.db, 'SELECT kind FROM artifacts');
      const stored = await ctx.target.storage.readArtifactKeys('');
      const left = await readMoveLeftovers(ctx.target);

      expect({ artifacts, files: stored.length, left }).toStrictEqual({
        artifacts: row.needed.map((kind) => ({ kind })),
        files: row.needed.length,
        left: NOTHING_LEFT,
      });
    });
  },
);
