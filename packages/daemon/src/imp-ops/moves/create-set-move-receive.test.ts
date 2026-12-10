import { expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { readImpById, readImpByName } from '../../platform/db/list-imps';
import { listLeases, writeLease } from '../../platform/db/list-leases';
import { listTakenSlots } from '../../platform/db/list-taken-slots';
import { removeTrustedIssuer } from '../../platform/db/list-trusted-issuers';
import { readGuestLink } from '../../platform/db/read-guest-link';
import { listMoveTickets, updateMoveTicket } from '../../platform/db/read-move-ticket';
import { removeFinishedSendTickets } from '../../platform/db/remove-finished-send-tickets';
import { updateImpMoveTicket } from '../../platform/db/update-imp-move-ticket';
import {
  createUbuntuImage,
  createZfsUbuntuImage,
  setupMoveHosts,
} from '../../test-utils/imp-ops/create-move-hosts';
import { buildMockLeaseRecord } from '../../test-utils/imps/build-mock-lease-record';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubZfsStorage } from '../../test-utils/vm/build-stub-zfs-storage';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { buildSystemDrivePath, buildSystemDrivesDir } from '../../vm/storage/build-imp-paths';
import { OciIndexSchema } from '../artifact-sets/oci-index-schema';
import { SET_READ_PATHS } from '../artifact-sets/set-read-paths';
import { MOVE_RECEIVE_KIND } from './move-receive-progress';
import { parseSetHeader } from './parse-set-header';

type CallHook = (call: string, forward: () => Promise<Response>) => Promise<Response>;

// `calls` names each call that the receiver makes to the sender, in order: a read of the set, as
// `index` or `blob`, or the name of one of the sender's routes. A test may set `onCall` to change
// what a call meets.
async function setupTest(
  options: Readonly<{
    source?: TestImpdOptions;
    target?: TestImpdOptions;
    isShared?: boolean;
  }> = {},
) {
  const calls: string[] = [];
  const behaviour: { onCall: CallHook | null } = { onCall: null };

  const hosts = await setupMoveHosts({
    source: { ...options.source, env: { ...options.source?.env, IMP_MOVE_SETS: 'true' } },
    target: { ...options.target, env: { ...options.target?.env, IMP_MOVE_SETS: 'true' } },
    ...(options.isShared !== undefined && { isShared: options.isShared }),
    moveTimeoutMs: 30_000,
    receiverHook: (request, forward) => {
      const path = new URL(request.url).pathname;

      const call = path.startsWith(SET_READ_PATHS.blobPrefix)
        ? 'blob'
        : path.replace('/move/send/', '').replace(SET_READ_PATHS.index, 'index');

      calls.push(call);

      return behaviour.onCall === null
        ? forward(request)
        : behaviour.onCall(call, () => forward(request));
    },
  });

  return {
    ...hosts,
    calls,
    setOnCall: (hook: CallHook) => {
      behaviour.onCall = hook;
    },

    // hangs the first call of that name, as one cut by a crash, and resolves when it did
    parkFirst: (parkedCall: string) => {
      const parked = Promise.withResolvers<undefined>();
      const state = { isParked: false };

      behaviour.onCall = (call, forward) => {
        if (call === parkedCall && !state.isParked) {
          state.isParked = true;

          parked.resolve(undefined);

          return new Promise<Response>(() => {});
        }

        return forward();
      };

      return parked.promise;
    },

    // an imp that the sender holds asleep with its memory
    createSleeping: async (name: string) => {
      const image = await hosts.source.images.resolveImage('ubuntu');
      const created = await hosts.source.imps.createImp({ name, image, diskMib: 1 });

      await hosts.sourceApp.client.imps.sleep({ name });

      return created;
    },

    // an imp that the sender holds stopped, with the images of both hosts in place
    createStopped: async (name: string, diskMib = 1) => {
      const image = await hosts.source.images.resolveImage('ubuntu');
      const created = await hosts.source.imps.createImp({ name, image, diskMib });

      await hosts.sourceApp.client.imps.stop({ name });

      return created;
    },
    stockImages: async () => {
      await createUbuntuImage(hosts.source);
      await createUbuntuImage(hosts.target);
    },
    readSenderCalls: () => calls.filter((call) => call !== 'index' && call !== 'blob'),
    countFetchHolds: async () => {
      const held = await hosts.target.db
        .selectFrom('artifact_holders')
        .select('artifact_id')
        .where('holder', 'like', 'set:move-receive/%')
        .execute();

      return held.length;
    },
  };
}

test('it moves a stopped imp over a set to a trusted host', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const image = await ctx.source.images.resolveImage('ubuntu');

  const created = await ctx.source.imps.createImp({
    name: 'dev',
    image,
    diskMib: 1,
  });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const sent = await ctx.sourceApp.client.moves.send({
    name: 'dev',
    to: ctx.targetIssuer,
  });

  const moved = await ctx.targetApp.client.imps.get({ name: 'dev' });
  const left = await readImpByName(ctx.source.db, 'dev');
  const tickets = await listMoveTickets(ctx.target.db);

  expect(sent).toStrictEqual({
    ticketId: expect.any(String),
    phase: 'committed',
  });

  expect(moved).toMatchObject({ id: created.id, state: 'stopped' });
  expect(left).toBeUndefined();
  expect(tickets).toStrictEqual([]);
});

