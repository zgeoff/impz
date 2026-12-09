import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { listImages } from '../../platform/db/create-image';
import { readImpByName, updateImpMove } from '../../platform/db/list-imps';
import {
  listMoveTickets,
  removeMoveTickets,
  updateMoveTicket,
  writeMoveTicket,
} from '../../platform/db/read-move-ticket';
import { buildSignedPeerRequest } from '../../test-utils/imp-ops/build-signed-peer-request';
import {
  SOURCE_PEER,
  TARGET_URL,
  createUbuntuImage,
  setupMoveHosts,
} from '../../test-utils/imp-ops/create-move-hosts';
import type { MoveHostsOptions } from '../../test-utils/imp-ops/create-move-hosts';
import { createStubPeerHost } from '../../test-utils/imp-ops/create-stub-peer-host';
import { makeStubDroppedCommit } from '../../test-utils/imp-ops/make-stub-dropped-commit';
import { makeStubHeldMoveEnd } from '../../test-utils/imp-ops/make-stub-held-move-end';
import { stageMoveAwaitingCommit } from '../../test-utils/imp-ops/stage-move-awaiting-commit';
import { buildCommitGate } from '../../test-utils/platform/build-commit-gate';
import { buildTicketHeader } from './build-ticket-header';
import { MOVE_PART_HEADER } from './move-header';
import { signPeerRequest } from './sign-peer-request';

function setupTest(config: Readonly<MoveHostsOptions> = {}) {
  return setupMoveHosts(config);
}

