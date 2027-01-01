import { expect, onTestFinished, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import {
  STUB_SOURCE_PEER,
  STUB_SOURCE_URL,
  STUB_TARGET_URL,
  createStubMoveSource,
} from '../test-utils/imp-ops/create-stub-move-source';
import type { StubMoveSource } from '../test-utils/imp-ops/create-stub-move-source';
import { NOTHING_LEFT, readMoveLeftovers } from '../test-utils/imp-ops/read-move-leftovers';
import { runSql } from '../test-utils/platform/run-sql';
import { seedImp } from '../test-utils/platform/seed-imp';
import { listGrants } from '../test-utils/secrets/list-grants';
import { runArtifactRetention } from '../test-utils/vm/run-artifact-retention';
import { buildSystemDrivePath, buildSystemDrivesDir } from '../vm/storage/build-imp-paths';

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const sources: StubMoveSource[] = [];

  const target = await startTestImpd(stack, {
    ...options,
    env: { IMP_PEER_URL: STUB_TARGET_URL, ...options.env },
    boundaries: {
      ...options.boundaries,
      moves: {
        pickWaitMs: () => 5,

        // each source answers for its own ticket
        fetch: (request) => {
          const ticket = request.headers.get('imp-move-ticket');
          const source = sources.find((each) => each.ticket === ticket);

          invariant(source, `no source has the ticket ${String(ticket)}`);

          return source.respond(request);
        },
      },
    },
  });

  const send = async (request: Request) => {
    invariant(target.moves, 'the target takes moves');

    const response = await target.moves.respond(request, STUB_SOURCE_PEER);
    const body: unknown = await response.json();

    return { status: response.status, body };
  };

  return {
    target,
    send,
    createSource: async (input: Partial<Parameters<typeof createStubMoveSource>[1]> = {}) => {
      const source = await createStubMoveSource(stack, { memory: null, ...input });

      sources.push(source);

      return source;
    },
    trust: (source: StubMoveSource, isGrantsKept = false) =>
      target.client.hosts.trust({
        name: 'source',
        key: source.key,
        url: STUB_SOURCE_URL,
        isGrantsKept,
      }),
    waitForPhase: (phase: string) =>
      waitFor(async () => {
        const rows = await runSql(target.db, 'SELECT phase FROM receive_tickets');

        expect(rows).toStrictEqual([{ phase }]);
      }),
  };
}

test('it answers a check with what the source compares, and makes no ticket', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  await ctx.trust(source);

  const answer = await ctx.send(source.buildCheck());
  const tickets = await runSql(ctx.target.db, 'SELECT id FROM receive_tickets');

  expect({ answer, tickets }).toMatchObject({
    answer: {
      status: 200,
      body: { facts: { arch: ctx.target.config.guestArch, takesMemory: false } },
    },
    tickets: [],
  });
});

test('it refuses a check when it takes no moves', async () => {
  const ctx = await setupTest({ env: { IMP_MOVE_SETS: 'false' } });
  const source = await ctx.createSource();

  await ctx.trust(source);

  const answer = await ctx.send(source.buildCheck());

  expect(answer.body).toMatchObject({ kind: 'refused', code: 'PRECONDITION_FAILED' });
});

test('it refuses a check from a host that it trusts without a URL', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  await ctx.target.client.hosts.trust({ name: 'source', key: source.key });

  const answer = await ctx.send(source.buildCheck());

  expect(answer.body).toMatchObject({ kind: 'refused', code: 'PEER_UNREACHABLE' });
});

test('it refuses an imp whose name another imp has here', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  await ctx.trust(source);

  await seedImp(ctx.target, { name: 'dev' });

  const answers = [await ctx.send(source.buildCheck()), await ctx.send(source.buildOpen())];

  expect(answers.map((answer) => answer.body)).toMatchObject([
    { kind: 'refused', code: 'CONFLICT' },
    { kind: 'refused', code: 'CONFLICT' },
  ]);
});

test('it refuses an imp that it has no room for', async () => {
  const ctx = await setupTest({
    boundaries: { readDiskSpace: () => Promise.resolve({ usedBytes: 1000, availableBytes: 0 }) },
  });

  const source = await ctx.createSource();

  await ctx.trust(source);

  const answer = await ctx.send(source.buildCheck());

  expect(answer.body).toMatchObject({ kind: 'refused', code: 'DISK_FULL' });
});

test('it refuses a call that it took before', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  await ctx.trust(source);

  const call = source.buildCheck();

  await ctx.send(call.clone());

  const answer = await ctx.send(call);

  expect(answer).toMatchObject({ body: { kind: 'refused', code: 'REPLAYED' } });
});