test('it moves a running imp with its project and labels, and runs it on the target only', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const image = await ctx.source.images.resolveImage('ubuntu');

  const created = await ctx.source.imps.createImp({
    name: 'dev',
    image,
    diskMib: 1,
    project: 'forge',
    labels: { team: 'blue' },
  });

  const sent = await ctx.sourceApp.client.moves.send({ name: 'forge/dev', to: ctx.targetIssuer });
  const moved = await ctx.targetApp.client.imps.get({ name: 'forge/dev' });
  const left = await readImpById(ctx.source.db, created.id);

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(moved).toMatchObject({ id: created.id, project: 'forge', labels: { team: 'blue' } });
  expect(moved.move).toBeUndefined();
  expect(left).toBeUndefined();
});

test('it refuses a set whose image the target lacks, aborts it, and leaves the imp on the sender', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const image = await ctx.source.images.resolveImage('ubuntu');
  const created = await ctx.source.imps.createImp({ name: 'dev', image, diskMib: 1 });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const answer = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }).then(
    () => 'sent',
    () => 'refused',
  );

  const targetImp = await readImpByName(ctx.target.db, 'dev');
  const kept = await readImpById(ctx.source.db, created.id);
  const tickets = await listMoveTickets(ctx.target.db);

  expect({ answer, moveState: kept?.moveState, targetImp, tickets }).toStrictEqual({
    answer: 'refused',
    moveState: null,
    targetImp: undefined,
    tickets: [],
  });
});

test('it refuses a move over a set when the sender has the setting off', async () => {
  const ctx = await setupMoveHosts({ target: { env: { IMP_MOVE_SETS: 'true' } } });

  await createUbuntuImage(ctx.source);

  const image = await ctx.source.images.resolveImage('ubuntu');

  await ctx.source.imps.createImp({ name: 'dev', image, diskMib: 1 });

  const refused = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  expect(refused).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

test('it reports moveSets in the features of a host that has the setting on', async () => {
  const ctx = await setupTest();
  const info = await ctx.sourceApp.client.system.info();

  expect(info.features?.moveSets).toBe(true);
});

test('it sends abort for a header it refuses while it still holds the fetched copy, then drops the copy', async () => {
  const ctx = await setupTest();

  const seen: { heldAtAbort: number | null } = { heldAtAbort: null };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'abort' && seen.heldAtAbort === null) {
      seen.heldAtAbort = await ctx.countFetchHolds();
    }

    return forward();
  });

  // the target lacks the image, so its check of the header refuses
  await createUbuntuImage(ctx.source);

  const created = await ctx.createStopped('dev');

  const answer = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }).then(
    () => 'sent',
    () => 'refused',
  );

  await waitFor(async () => {
    const holds = await ctx.countFetchHolds();
    const tickets = await listMoveTickets(ctx.target.db);

    expect({ holds, tickets }).toStrictEqual({ holds: 0, tickets: [] });
  });

  const kept = await readImpById(ctx.source.db, created.id);
  const dropped = await readImpByName(ctx.target.db, 'dev');

  expect(answer).toBe('refused');
  expect(seen.heldAtAbort).toBeGreaterThan(0);
  expect(ctx.readSenderCalls()).toContain('abort');
  expect(ctx.readSenderCalls()).not.toContain('accept');
  expect(kept?.moveState).toBeNull();
  expect(dropped).toBeUndefined();
});

test('it logs the step and the reason of a refused set with its ticket, which the abort does not carry', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.createStopped('dev');

  const ticketId = await ctx.sourceApp.client.moves
    .send({ name: 'dev', to: ctx.targetIssuer })
    .then(
      () => 'sent',
      (error: unknown) => /ticket (?<id>[\w-]+)\)/u.exec(String(error))?.groups?.['id'] ?? 'none',
    );

  // each host logs on its own, so either line may land after the refused send answers
  await waitFor(() => {
    expect(logs).toSatisfyAny(
      (line: string) =>
        line.includes(`move over a set ${ticketId} failed at its check step`) &&
        line.includes('this host has no image sha256:ubuntu'),
    );

    expect(logs).toSatisfyAny((line: string) =>
      line.includes(`receiver gave up move ${ticketId};`),
    );
  });
});

test('it keeps the fetched copy of a refused set while the abort reply is lost', async () => {
  const ctx = await setupTest();

  const seen: { heldAtRetry: number | null; isLost: boolean } = {
    heldAtRetry: null,
    isLost: false,
  };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'abort' && !seen.isLost) {
      seen.isLost = true;

      return new Response('lost', { status: 502 });
    }

    if (seen.isLost && seen.heldAtRetry === null) {
      seen.heldAtRetry = await ctx.countFetchHolds();
    }

    return forward();
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.moves
    .send({ name: 'dev', to: ctx.targetIssuer })
    .catch(() => 'refused');

  await waitFor(async () => {
    const holds = await ctx.countFetchHolds();

    expect(holds).toBe(0);
  });

  const kept = await readImpById(ctx.source.db, created.id);

  expect(seen.heldAtRetry).toBeGreaterThan(0);
  expect(kept?.moveState).toBeNull();
});

