import { expect, test } from 'bun:test';
import { readImpByName } from '../../platform/db/list-imps';
import {
  TARGET_URL,
  createUbuntuImage,
  setupMoveHosts,
} from '../../test-utils/imp-ops/create-move-hosts';
import type { MoveHostsOptions } from '../../test-utils/imp-ops/create-move-hosts';
import { createStubPeerHost } from '../../test-utils/imp-ops/create-stub-peer-host';
import { signPeerAnswer } from './sign-peer-answer';

function setupTest(config: Readonly<MoveHostsOptions> = {}) {
  return setupMoveHosts(config);
}

test('it refuses a send to a target that the source does not trust', async () => {
  const ctx = await setupTest();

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

  await ctx.sourceApp.client.hosts.untrust({ name: 'target' });

  expect(
    ctx.sourceApp.client.moves.send({
      name: 'dev',
      to: ticket.peerUrl,
      ticket: ticket.ticket,
      peer: ctx.targetIssuer,
    }),
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

test('it answers a send that names no target host with a bad request', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  expect(
    ctx.sourceApp.client.moves.send({ name: 'dev', to: TARGET_URL, ticket: 'ticket-id.secret' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it ends a move whose target answers with no signature', async () => {
  const ctx = await setupTest({
    hook: async (request, forward) => {
      const answer = await forward();

      if (!request.url.endsWith('/move/offer')) {
        return answer;
      }

      const text = await answer.text();

      return new Response(text, { status: answer.status });
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status.isDone).toBe(false);
  expect(status.error).toContain('the answer carries no signature');
});

test('it ends a move whose target answer changed after it was signed', async () => {
  const ctx = await setupTest({
    hook: async (request, forward) => {
      const answer = await forward();

      if (!request.url.endsWith('/move/offer')) {
        return answer;
      }

      const text = await answer.text();

      return new Response(text.replace('false', 'true'), {
        status: answer.status,
        headers: answer.headers,
      });
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status.isDone).toBe(false);
  expect(status.error).toContain('the body does not match its Content-Digest');
});

test('it ends a move whose target answer a host the source does not trust signed', async () => {
  const stranger = await createStubPeerHost([]);

  const ctx = await setupTest({
    hook: async (request, forward) => {
      const answer = await forward();

      if (!request.url.endsWith('/move/offer')) {
        return answer;
      }

      const text = await answer.text();

      return signPeerAnswer(
        stranger.signer,
        { method: 'POST', targetUri: request.url, headers: request.headers },
        new Response(text, { status: answer.status }),
      );
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status.isDone).toBe(false);
  expect(status.error).toContain('is not signed by');
});

test('it keeps the copy on the source when a resume names the ticket of another move', async () => {
  const state = { isFailing: true };

  const ctx = await setupTest({
    hook: (request, forward, hosts) => {
      if (!state.isFailing || !request.url.endsWith('/move/commit')) {
        return forward();
      }

      return hosts.signAnswer(Response.json({ error: 'the answer was lost' }, { status: 500 }));
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'one', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.create({ name: 'two', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'one' });
  await ctx.sourceApp.client.imps.stop({ name: 'two' });
  await ctx.runMove('one');
  await ctx.runMove('two');

  state.isFailing = false;

  const other = await ctx.targetApp.client.moves.reissue({ name: 'two', from: ctx.sourceIssuer });

  const resuming = ctx.sourceApp.client.moves.resume({
    name: 'one',
    ticket: other.ticket,
    peer: ctx.targetIssuer,
  });

  expect(resuming).rejects.toThrow('this ticket belongs to another move');

  await Promise.allSettled([resuming]);

  const kept = await readImpByName(ctx.source.db, 'one');

  expect(kept).toBeDefined();
});
