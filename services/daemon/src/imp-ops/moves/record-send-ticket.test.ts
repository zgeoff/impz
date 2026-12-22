import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { createImp, updateImpMove } from '../../platform/db/list-imps';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { runSql } from '../../test-utils/platform/run-sql';

async function setupTest() {
  const peer = await createSetPeer();

  return {
    peer,
    createImp: () => createImp(peer.source.db, buildMockNewImp({ id: 'imp-a', name: 'imp-a' })),
    markSending: () => updateImpMove(peer.source.db, 'imp-a', 'sending'),
    publishSet: (name: string) =>
      peer.source.sets.publishSet({
        name,
        repository: 'peer',
        artifactIds: [],
        holder: `set:${name}`,
        annotations: {},
      }),
    record: (input: { ticket?: string; peerIssuer?: string; impId?: string } = {}) =>
      peer.tickets.record({
        impId: input.impId ?? 'imp-a',
        peerIssuer: input.peerIssuer ?? peer.receiverHost.issuer,
        ticket: input.ticket ?? 't1.secret',
      }),
    readTicket: (id: string) => readSendTicket(peer.source.db, id),
  };
}

test('it stores the hash of the secret and an open phase for a sending imp with a published set', async () => {
  const ctx = await setupTest();

  await ctx.createImp();
  await ctx.markSending();
  await ctx.publishSet('move/t1');
  await ctx.record();

  const ticket = await ctx.readTicket('t1');

  expect(ticket).toStrictEqual({
    id: 't1',
    secret_sha256: hashSecret('secret').toString('hex'),
    imp_id: 'imp-a',
    imp_name: 'imp-a',
    imp_project: null,
    peer_issuer: ctx.peer.receiverHost.issuer,
    set_name: 'move/t1',
    phase: 'open',
    issued_at: ctx.peer.source.clock.now(),
    expires_at: ctx.peer.source.clock.now() + 24 * 60 * 60 * 1000,
    done_requested_at: null,
    done_at: null,
    outcome: null,
  });
});

test('it refuses an imp that is not marked sending', async () => {
  const ctx = await setupTest();

  await ctx.createImp();
  await ctx.publishSet('move/t1');

  const recording = ctx.record();

  await expect(recording).rejects.toMatchObject({ code: 'CONFLICT' });

  await Promise.allSettled([recording]);
});

test('it refuses an imp that does not exist', async () => {
  const ctx = await setupTest();

  await ctx.publishSet('move/t1');

  const recording = ctx.record({ impId: 'no-such-imp' });

  await expect(recording).rejects.toMatchObject({ code: 'NOT_FOUND' });

  await Promise.allSettled([recording]);
});

test('it refuses a peer that this host does not trust', async () => {
  const ctx = await setupTest();

  await ctx.createImp();
  await ctx.markSending();
  await ctx.publishSet('move/t1');

  const recording = ctx.record({ peerIssuer: ctx.peer.outsider.issuer });

  await expect(recording).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  await Promise.allSettled([recording]);
});

test('it refuses a ticket whose set is not published', async () => {
  const ctx = await setupTest();

  await ctx.createImp();
  await ctx.markSending();

  const recording = ctx.record();

  await expect(recording).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  await Promise.allSettled([recording]);
});

test('it refuses a second ticket for an imp that has one', async () => {
  const ctx = await setupTest();

  await ctx.createImp();
  await ctx.markSending();
  await ctx.publishSet('move/t1');
  await ctx.publishSet('move/t2');
  await ctx.record();

  const recording = ctx.record({ ticket: 't2.other' });

  await expect(recording).rejects.toMatchObject({ code: 'CONFLICT' });

  await Promise.allSettled([recording]);
});

test('it records a new ticket for an imp whose earlier ticket was aborted', async () => {
  const ctx = await setupTest();

  await ctx.createImp();
  await ctx.markSending();
  await ctx.publishSet('move/t1');
  await ctx.publishSet('move/t2');
  await ctx.record();

  const earlier = await ctx.peer.tickets.readImpTicket('imp-a');

  invariant(earlier, 'the ticket is open');

  await ctx.peer.tickets.abortTicket(earlier, 'any-time');
  await ctx.markSending();
  await ctx.record({ ticket: 't2.other' });

  const ticket = await ctx.readTicket('t2');

  expect(ticket?.phase).toBe('open');
});

test('it refuses a ticket that is not <id>.<secret>', async () => {
  const ctx = await setupTest();

  await ctx.createImp();
  await ctx.markSending();

  const recording = ctx.record({ ticket: 'nodot' });

  await expect(recording).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  await Promise.allSettled([recording]);
});

test('it records no ticket when the insert writes no row', async () => {
  const ctx = await setupTest();

  await ctx.createImp();
  await ctx.markSending();
  await ctx.publishSet('move/t1');

  await runSql(
    ctx.peer.source.db,
    'CREATE TRIGGER skip_ticket BEFORE INSERT ON move_send_tickets BEGIN SELECT RAISE(IGNORE); END',
  );

  const recording = ctx.record();

  await expect(recording).rejects.toThrow();

  await Promise.allSettled([recording]);
});