test.each(['index', 'blob'])(
  'it finishes the move when impd restarts at its first read of %s',
  async (parkedCall) => {
    const ctx = await setupTest();

    await ctx.stockImages();

    const parked = ctx.parkFirst(parkedCall);

    const created = await ctx.createStopped('dev');

    const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

    await parked;

    await ctx.target.restartImpd();

    const sent = await sending;
    const moved = await readImpById(ctx.target.db, created.id);
    const left = await readImpById(ctx.source.db, created.id);
    const tickets = await listMoveTickets(ctx.target.db);

    expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
    expect(moved).toMatchObject({ name: 'dev', moveState: null });
    expect(left).toBeUndefined();
    expect(ctx.commits).toStrictEqual(['dev']);
    expect(ctx.readSenderCalls()).toStrictEqual(['accept', 'done']);
    expect(tickets).toStrictEqual([]);
  },
);

test('it asks after a lost accept answer, keeps the imp received through a restart, and commits on the outcome', async () => {
  const ctx = await setupTest();

  const state = { failedAsks: 0 };

  await ctx.stockImages();

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      await forward();

      throw new Error('the answer to the accept was lost');
    }

    if (call === 'ask' && state.failedAsks === 0) {
      state.failedAsks += 1;
      throw new Error('the sender cannot be reached');
    }

    return forward();
  });

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await waitFor(() => {
    expect(state.failedAsks).toBe(1);
  });

  const beforeRestart = await readImpById(ctx.target.db, created.id);

  const commitsBeforeRestart = [...ctx.commits];

  await ctx.target.restartImpd();

  const sent = await sending;
  const after = await readImpById(ctx.target.db, created.id);

  expect(beforeRestart).toMatchObject({ moveState: 'receiving', state: 'stopped' });
  expect(commitsBeforeRestart).toStrictEqual([]);
  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(after).toMatchObject({ moveState: null });
  expect(ctx.commits).toStrictEqual(['dev']);
  expect(ctx.readSenderCalls()).toStrictEqual(['accept', 'ask', 'ask', 'done']);
});

test('it finishes the done of a committed imp after a restart, and commits once', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const parked = ctx.parkFirst('done');

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await parked;

  const committed = await readImpById(ctx.target.db, created.id);

  await ctx.target.restartImpd();

  await sending;

  await waitFor(async () => {
    const left = await readImpById(ctx.source.db, created.id);
    const tickets = await listMoveTickets(ctx.target.db);

    expect({ left, tickets }).toStrictEqual({ left: undefined, tickets: [] });
  });

  const kept = await readImpById(ctx.target.db, created.id);

  expect(committed).toMatchObject({ moveState: null });
  expect(kept).toMatchObject({ moveState: null });
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it drops the received imp and its holds on an aborted answer, and the sender frees its imp', async () => {
  const ctx = await setupTest();

  const seen: { moveState: string | null | undefined } = { moveState: undefined };

  await ctx.stockImages();

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      const receiving = await readImpByName(ctx.target.db, 'dev');

      seen.moveState = receiving?.moveState;

      await ctx.sourceApp.client.moves.abort({ name: 'dev' });
    }

    return forward();
  });

  const created = await ctx.createStopped('dev');

  const answer = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }).then(
    () => 'sent',
    () => 'refused',
  );

  await waitFor(async () => {
    const dropped = await readImpByName(ctx.target.db, 'dev');
    const holds = await ctx.countFetchHolds();
    const tickets = await listMoveTickets(ctx.target.db);

    expect({ dropped, holds, tickets }).toStrictEqual({
      dropped: undefined,
      holds: 0,
      tickets: [],
    });
  });

  const kept = await readImpById(ctx.source.db, created.id);

  expect(seen.moveState).toBe('receiving');
  expect(answer).toBe('refused');
  expect(kept).toMatchObject({ name: 'dev', moveState: null });
  expect(ctx.commits).toStrictEqual([]);
});

test('it takes a ninth move from one host after eight finished ones', async () => {
  const ctx = await setupTest();

  const names = Array.from({ length: 9 }, (_, index) => `dev-${String(index)}`);

  await ctx.stockImages();

  for (const name of names) {
    await ctx.createStopped(name);
  }

  // eight moves may be open at once, and the ninth waits until they are done
  const first = await Promise.all(
    names
      .slice(0, 8)
      .map((name) => ctx.sourceApp.client.moves.send({ name, to: ctx.targetIssuer })),
  );

  const ninth = await ctx.sourceApp.client.moves.send({ name: 'dev-8', to: ctx.targetIssuer });
  const tickets = await listMoveTickets(ctx.target.db);

  expect([...first, ninth]).toStrictEqual(
    names.map(() => ({ ticketId: expect.any(String), phase: 'committed' })),
  );

  expect(ctx.commits.toSorted()).toStrictEqual(names);
  expect(tickets).toStrictEqual([]);
});