test('it refuses a peer whose trust ended after its call began', async () => {
  const room = { onRead: () => Promise.resolve() };

  const ctx = await setupTest({
    boundaries: {
      readDiskSpace: async () => {
        await room.onRead();

        return { usedBytes: 1000, availableBytes: 1024 ** 4 };
      },
    },
  });

  const source = await ctx.createSource();

  await ctx.trust(source);

  room.onRead = async () => {
    room.onRead = () => Promise.resolve();

    await ctx.target.client.hosts.untrust({ name: 'source' });
  };

  const answer = await ctx.send(source.buildOpen());
  const tickets = await runSql(ctx.target.db, 'SELECT id FROM receive_tickets');

  expect({ answer, tickets }).toMatchObject({
    answer: { body: { kind: 'refused', code: 'UNAUTHORIZED' } },
    tickets: [],
  });
});

test.each([
  { row: '90 s old', aheadMs: 90_000, status: 401 },
  { row: '50 s old', aheadMs: 50_000, status: 200 },
  { row: '30 s ahead', aheadMs: -30_000, status: 401 },
])('it answers $status for a call signed $row', async (row) => {
  // the source signs by the real clock, and this host's clock differs from it
  const ctx = await setupTest({ frozenClockMs: Date.now() + row.aheadMs });
  const source = await ctx.createSource();

  await ctx.trust(source);

  const answer = await ctx.send(source.buildCheck());

  expect(answer.status).toBe(row.status);
});

test('it refuses an imp that it has already under another name', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();
  const imp = await seedImp(ctx.target, { name: 'other' });

  await ctx.trust(source);

  const wanted = { name: 'dev', project: null, servicePorts: {} };

  const answer = await ctx.send(
    source.buildCall('open', { ticket: source.ticket, impID: imp.id, wanted, bytes: 1 }),
  );

  expect(answer.body).toMatchObject({ kind: 'refused', code: 'CONFLICT' });
});

test('it refuses a ninth imp from one host while eight are on their way', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  await ctx.trust(source);

  const answers = await Promise.all(
    Array.from({ length: 9 }, (_, index) =>
      ctx.send(
        source.buildCall('open', {
          ticket: randomUUID(),
          impID: randomUUID(),
          wanted: { name: `dev-${index}`, project: null, servicePorts: {} },
          bytes: 1,
        }),
      ),
    ),
  );

  const refused = answers.filter((answer) => answer.status !== 200);

  expect(refused).toMatchObject([{ body: { kind: 'refused', code: 'TOO_MANY_MOVES' } }]);
});

test('it answers a second open of one ticket as it did the first, and takes one imp', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  await ctx.trust(source);

  const answers = [await ctx.send(source.buildOpen()), await ctx.send(source.buildOpen())];

  await ctx.waitForPhase('done');

  const last = await ctx.send(source.buildOpen());
  const imps = await ctx.target.client.imps.list({});

  expect({ answers: [...answers, last], imps: imps.map((imp) => imp.id) }).toStrictEqual({
    answers: Array.from({ length: 3 }, () => ({ status: 200, body: { kind: 'heard' } })),
    imps: [source.impID],
  });
});

test('it refuses an open of a ticket that another host has', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();
  const other = await ctx.createSource();

  await ctx.trust(source);
  await ctx.target.client.hosts.trust({ name: 'other', key: other.key, url: STUB_SOURCE_URL });
  await ctx.send(source.buildOpen());

  const ticket = source.ticket;
  const wanted = { name: 'dev', project: null, servicePorts: {} };

  const answer = await ctx.send(
    other.buildCall('open', { ticket, impID: source.impID, wanted, bytes: 1 }),
  );

  expect(answer.body).toMatchObject({ kind: 'refused', code: 'CONFLICT' });
});

test('it drops the grants of an imp from a host that it keeps none of, and tells that host', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource({ grants: ['gh'] });

  await ctx.target.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_fixture' });
  await ctx.trust(source);
  await ctx.send(source.buildOpen());
  await ctx.waitForPhase('done');

  const grants = await listGrants(ctx.target, 'dev');

  expect({ grants, left: source.state.left }).toStrictEqual({
    grants: [],
    left: [{ what: 'grant gh', why: 'this host keeps no grants of imps from that host' }],
  });
});

test('it tells the source of each grant whose secret this host lacks', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource({ grants: ['gh'] });

  await ctx.trust(source, true);
  await ctx.send(source.buildOpen());
  await ctx.waitForPhase('done');

  expect(source.state.left).toMatchObject([{ what: 'grant gh' }]);
});

