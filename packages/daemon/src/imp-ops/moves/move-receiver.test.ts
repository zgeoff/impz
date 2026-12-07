import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { readImpByName } from '../../platform/db/list-imps';
import { readMoveTicket } from '../../platform/db/read-move-ticket';
import { buildSignedPeerRequest } from '../../test-utils/imp-ops/build-signed-peer-request';
import {
  SOURCE_PEER,
  TARGET_URL,
  createUbuntuImage,
  setupMoveHosts,
} from '../../test-utils/imp-ops/create-move-hosts';
import type { MoveHostsOptions } from '../../test-utils/imp-ops/create-move-hosts';
import { createStubPeerHost } from '../../test-utils/imp-ops/create-stub-peer-host';
import { makeStubHeldMoveEnd } from '../../test-utils/imp-ops/make-stub-held-move-end';
import { buildTicketHeader } from './build-ticket-header';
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

test('it refuses a copy of a request that it took before a restart', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  const request = buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/offer`, {
    headers: { ...buildTicketHeader(ticket.ticket), 'content-type': 'application/json' },
    body: JSON.stringify({ imageDigest: 'sha256:abc' }),
  });

  const copy = new Request(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify({ imageDigest: 'sha256:abc' }),
  });

  const first = await ctx.target.moves.respond(request, SOURCE_PEER);

  await ctx.target.restartImpd();

  const second = await ctx.target.moves.respond(copy, SOURCE_PEER);
  const body: unknown = await second.json();

  expect(first.status).toBe(200);
  expect(second.status).toBe(401);
  expect(body).toMatchObject({ message: 'this request was sent before' });
});

test('it stages nothing for a part whose last byte changed after it was signed', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  const signed = buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/receive`, {
    headers: { ...buildTicketHeader(ticket.ticket), 'x-imp-move-part': '0' },
    body: new Uint8Array([1, 2, 3, 4]),
  });

  const response = await ctx.target.moves.respond(
    new Request(signed.url, {
      method: 'POST',
      headers: signed.headers,
      body: new Uint8Array([1, 2, 3, 5]),
    }),
    SOURCE_PEER,
  );

  const [ticketId = ''] = ticket.ticket.split('.');

  const row = await readMoveTicket(ctx.target.db, ticketId);
  const staged = await readImpByName(ctx.target.db, 'dev');

  expect(response.status).toBe(400);
  expect(row?.stream_used_at).toBeNull();
  expect(staged).toBeUndefined();
});

test('it commits once when two commits for one ticket arrive at the same moment', async () => {
  const ctx = await setupTest({
    hook: async (request, forward) => {
      if (!request.url.endsWith('/move/commit')) {
        return forward();
      }

      const again = () =>
        new Request(request.url, {
          method: 'POST',
          headers: buildTicketHeader(request.headers.get('imp-move-ticket') ?? ''),
        });

      const answers = await Promise.all([forward(again()), forward(again())]);

      return answers[0];
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(ctx.commits).toStrictEqual(['dev']);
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