test('it publishes a set header that carries no grant, of either kind', async () => {
  const ctx = await setupTest();

  const published: { index: unknown } = { index: undefined };

  await ctx.stockImages();
  await ctx.createStopped('dev');
  await ctx.sourceApp.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_GRANTED01' });
  await ctx.sourceApp.client.secrets.add({ name: 'npm', kind: 'npm', value: 'npm_GRANTED02' });
  await ctx.sourceApp.client.grants.add({ name: 'dev', secret: 'npm' });

  await ctx.sourceApp.client.grants.add({
    name: 'dev',
    secret: 'gh',
    filter: { methods: ['GET'], paths: ['/repos/**'] },
  });

  ctx.setOnCall(async (call, forward) => {
    const response = await forward();

    if (call === 'index' && response.status === 200) {
      published.index ??= await response.clone().json();
    }

    return response;
  });

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  const index = OciIndexSchema.parse(published.index);
  const parsed = parseSetHeader(index.annotations, false);
  const header = 'header' in parsed ? parsed.header : undefined;

  expect(header?.imp).toMatchObject({ grants: [], filteredGrants: [] });
});

test('it moves no grant and no lease, and logs what it skipped without naming a grant', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.secrets.add({
    name: 'deploykey',
    kind: 'github',
    value: 'ghp_SECRETVALUE0123456789',
  });

  await ctx.sourceApp.client.grants.add({ name: 'dev', secret: 'deploykey' });

  const sourceNow = ctx.source.now();

  await writeLease(
    ctx.source.db,
    buildMockLeaseRecord({
      impId: created.id,
      principal: 'tailnet:n1',
      label: 'job',
      display: 'laptop',
      until: new Date(sourceNow + 600_000),
      createdAt: new Date(sourceNow),
    }),
    { at: sourceNow, reason: null },
  );

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const grants = await ctx.targetApp.client.grants.list({ name: 'dev' });
  const leases = await listLeases(ctx.target.db, ctx.target.now(), [created.id]);

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(grants).toStrictEqual([]);
  expect(leases).toStrictEqual([]);

  expect(logs.some((line) => line.includes('grant(s)') && line.includes('do not travel'))).toBe(
    true,
  );

  expect(logs.some((line) => line.includes('deploykey'))).toBe(false);
  expect(logs.some((line) => line.includes('lease(s)'))).toBe(true);
});

test('it removes its ticket and keeps the imp when the sender no longer has the ticket at done', async () => {
  const ctx = await setupTest();

  const state = { isForgotten: false };

  await ctx.stockImages();

  ctx.setOnCall(async (call, forward) => {
    if (call === 'done' && !state.isForgotten) {
      await forward();

      // the finished ticket is pruned, so the next done meets a sender that has none
      await removeFinishedSendTickets(ctx.source.db, () => Number.MAX_SAFE_INTEGER);

      state.isForgotten = true;
      throw new Error('the answer to the done was lost');
    }

    return forward();
  });

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await waitFor(() => {
    expect(state.isForgotten).toBe(true);
  });

  await ctx.target.restartImpd();

  // the sender's wait ends with an error once its ticket is pruned
  await Promise.allSettled([sending]);

  await waitFor(async () => {
    const tickets = await listMoveTickets(ctx.target.db);

    expect(tickets).toStrictEqual([]);
  });

  const kept = await readImpById(ctx.target.db, created.id);

  expect(kept).toMatchObject({ name: 'dev', moveState: null });
  expect(ctx.readSenderCalls()).toStrictEqual(['accept', 'done', 'done']);
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it asks first after a restart between its accept record and the accept, and accepts again when the ask finds no outcome', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const parked = ctx.parkFirst('accept');

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await parked;

  await ctx.target.restartImpd();

  const sent = await sending;
  const moved = await readImpById(ctx.target.db, created.id);

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(moved).toMatchObject({ name: 'dev', moveState: null });
  expect(ctx.readSenderCalls()).toStrictEqual(['accept', 'ask', 'accept', 'done']);
});

test('it finishes the abort of a refused set when impd restarts as the abort is sent, and drops the copy after the sender aborted', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const parked = ctx.parkFirst('abort');

  const created = await ctx.createStopped('dev');

  const sending = Promise.allSettled([
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ]);

  await parked;

  const seen: { heldAtAbort: number | null } = { heldAtAbort: null };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'abort' && seen.heldAtAbort === null) {
      seen.heldAtAbort = await ctx.countFetchHolds();
    }

    return forward();
  });

  await ctx.target.restartImpd();

  const settled = await sending;

  const answer = settled[0]?.status === 'fulfilled' ? 'sent' : 'refused';

  await waitFor(async () => {
    const holds = await ctx.countFetchHolds();
    const tickets = await listMoveTickets(ctx.target.db);

    expect({ holds, tickets }).toStrictEqual({ holds: 0, tickets: [] });
  });

  const kept = await readImpById(ctx.source.db, created.id);
  const targetImp = await readImpByName(ctx.target.db, 'dev');

  expect({ answer, moveState: kept?.moveState, targetImp }).toStrictEqual({
    answer: 'refused',
    moveState: null,
    targetImp: undefined,
  });

  // the first abort was cut by the restart, so a second one is sent while the copy is still held
  expect(ctx.readSenderCalls().filter((call) => call === 'abort').length).toBeGreaterThan(1);
  expect(seen.heldAtAbort).toBeGreaterThan(0);
});