test('it leaves no grant at the target that was revoked after the export', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource({ grants: ['gh', 'npm'] });

  await ctx.target.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_fixture' });
  await ctx.target.client.secrets.add({ name: 'npm', kind: 'npm', value: 'npm_fixture' });
  await ctx.trust(source, true);

  source.state.grants = ['npm'];

  await ctx.send(source.buildOpen());
  await ctx.waitForPhase('done');

  const grants = await listGrants(ctx.target, 'dev');

  expect(grants.map((grant) => grant.secret)).toStrictEqual(['npm']);
});

test('it hides the imp until the source hands it over', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  const asked = Promise.withResolvers<void>();
  const decided = Promise.withResolvers<void>();

  source.hooks.beforeAccept = async () => {
    asked.resolve();

    await decided.promise;
  };

  await ctx.trust(source);
  await ctx.send(source.buildOpen());

  await asked.promise;

  const before = await ctx.target.client.imps.list({});

  const started = ctx.target.client.imps.start({ name: 'dev' });

  await expect(started).rejects.toThrow(/is moving between hosts/u);

  decided.resolve();

  await ctx.waitForPhase('done');

  const after = await ctx.target.client.imps.list({});

  expect([before.length, after.length]).toStrictEqual([0, 1]);
});

test('it brings nothing over once trust in the source ends, and keeps no part of the imp', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  const asked = Promise.withResolvers<void>();

  // the source sends no byte until the target ends the read
  source.hooks.beforeBlob = async (signal) => {
    asked.resolve();

    await once(signal, 'abort');

    signal.throwIfAborted();
  };

  await ctx.trust(source);
  await ctx.send(source.buildOpen());

  await asked.promise;

  await ctx.target.client.hosts.untrust({ name: 'source' });
  await ctx.waitForPhase('dropping');

  const holds = await runSql(
    ctx.target.db,
    "SELECT holder FROM artifact_holders WHERE holder LIKE 'set:ticket/%'",
  );

  const imps = await ctx.target.client.imps.list({});

  expect({ holds, imps }).toStrictEqual({ holds: [], imps: [] });
});

test('it gives an imp up when trust in the source ends while the imp is made', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  await ctx.trust(source);

  await runSql(
    ctx.target.db,
    'CREATE TRIGGER end_trust AFTER INSERT ON imps BEGIN DELETE FROM trusted_issuers; END',
  );

  await ctx.send(source.buildOpen());
  await ctx.waitForPhase('dropping');

  await waitFor(async () => {
    const imps = await runSql(ctx.target.db, 'SELECT id FROM imps');

    expect(imps).toStrictEqual([]);
  });

  expect(source.state.calls).toStrictEqual([]);
});

test('it gives an imp up when the source sends other bytes than its index names', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  const digest = source.index.files[0]?.blobs[0]?.digest;

  invariant(digest !== undefined);

  source.blobs.set(digest, new Uint8Array(source.blobs.get(digest)?.byteLength ?? 0));

  await ctx.trust(source);
  await ctx.send(source.buildOpen());
  await ctx.waitForPhase('dropped');

  const why = await runSql(ctx.target.db, "SELECT why ->> 'code' AS code FROM receive_tickets");

  expect({ why, calls: source.state.calls }).toStrictEqual({
    why: [{ code: 'FILES_DIFFER' }],
    calls: ['/move/drop'],
  });
});

test('it refuses a copy with a field that it does not know, and writes nothing', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  const sent = z
    .looseObject({ definition: z.looseObject({ name: z.string() }) })
    .parse(source.index.copy);

  source.index.copy = z
    .json()
    .parse({ ...sent, definition: { ...sent.definition, orchard: 'plum' } });

  await ctx.trust(source);
  await ctx.send(source.buildOpen());
  await ctx.waitForPhase('dropped');

  // a pass frees the files that nothing holds, and then those that they are based on
  await waitFor(async () => {
    await runArtifactRetention(ctx.target);

    const artifacts = await runSql(ctx.target.db, 'SELECT id FROM artifacts');

    expect(artifacts).toStrictEqual([]);
  });

  const why = await runSql(ctx.target.db, "SELECT why ->> 'code' AS code FROM receive_tickets");
  const imps = await runSql(ctx.target.db, 'SELECT id FROM imps');
  const left = await readMoveLeftovers(ctx.target);

  expect({ why, calls: source.state.calls, imps, left }).toStrictEqual({
    why: [{ code: 'UNREADABLE_COPY' }],
    calls: ['/move/drop'],
    imps: [],
    left: NOTHING_LEFT,
  });
});