test('it refuses a ticket for a sender that the target does not trust', async () => {
  const ctx = await setupTest();

  await ctx.targetApp.client.hosts.untrust({ name: 'source' });

  expect(
    ctx.targetApp.client.moves.receive({ from: ctx.sourceIssuer, name: 'dev', bytes: 1024 }),
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

test('it answers a receive that names no sending host with a bad request', async () => {
  const ctx = await setupTest();

  expect(ctx.targetApp.client.moves.receive({ name: 'dev', bytes: 1024 })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('it refuses a trusted host that presents a ticket made for another host', async () => {
  const ctx = await setupTest();
  const third = await createStubPeerHost([]);

  await ctx.targetApp.client.hosts.trust({ name: 'third', key: third.key });

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  const headers = signPeerRequest(third.signer, {
    url: `${TARGET_URL}/move/commit`,
    headers: buildTicketHeader(ticket.ticket),
  });

  const response = await ctx.target.moves.respond(
    new Request(`${TARGET_URL}/move/commit`, { method: 'POST', headers }),
    SOURCE_PEER,
  );

  expect(response.status).toBe(403);
});

test('it refuses a signed commit sent again after a restart, as a replay', async () => {
  const seen: Request[] = [];

  const ctx = await setupTest({
    hook: (request, forward) => {
      if (request.url.endsWith('/move/commit')) {
        seen.push(request);
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.target.restartImpd();

  const [commit] = seen;

  invariant(commit !== undefined, 'the source sent a commit');

  const again = await ctx.target.moves.respond(
    new Request(commit.url, { method: 'POST', headers: commit.headers }),
    SOURCE_PEER,
  );

  const body: unknown = await again.json();

  expect(again.status).toBe(409);
  expect(body).toMatchObject({ message: 'this request was sent before' });
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it reaches no image, receipt or imp for a part whose last byte changed after it was signed', async () => {
  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      if (
        !request.url.endsWith('/move/receive') ||
        request.headers.get('x-imp-move-part') !== '0'
      ) {
        return forward();
      }

      const buffer = await request.arrayBuffer();

      const bytes = new Uint8Array(buffer);

      bytes.set([(bytes.at(-1) ?? 0) ^ 0xff], bytes.length - 1);

      return hosts.respond(
        new Request(request.url, { method: 'POST', headers: request.headers, body: bytes }),
      );
    },
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const images = await listImages(ctx.target.db);
  const staged = await readImpByName(ctx.target.db, 'dev');
  const tickets = await listMoveTickets(ctx.target.db);

  expect(status.error).toContain('does not match its Content-Digest');
  expect(images).toStrictEqual([]);
  expect(staged).toBeUndefined();
  expect(tickets.filter((ticket) => ticket.receipt !== null)).toStrictEqual([]);
});

test('it writes no receipt and removes the staged imp when the finish of a whole stream fails its digest', async () => {
  const receipts: (string | null)[] = [];

  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      if (request.headers.get('x-imp-move-finish') !== '1') {
        return forward();
      }

      const response = await hosts.respond(
        new Request(request.url, {
          method: 'POST',
          headers: request.headers,
          body: new Uint8Array([1]),
        }),
      );

      const tickets = await listMoveTickets(hosts.target.db);

      receipts.push(...tickets.map((ticket) => ticket.receipt));

      return response;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('does not match its Content-Digest');
  expect(receipts).toStrictEqual([null]);
  expect(staged).toBeUndefined();
  expect(ctx.commits).toStrictEqual([]);
});

test('it commits once when one signed commit arrives twice at the same moment', async () => {
  const statuses: number[] = [];

  const ctx = await setupTest({
    hook: async (request, forward) => {
      if (!request.url.endsWith('/move/commit')) {
        return forward();
      }

      const [first, second] = await Promise.all([forward(), forward()]);

      statuses.push(first.status, second.status);

      return first.status === 200 ? first : second;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(statuses.toSorted((left, right) => left - right)).toStrictEqual([200, 409]);
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it lets an abort that took the imp lock first win over a commit queued behind it', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);

  const release = Promise.withResolvers<undefined>();
  const holding = ctx.target.imps.lockImpId(staged.impId, () => release.promise);

  const aborting = ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/abort`, {
      headers: buildTicketHeader(staged.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  await waitFor(() => {
    expect(ctx.target.impd.imps.countLockQueue(staged.impId)).toBe(2);
  });

  const committing = ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/commit`, {
      headers: buildTicketHeader(staged.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  await waitFor(() => {
    expect(ctx.target.impd.imps.countLockQueue(staged.impId)).toBe(3);
  });

  release.resolve(undefined);

  await holding;

  const [aborted, committed] = await Promise.all([aborting, committing]);
  const left = await readImpByName(ctx.target.db, 'dev');

  expect([aborted.status, committed.status]).toStrictEqual([200, 409]);
  expect(left).toBeUndefined();
  expect(ctx.commits).toStrictEqual([]);
});

test('it keeps the committed imp when an abort queued behind its commit reaches the lock after it', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);

  const release = Promise.withResolvers<undefined>();
  const holding = ctx.target.imps.lockImpId(staged.impId, () => release.promise);

  const committing = ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/commit`, {
      headers: buildTicketHeader(staged.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  await waitFor(() => {
    expect(ctx.target.impd.imps.countLockQueue(staged.impId)).toBe(2);
  });

  const aborting = ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/abort`, {
      headers: buildTicketHeader(staged.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  await waitFor(() => {
    expect(ctx.target.impd.imps.countLockQueue(staged.impId)).toBe(3);
  });

  release.resolve(undefined);

  await holding;

  const [committed, aborted] = await Promise.all([committing, aborting]);
  const abortBody: unknown = await aborted.json();
  const left = await readImpByName(ctx.target.db, 'dev');

  expect([committed.status, aborted.status]).toStrictEqual([200, 200]);
  expect(abortBody).toMatchObject({ isCommitted: true, impId: staged.impId });
  expect(left).toMatchObject({ id: staged.impId, moveState: null });
});

test('it refuses a commit whose ticket names a staged copy that another ticket owns, and keeps the copy staged', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);

  const other = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'other',
    bytes: 1,
  });

  const rows = await listMoveTickets(ctx.target.db);

  const otherRow = rows.find((row) => row.name === 'other');

  invariant(otherRow !== undefined, 'the target recorded the other ticket');

  await updateMoveTicket(ctx.target.db, otherRow.id, {
    imp_id: staged.impId,
    receipt: '{}',
    commit_until: ctx.target.now() + 600_000,
  });

  const committed = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/commit`, {
      headers: buildTicketHeader(other.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  const left = await readImpByName(ctx.target.db, 'dev');

  expect(committed.status).toBe(409);
  expect(left).toMatchObject({ id: staged.impId, moveState: 'receiving' });
});

test("it removes only its own ticket on an abort whose ticket names another ticket's staged copy", async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);
  const [owner] = await listMoveTickets(ctx.target.db);

  invariant(owner !== undefined, 'the target recorded the staging ticket');

  const other = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'other',
    bytes: 1,
  });

  const rows = await listMoveTickets(ctx.target.db);

  const otherRow = rows.find((row) => row.name === 'other');

  invariant(otherRow !== undefined, 'the target recorded the other ticket');

  await updateMoveTicket(ctx.target.db, otherRow.id, { imp_id: staged.impId });

  const aborted = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/abort`, {
      headers: buildTicketHeader(other.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  const tickets = await listMoveTickets(ctx.target.db);
  const left = await readImpByName(ctx.target.db, 'dev');

  expect(aborted.status).toBe(200);
  expect(tickets.map((row) => row.id)).toStrictEqual([owner.id]);
  expect(left).toMatchObject({ id: staged.impId, moveState: 'receiving' });
});

test('it refuses a commit by a ticket whose imp ID another ticket committed', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);

  const other = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'other',
    bytes: 1,
  });

  const rows = await listMoveTickets(ctx.target.db);

  const otherRow = rows.find((row) => row.name === 'other');

  invariant(otherRow !== undefined, 'the target recorded the other ticket');

  await updateMoveTicket(ctx.target.db, otherRow.id, {
    imp_id: staged.impId,
    receipt: '{}',
    commit_until: ctx.target.now() + 600_000,
  });

  await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/commit`, {
      headers: buildTicketHeader(staged.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  const committed = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/commit`, {
      headers: buildTicketHeader(other.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  expect(committed.status).toBe(409);
});

test('it answers not committed to an abort by a ticket whose imp ID another ticket committed', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);

  const other = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'other',
    bytes: 1,
  });

  const rows = await listMoveTickets(ctx.target.db);

  const otherRow = rows.find((row) => row.name === 'other');

  invariant(otherRow !== undefined, 'the target recorded the other ticket');

  await updateMoveTicket(ctx.target.db, otherRow.id, { imp_id: staged.impId });

  await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/commit`, {
      headers: buildTicketHeader(staged.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  const aborted = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/abort`, {
      headers: buildTicketHeader(other.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  const body: unknown = await aborted.json();
  const kept = await readImpByName(ctx.target.db, 'dev');

  expect(aborted.status).toBe(200);
  expect(body).toStrictEqual({ isCommitted: false });
  expect(kept).toMatchObject({ id: staged.impId, moveState: null });
});

test('it removes the staged copy and the ticket it was reissued from on an abort that carries the reissued ticket', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await stageMoveAwaitingCommit(ctx);

  const reissued = await ctx.targetApp.client.moves.reissue({
    name: 'dev',
    from: ctx.sourceIssuer,
  });

  const aborted = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/abort`, {
      headers: buildTicketHeader(reissued.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  const left = await readImpByName(ctx.target.db, 'dev');
  const tickets = await listMoveTickets(ctx.target.db);

  expect(aborted.status).toBe(200);
  expect(left).toBeUndefined();
  expect(tickets).toStrictEqual([]);
});

test('it keeps a ticket of another move that names the same imp ID when the owner of the staged copy aborts', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);

  await ctx.targetApp.client.moves.receive({ from: ctx.sourceIssuer, name: 'other', bytes: 1 });

  const rows = await listMoveTickets(ctx.target.db);

  const otherRow = rows.find((row) => row.name === 'other');

  invariant(otherRow !== undefined, 'the target recorded the other ticket');

  await updateMoveTicket(ctx.target.db, otherRow.id, { imp_id: staged.impId });

  const aborted = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/abort`, {
      headers: buildTicketHeader(staged.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  const tickets = await listMoveTickets(ctx.target.db);

  expect(aborted.status).toBe(200);
  expect(tickets.map((row) => row.id)).toStrictEqual([otherRow.id]);
});

test('it reissues the receipt of the ticket that staged the copy, not one an earlier move left', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);
  const [owner] = await listMoveTickets(ctx.target.db);

  invariant(owner !== undefined, 'the target recorded the staging ticket');

  await ctx.targetApp.client.moves.receive({ from: ctx.sourceIssuer, name: 'other', bytes: 1 });

  const rows = await listMoveTickets(ctx.target.db);

  const otherRow = rows.find((row) => row.name === 'other');

  invariant(otherRow !== undefined, 'the target recorded the other ticket');

  // the leftover sits before the owner in the table, as an earlier move's ticket would
  await removeMoveTickets(ctx.target.db, owner.id, null);
  await updateMoveTicket(ctx.target.db, otherRow.id, { imp_id: staged.impId, receipt: 'stale' });
  await writeMoveTicket(ctx.target.db, owner);

  await ctx.targetApp.client.moves.reissue({ name: 'dev', from: ctx.sourceIssuer });

  const after = await listMoveTickets(ctx.target.db);

  const reissued = after.find((row) => row.id !== owner.id && row.id !== otherRow.id);

  expect(reissued?.receipt).toBe(owner.receipt);
});

test('it refuses a reissue queued behind an abort, so no ticket comes back for a removed copy', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);

  const release = Promise.withResolvers<undefined>();
  const holding = ctx.target.imps.lockImpId(staged.impId, () => release.promise);

  const aborting = ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/abort`, {
      headers: buildTicketHeader(staged.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  await waitFor(() => {
    expect(ctx.target.impd.imps.countLockQueue(staged.impId)).toBe(2);
  });

  const reissuing = ctx.targetApp.client.moves.reissue({ name: 'dev', from: ctx.sourceIssuer });

  await waitFor(() => {
    expect(ctx.target.impd.imps.countLockQueue(staged.impId)).toBe(3);
  });

  release.resolve(undefined);

  await holding;
  await aborting;

  const tickets = await listMoveTickets(ctx.target.db);

  expect(reissuing).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(tickets).toStrictEqual([]);
});

test('it refuses a commit that waited on the imp lock while its host was untrusted, and keeps the staged copy', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);

  const release = Promise.withResolvers<undefined>();
  const holding = ctx.target.imps.lockImpId(staged.impId, () => release.promise);

  const committing = ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/commit`, {
      headers: buildTicketHeader(staged.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  await waitFor(() => {
    expect(ctx.target.impd.imps.countLockQueue(staged.impId)).toBe(2);
  });

  await ctx.targetApp.client.hosts.untrust({ name: 'source' });

  release.resolve(undefined);

  await holding;

  const committed = await committing;
  const left = await readImpByName(ctx.target.db, 'dev');
  const kept = await readImpByName(ctx.source.db, 'dev');

  expect(committed.status).toBe(401);
  expect(left).toMatchObject({ id: staged.impId, moveState: 'receiving' });
  expect(kept?.moveState).toBe('moved');
  expect(ctx.commits).toStrictEqual([]);
});

test('it fails the stream of a host that the target stops trusting while the stream is open', async () => {
  const held = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    hook: makeStubHeldMoveEnd(() => {
      held.resolve(undefined);
    }),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const info = await ctx.targetApp.client.system.info();
  const facts = await ctx.targetApp.client.moves.facts();

  const plan = await ctx.sourceApp.client.moves.prepare({
    name: 'dev',
    targetStorage: info.storage.backend,
    target: facts,
  });

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: plan.bytes,
  });

  await ctx.sourceApp.client.moves.send({
    name: 'dev',
    to: ticket.peerUrl,
    ticket: ticket.ticket,
    peer: ctx.targetIssuer,
  });

  await held.promise;

  const staged = await waitFor(async () => {
    const found = await readImpByName(ctx.target.db, 'dev');

    return found ?? Promise.reject(new Error('the staged imp is not there yet'));
  });

  await ctx.targetApp.client.hosts.untrust({ name: 'source' });

  await waitFor(async () => {
    const left = await readImpByName(ctx.target.db, 'dev');

    expect(left).toBeUndefined();
  });

  const aborting = ctx.sourceApp.client.moves.abort({ name: 'dev' });

  await Promise.allSettled([aborting]);

  expect(staged).toBeDefined();
});

test('it keeps the imp that a commit made between the two steps of an abort', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(ctx);

  const release = Promise.withResolvers<undefined>();
  const holding = ctx.target.imps.lockImpId(staged.impId, () => release.promise);

  const aborting = ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/abort`, {
      headers: buildTicketHeader(staged.ticket),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  await waitFor(() => {
    expect(ctx.target.impd.imps.countLockQueue(staged.impId)).toBe(2);
  });

  // queued behind the abort's first step and ahead of its second, which asks for the lock after
  const committing = ctx.target.imps.lockImpId(staged.impId, () =>
    updateImpMove(ctx.target.db, staged.impId, null),
  );

  await waitFor(() => {
    expect(ctx.target.impd.imps.countLockQueue(staged.impId)).toBe(3);
  });

  release.resolve(undefined);

  await holding;
  await committing;

  const aborted = await aborting;
  const left = await readImpByName(ctx.target.db, 'dev');

  expect(aborted.status).toBe(200);
  expect(left).toMatchObject({ id: staged.impId, moveState: null });
});

test('it fails the stream of a host untrusted after its ticket claim commits and before the claim returns', async () => {
  const gate = buildCommitGate('move_tickets');
  const firstParts: unknown[] = [];

  const ctx = await setupTest({
    target: { wrapDatabase: gate.wrap },
    hook: async (request, forward) => {
      const response = await forward();

      if (request.headers.get(MOVE_PART_HEADER) === '0') {
        const body: unknown = await response.clone().json();

        firstParts.push({ status: response.status, body });
      }

      return response;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const moving = ctx.runMove('dev');

  await gate.reached;

  await ctx.targetApp.client.hosts.untrust({ name: 'source' });

  gate.release();

  await moving;

  const staged = await readImpByName(ctx.target.db, 'dev');

  expect(firstParts).toStrictEqual([
    {
      status: 401,
      body: expect.objectContaining({ message: 'the sending host is not trusted any more' }),
    },
  ]);

  expect(staged).toBeUndefined();
});

test('it leaves no staged copy when the host is untrusted before the first part reaches the target', async () => {
  const holder: { untrust: () => Promise<unknown> } = { untrust: () => Promise.resolve() };

  const ctx = await setupTest({
    hook: async (request, forward) => {
      const isFirstPart =
        request.url.endsWith('/move/receive') && request.headers.get(MOVE_PART_HEADER) === '0';

      if (isFirstPart) {
        await holder.untrust();
      }

      return forward();
    },
  });

  holder.untrust = () => ctx.targetApp.client.hosts.untrust({ name: 'source' });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  await waitFor(async () => {
    const left = await readImpByName(ctx.target.db, 'dev');

    expect(left).toBeUndefined();
  });

  expect(status.isDone).toBe(false);
});