test('it keeps the fetched copy until the sender answers an abort that a restart cut after the imp could not be created', async () => {
  const killer = buildOperationKiller({ stopAt: 16, moment: 'after-commit' });

  const ctx = await setupTest({ target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const sending = Promise.allSettled([
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ]);

  await killer.stopped;

  // the ticket names another imp than the set's header, as a change between the checks would
  const [ticket] = await listMoveTickets(ctx.target.db);

  await updateMoveTicket(ctx.target.db, ticket?.id ?? '', { name: 'other' });

  const parked = ctx.parkFirst('abort');

  await ctx.target.restartImpd();

  await parked;

  const seen: { heldAtAbort: number | null } = { heldAtAbort: null };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'abort' && seen.heldAtAbort === null) {
      seen.heldAtAbort = await ctx.countFetchHolds();
    }

    return forward();
  });

  await ctx.target.restartImpd();

  await sending;

  await waitFor(async () => {
    const holds = await ctx.countFetchHolds();

    expect(holds).toBe(0);
  });

  const kept = await readImpById(ctx.source.db, created.id);

  expect(seen.heldAtAbort).toBeGreaterThan(0);
  expect(kept?.moveState).toBeNull();
});

test.each(['before-commit', 'after-commit'] as const)(
  'it finishes the move when impd restarts as the imp row is written %s',
  async (moment) => {
    const killer = buildOperationKiller({ stopAt: 1, moment, table: 'imps' });

    const ctx = await setupTest({ target: { wrapDatabase: killer.wrap } });

    await ctx.stockImages();

    const created = await ctx.createStopped('dev');

    const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

    await killer.stopped;

    await ctx.target.restartImpd();

    const sent = await sending;
    const moved = await readImpById(ctx.target.db, created.id);
    const left = await readImpById(ctx.source.db, created.id);

    await waitFor(async () => {
      const holds = await ctx.countFetchHolds();
      const tickets = await listMoveTickets(ctx.target.db);

      expect({ holds, tickets }).toStrictEqual({ holds: 0, tickets: [] });
    });

    expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
    expect(moved).toMatchObject({ name: 'dev', state: 'stopped', moveState: null });
    expect(left).toBeUndefined();
  },
);

test('it leaves the staged imp of another ticket with the same imp ID when its own create fails', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');
  const image = await ctx.target.images.resolveImage('ubuntu');

  const release = Promise.withResolvers<undefined>();

  // the other ticket's create takes the imp ID first, once this move is past its header check
  const holding = ctx.target.imps.lockImpId(created.id, () => release.promise);

  const winning = ctx.target.imps.createImp({
    id: created.id,
    name: 'dev',
    image,
    diskMib: 1,
    start: false,
    moveTicketId: 'the-other-ticket',
  });

  const sending = Promise.allSettled([
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ]);

  await waitFor(async () => {
    const step = await ctx.target.db
      .selectFrom('operation_steps')
      .select('undo_record')
      .where('name', '=', 'create')
      .executeTakeFirst();

    expect(step?.undo_record).toBeString();
  });

  release.resolve(undefined);

  await holding;
  await winning;
  await sending;

  await waitFor(async () => {
    const tickets = await listMoveTickets(ctx.target.db);

    expect(tickets).toStrictEqual([]);
  });

  const staged = await readImpById(ctx.target.db, created.id);

  expect(staged).toMatchObject({ moveState: 'receiving', moveTicketId: 'the-other-ticket' });
});

test('it fails the receive at its settle, with no retry, when its staged copy belongs to another ticket', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  // a bug hands the staged copy to another ticket while the sender takes the accept
  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      await updateImpMoveTicket(ctx.target.db, created.id, 'the-other-ticket');
    }

    return forward();
  });

  void Promise.allSettled([ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer })]);

  await waitFor(async () => {
    const operation = await ctx.target.db
      .selectFrom('operations')
      .select(['state', 'current_step'])
      .where('kind', '=', 'move-receive')
      .executeTakeFirst();

    expect(operation).toStrictEqual({ state: 'failed', current_step: 'settle' });
  });

  const staged = await readImpById(ctx.target.db, created.id);

  expect(staged).toMatchObject({ moveState: 'receiving', moveTicketId: 'the-other-ticket' });
});

test('it commits the imp once when impd restarts as the received imp is settled', async () => {
  const killer = buildOperationKiller({ stopAt: 4, moment: 'before-commit', table: 'imps' });

  const ctx = await setupTest({ target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  const callsAtCut = ctx.readSenderCalls();

  const atCut = await readImpById(ctx.target.db, created.id);

  await ctx.target.restartImpd();

  const sent = await sending;
  const moved = await readImpById(ctx.target.db, created.id);
  const left = await readImpById(ctx.source.db, created.id);

  expect({ callsAtCut, moveStateAtCut: atCut?.moveState }).toStrictEqual({
    callsAtCut: ['accept'],
    moveStateAtCut: 'receiving',
  });

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(moved).toMatchObject({ name: 'dev', moveState: null });
  expect(left).toBeUndefined();
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it reports the ticket of a move that the sender aborted in the status of its imp', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      await ctx.sourceApp.client.moves.abort({ name: 'dev' });
    }

    return forward();
  });

  await ctx.createStopped('dev');

  const answer = await Promise.allSettled([
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ]);

  const status = await ctx.sourceApp.client.moves.status({ name: 'dev' });

  expect({ answer: answer[0]?.status, set: status.set, state: status.state }).toStrictEqual({
    answer: 'rejected',
    set: {
      ticketId: expect.any(String),
      phase: 'fetched',
      outcome: 'aborted',
      peer: ctx.targetIssuer,
    },
    state: null,
  });
});