test('it takes the system drive that it lacks, and keeps it where this host keeps its drives', async () => {
  const ctx = await setupTest();

  const { systemDrivePath: _path, ...identity } = ctx.target.readIdentity();

  const systemDrive = new Bun.CryptoHasher('sha256').update('a system drive').digest('hex');

  const source = await ctx.createSource({ memory: { ...identity, systemDrive } });

  await ctx.trust(source);
  await ctx.send(source.buildOpen());
  await ctx.waitForPhase('done');

  const imp = await ctx.target.client.imps.get({ name: 'dev' });
  const drive = await readFile(buildSystemDrivePath(ctx.target.dataDir, systemDrive), 'utf8');

  expect({ state: imp.state, drive }).toStrictEqual({ state: 'sleeping', drive: 'a system drive' });
});

test('it refuses a system drive with other bytes, and keeps none of it', async () => {
  const ctx = await setupTest();

  const { systemDrivePath: _path, ...identity } = ctx.target.readIdentity();

  const systemDrive = new Bun.CryptoHasher('sha256').update('a system drive').digest('hex');

  const source = await ctx.createSource({ memory: { ...identity, systemDrive } });

  // as long as the real one, so only the bytes differ
  source.blobs.set(`sha256:${systemDrive}`, new TextEncoder().encode('a planted disk'));

  const before = await readdir(buildSystemDrivesDir(ctx.target.dataDir));

  await ctx.trust(source);
  await ctx.send(source.buildOpen());
  await ctx.waitForPhase('dropped');

  const why = await runSql(ctx.target.db, "SELECT why ->> 'code' AS code FROM receive_tickets");
  const imps = await runSql(ctx.target.db, 'SELECT id FROM imps');
  const drives = await readdir(buildSystemDrivesDir(ctx.target.dataDir));

  expect({ why, imps, drives }).toStrictEqual({
    why: [{ code: 'FILES_DIFFER' }],
    imps: [],
    drives: before,
  });
});

test('it gives an imp up when the disk fills as the imp is made', async () => {
  const ctx = await setupTest({
    cloneDisk: async (from, to) => {
      if (!to.includes('/artifacts/')) {
        throw Object.assign(new Error('the disk is full'), { code: 'ENOSPC' });
      }

      await copyFile(from, to);
    },
  });

  const source = await ctx.createSource();

  await ctx.trust(source);
  await ctx.send(source.buildOpen());
  await ctx.waitForPhase('dropped');

  const why = await runSql(ctx.target.db, "SELECT why ->> 'code' AS code FROM receive_tickets");

  expect({ why, calls: source.state.calls }).toStrictEqual({
    why: [{ code: 'DISK_FULL' }],
    calls: ['/move/drop'],
  });
});

test('it keeps no memory whose commit was cut when the source then gives the move up', async () => {
  const ctx = await setupTest();

  const { systemDrivePath: _path, ...identity } = ctx.target.readIdentity();

  const systemDrive = new Bun.CryptoHasher('sha256').update('a system drive').digest('hex');

  const source = await ctx.createSource({ memory: { ...identity, systemDrive } });

  // the files of the memory go to their place before the row that this refuses
  await runSql(
    ctx.target.db,
    `CREATE TRIGGER cut_commit BEFORE INSERT ON artifacts WHEN NEW.kind = 'sleep'
     BEGIN SELECT RAISE(ABORT, 'cut'); END`,
  );

  const listMemory = async () => {
    const names = await readdir(join(ctx.target.config.dataDir, 'artifacts'));

    return names.filter((name) => name.includes(source.ticket));
  };

  await ctx.trust(source);
  await ctx.send(source.buildOpen());

  await waitFor(async () => {
    const cut = await listMemory();

    expect(cut).toStrictEqual([`sl-move-${source.ticket}`]);
  });

  source.state.phase = 'aborted';

  await ctx.waitForPhase('dropped');

  const left = await listMemory();

  expect(left).toStrictEqual([]);
});

test('it sends no done when its own commit was refused, and keeps the imp hidden', async () => {
  const ctx = await setupTest();
  const source = await ctx.createSource();

  // the commit that ends the arrival can't read these
  source.hooks.rights = { version: 1, path: 'same' };

  await ctx.trust(source);
  await ctx.send(source.buildOpen());

  await waitFor(() => {
    expect(source.state.calls.filter((call) => call === '/move/accept').length).toBeGreaterThan(2);
  });

  const imps = await ctx.target.client.imps.list({});

  expect({
    imps,
    isCommitRefused: ctx.target.logs.some((line) => line.includes("arrived and can't be used yet")),
    hasDone: source.state.calls.includes('/move/done'),
  }).toStrictEqual({ imps: [], isCommitRefused: true, hasDone: false });
});