test('it reports the phase of a move over a set in the status of its imp while the sender waits for the accept', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const seen: { status: Awaited<ReturnType<typeof ctx.sourceApp.client.moves.status>> | null } = {
    status: null,
  };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      seen.status = await ctx.sourceApp.client.moves.status({ name: 'dev' });
    }

    return forward();
  });

  await ctx.createStopped('dev');
  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  expect({ set: seen.status?.set, state: seen.status?.state }).toStrictEqual({
    set: {
      ticketId: expect.any(String),
      phase: 'fetched',
      outcome: null,
      peer: ctx.targetIssuer,
    },
    state: 'sending',
  });
});

test('it moves an imp to the host that was trusted under the name the call gives', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');
  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: 'target' });
  const moved = await readImpById(ctx.target.db, created.id);

  expect({ sent, moved: moved?.name }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    moved: 'dev',
  });
});

test('it refuses a move to a host name that no trust holds, and leaves the imp as it was', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: 'nowhere' });

  expect(sending).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  await Promise.allSettled([sending]);

  const kept = await readImpById(ctx.source.db, created.id);

  expect(kept).toMatchObject({ state: 'stopped', moveState: null });
});

test('it finishes a move that began before the receiver turned the setting off', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const parked = ctx.parkFirst('accept');

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await parked;

  await ctx.target.restartImpd(undefined, { env: { IMP_MOVE_SETS: 'false' } });

  const sent = await sending;
  const moved = await readImpById(ctx.target.db, created.id);
  const tickets = await listMoveTickets(ctx.target.db);

  expect({ sent, moved: moved?.moveState, tickets }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    moved: null,
    tickets: [],
  });
});

test('it receives a sparse disk whose data fits the room of the host though its length does not', async () => {
  const ctx = await setupTest({ target: { env: { IMP_DISK_RESERVE_GIB: '1' } } });

  await ctx.stockImages();
  await ctx.createStopped('dev', 16);

  ctx.target.diskUsage.availableBytes = 1024 ** 3 + 4 * 1024 ** 2;

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const moved = await readImpByName(ctx.target.db, 'dev');

  expect({ sent, diskBytes: moved?.diskBytes }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    diskBytes: 16 * 1024 ** 2,
  });
});

test('it holds the room of the fetched disk once while a zfs host clones the imp disk from it', async () => {
  const targetZfs = buildStubZfsStorage('tank/imp');
  const budget: { read: () => Promise<number> } = { read: () => Promise.resolve(-1) };
  const pendingAtCreate: number[] = [];

  const ctx = await setupTest({
    target: {
      createStorage: (dataDir) => {
        const storage = targetZfs.createStorage(dataDir);

        return {
          ...storage,
          createImpDisk: async (impId, source) => {
            const pendingBytes = await budget.read();

            pendingAtCreate.push(pendingBytes);

            await storage.createImpDisk(impId, source);
          },
        };
      },
    },
  });

  budget.read = async () => {
    const status = await ctx.target.diskBudget.readStatus();

    return status.pendingBytes;
  };

  await createUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.createStopped('dev');

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  expect({ sent, pendingAtCreate }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    pendingAtCreate: [1024 * 1024],
  });
});

// The release delay of a zfs host is 20 s on impd's own timer, which never fires within the test,
// so each charge the move leaves behind stays pending. The free space drops by the move's data
// once the fetch stages it, as a zfs host's does once the write commits.
test.each([1.5, 2.5])(
  'it moves an imp to a zfs host whose free space past its reserve is %s times the data',
  async (freeDataTimes) => {
    const MIB = 1024 * 1024;
    const RESERVE_BYTES = 1024 ** 3;
    const targetZfs = buildStubZfsStorage('tank/b');
    const usage: { drop: () => void } = { drop: () => {} };

    const ctx = await setupTest({
      target: {
        env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/b', IMP_DISK_RESERVE_GIB: '1' },
        createStorage: (dataDir) => {
          const storage = targetZfs.createStorage(dataDir);

          return {
            ...storage,
            writeArtifactTree: async (key, write) => {
              const writtenBytes = await storage.writeArtifactTree(key, write);

              usage.drop();

              return writtenBytes;
            },
          };
        },
      },
    });

    await createUbuntuImage(ctx.source);
    await createZfsUbuntuImage(ctx.target);

    await ctx.createStopped('dev');

    ctx.target.diskUsage.availableBytes = RESERVE_BYTES + freeDataTimes * MIB;

    // the stand-in disk holds a few bytes, and the sender counts the 1 MiB block that holds them
    usage.drop = () => {
      ctx.target.diskUsage.availableBytes -= MIB;
    };

    const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
    const moved = await readImpByName(ctx.target.db, 'dev');

    expect({ sent, moveState: moved?.moveState }).toStrictEqual({
      sent: { ticketId: expect.any(String), phase: 'committed' },
      moveState: null,
    });
  },
);

test('it moves an imp between two zfs hosts, and the target holds its disk where a zfs imp keeps it', async () => {
  const sourceZfs = buildStubZfsStorage('tank/a');
  const targetZfs = buildStubZfsStorage('tank/b');

  const ctx = await setupTest({
    source: { createStorage: (dataDir) => sourceZfs.createStorage(dataDir) },
    target: { createStorage: (dataDir) => targetZfs.createStorage(dataDir) },
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  const created = await ctx.createStopped('dev');
  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  const disk = ctx.target.storage.resolveImpPaths(created.id).disk;

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(disk).toEndWith('/rootfs.ext4');
  expect(existsSync(disk)).toBeTrue();
});

test('it holds the room of the received disk from the fetch until the imp is created', async () => {
  const killer = buildOperationKiller({ stopAt: 14, moment: 'after-commit' });

  const ctx = await setupTest({ target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  const heldAtCut = await ctx.target.diskBudget.readStatus();

  await ctx.target.restartImpd();

  const sent = await sending;
  const moved = await readImpById(ctx.target.db, created.id);

  expect({ pendingBytes: heldAtCut.pendingBytes, sent }).toStrictEqual({
    pendingBytes: 1024 * 1024,
    sent: { ticketId: expect.any(String), phase: 'committed' },
  });

  expect(moved).toMatchObject({ name: 'dev', moveState: null });
});

test('it receives a sleeping imp as sleeping with its memory and a pending trust, and the sender keeps nothing', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');
  const sentMeta = await readSleepMeta(ctx.source.db, created.id);
  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const moved = await readImpById(ctx.target.db, created.id);
  const receivedMeta = await readSleepMeta(ctx.target.db, created.id);
  const left = await readImpById(ctx.source.db, created.id);

  expect({ sent, moved, receivedMeta, left }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    moved: expect.objectContaining({
      state: 'sleeping',
      isTrustPending: true,
      moveState: null,
      slot: created.slot,
    }),
    receivedMeta: sentMeta,
    left: undefined,
  });
});

test('it wakes the received imp from its memory on the target', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: {
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
      cgroups: buildStubCpuCgroups().cgroups,
    },
  });

  await ctx.stockImages();
  await ctx.createSleeping('dev');
  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });
  const after = await readImpByName(ctx.target.db, 'dev');

  expect({ state: woken.state, isTrustPending: after?.isTrustPending }).toStrictEqual({
    state: 'running',
    isTrustPending: false,
  });
});

test('it drops the received memory, its tag, the identity and the slot when the sender aborts a warm move', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.stockImages();

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      await ctx.sourceApp.client.moves.abort({ name: 'dev' });
    }

    return forward();
  });

  const created = await ctx.createSleeping('dev');

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }).catch(() => {});

  await waitFor(async () => {
    const dropped = await readImpByName(ctx.target.db, 'dev');
    const memory = await readSleepMeta(ctx.target.db, created.id);
    const holds = await ctx.countFetchHolds();

    expect({ dropped, memory, holds }).toStrictEqual({
      dropped: undefined,
      memory: null,
      holds: 0,
    });
  });

  const kept = await readImpById(ctx.source.db, created.id);

  const identity = readVmIdentity(ctx.target.storage.resolveImpPaths(created.id));

  const slots = await listTakenSlots(ctx.target.db, ctx.target.now());

  expect({
    kept: { state: kept?.state, moveState: kept?.moveState },
    identity,
    slots,
  }).toStrictEqual({
    kept: { state: 'sleeping', moveState: null },
    identity: null,
    slots: new Set(),
  });
});

test('it commits a received sleeping imp once, with its memory, when impd restarts as it is settled', async () => {
  const killer = buildOperationKiller({ stopAt: 4, moment: 'before-commit', table: 'imps' });

  const ctx = await setupTest({
    isShared: true,
    target: {
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
      wrapDatabase: killer.wrap,
    },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  await ctx.target.restartImpd();

  await sending;

  const moved = await readImpById(ctx.target.db, created.id);
  const memory = await readSleepMeta(ctx.target.db, created.id);

  expect({
    state: moved?.state,
    isTrustPending: moved?.isTrustPending,
    hasMemory: memory !== null,
  }).toStrictEqual({
    state: 'sleeping',
    isTrustPending: true,
    hasMemory: true,
  });
});

test('it fetches the system drive that the target lacks with a warm move, and keeps it where the target keeps its drives', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  const source = ctx.source.readIdentity();
  const targetDrive = ctx.target.readIdentity().systemDrivePath;
  const sourceBytes = readFileSync(buildSystemDrivePath(ctx.source.dataDir, source.systemDrive));

  rmSync(targetDrive);

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const moved = await readImpById(ctx.target.db, created.id);

  const targetBytes = readFileSync(targetDrive);

  expect({ sent, state: moved?.state, isSameDrive: targetBytes.equals(sourceBytes) }).toStrictEqual(
    {
      sent: { ticketId: expect.any(String), phase: 'committed' },
      state: 'sleeping',
      isSameDrive: true,
    },
  );
});

test('it refuses a warm move whose system drive does not hash to its sha256, and keeps no drive', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  const source = ctx.source.readIdentity();
  const sourceDrive = buildSystemDrivePath(ctx.source.dataDir, source.systemDrive);
  const length = readFileSync(sourceDrive).length;

  // the same length, so only the bytes differ from what the sender approved
  writeFileSync(sourceDrive, 'x'.repeat(length));
  rmSync(ctx.target.readIdentity().systemDrivePath);

  const answer = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }).then(
    () => 'sent',
    () => 'refused',
  );

  await waitFor(async () => {
    const tickets = await listMoveTickets(ctx.target.db);
    const holds = await ctx.countFetchHolds();

    expect({ tickets, holds }).toStrictEqual({ tickets: [], holds: 0 });
  });

  const kept = await readImpById(ctx.source.db, created.id);
  const received = await readImpById(ctx.target.db, created.id);

  const drives = readdirSync(buildSystemDrivesDir(ctx.target.dataDir));

  expect({
    answer,
    kept: { state: kept?.state, moveState: kept?.moveState },
    received,
    drives,
  }).toStrictEqual({
    answer: 'refused',
    kept: { state: 'sleeping', moveState: null },
    received: undefined,
    drives: [],
  });
});

test.each(['claim', 'fetch', 'check', 'create', 'accept', 'settle'])(
  'it finishes a warm move with the memory, link and identity of the imp when impd restarts as its %s step ends',
  async (step) => {
    const killer = buildOperationKiller({
      stopAt: 1,
      moment: 'before-commit',
      step: { kind: MOVE_RECEIVE_KIND, name: step },
    });

    const ctx = await setupTest({
      isShared: true,
      target: {
        env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
        wrapDatabase: killer.wrap,
      },
    });

    await ctx.stockImages();

    const created = await ctx.createSleeping('dev');
    const sentMeta = await readSleepMeta(ctx.source.db, created.id);

    const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

    await killer.stopped;

    await ctx.target.restartImpd();

    const sent = await sending;
    const moved = await readImpById(ctx.target.db, created.id);
    const receivedMeta = await readSleepMeta(ctx.target.db, created.id);
    const link = await readGuestLink(ctx.target.db, created.id);

    const identity = readVmIdentity(ctx.target.storage.resolveImpPaths(created.id));

    expect({ sent, moved, receivedMeta, link, identity }).toStrictEqual({
      sent: { ticketId: expect.any(String), phase: 'committed' },
      moved: expect.objectContaining({
        state: 'sleeping',
        isTrustPending: true,
        moveState: null,
        slot: created.slot,
      }),
      receivedMeta: sentMeta,
      link: expect.any(Object),
      identity: expect.any(Object),
    });
  },
);

test('it writes the link, identity and memory of a warm move again when impd restarts after its create step made the imp', async () => {
  const killer = buildOperationKiller({ stopAt: 3, moment: 'after-commit', table: 'imps' });

  const ctx = await setupTest({
    isShared: true,
    target: {
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
      wrapDatabase: killer.wrap,
    },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  const staged = await readImpById(ctx.target.db, created.id);

  const atCut = {
    state: staged?.state,
    link: await readGuestLink(ctx.target.db, created.id),
    memory: await readSleepMeta(ctx.target.db, created.id),
  };

  await ctx.target.restartImpd();

  const sent = await sending;
  const link = await readGuestLink(ctx.target.db, created.id);
  const memory = await readSleepMeta(ctx.target.db, created.id);

  const identity = readVmIdentity(ctx.target.storage.resolveImpPaths(created.id));

  expect(atCut).toStrictEqual({ state: 'stopped', link: null, memory: null });

  expect({ sent, link, memory, identity }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    link: expect.any(Object),
    memory: expect.any(Object),
    identity: expect.any(Object),
  });
});

test('it removes the link, identity, memory and slot of a warm move that fails before its accept', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: MOVE_RECEIVE_KIND, name: 'create' },
  });

  const ctx = await setupTest({
    isShared: true,
    target: {
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
      wrapDatabase: killer.wrap,
    },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  void Promise.allSettled([ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer })]);

  await killer.stopped;

  const paths = ctx.target.storage.resolveImpPaths(created.id);

  const atCut = {
    link: await readGuestLink(ctx.target.db, created.id),
    memory: await readSleepMeta(ctx.target.db, created.id),
    identity: readVmIdentity(paths),
    slots: await listTakenSlots(ctx.target.db, ctx.target.now()),
  };

  // the accept then finds no sender it may call, so the move fails before any call reaches it
  await removeTrustedIssuer(ctx.target.db, 'source');

  await ctx.target.restartImpd();

  await waitFor(async () => {
    const tickets = await listMoveTickets(ctx.target.db);
    const holds = await ctx.countFetchHolds();

    expect({ tickets, holds }).toStrictEqual({ tickets: [], holds: 0 });
  });

  const after = {
    imp: await readImpById(ctx.target.db, created.id),
    link: await readGuestLink(ctx.target.db, created.id),
    memory: await readSleepMeta(ctx.target.db, created.id),
    identity: readVmIdentity(paths),
    slots: await listTakenSlots(ctx.target.db, ctx.target.now()),
  };

  expect(atCut).toStrictEqual({
    link: expect.any(Object),
    memory: expect.any(Object),
    identity: expect.any(Object),
    slots: new Set([created.slot]),
  });

  expect(after).toStrictEqual({
    imp: undefined,
    link: null,
    memory: null,
    identity: null,
    slots: new Set(),
  });
});
