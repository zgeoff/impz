import { expect, test } from 'bun:test';
import { readImpByName } from '../../platform/db/list-imps';
import { readMoveSend, updateMoveSendStep } from '../../platform/db/read-move-send';
import {
  TARGET_URL,
  createUbuntuImage,
  setupMoveHosts,
} from '../../test-utils/imp-ops/create-move-hosts';
import type { MoveHostsOptions } from '../../test-utils/imp-ops/create-move-hosts';
import { createStubPeerHost } from '../../test-utils/imp-ops/create-stub-peer-host';
import { runSql } from '../../test-utils/platform/run-sql';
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

test('it keeps both source copies and the send ticket when a resume names the ticket of another move', async () => {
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

  const one = await ctx.sourceApp.client.imps.create({ name: 'one', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.create({ name: 'two', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'one' });
  await ctx.sourceApp.client.imps.stop({ name: 'two' });
  await ctx.runMove('one');
  await ctx.runMove('two');

  state.isFailing = false;

  const sent = await readMoveSend(ctx.source.db, one.id);
  const other = await ctx.targetApp.client.moves.reissue({ name: 'two', from: ctx.sourceIssuer });

  const resuming = ctx.sourceApp.client.moves.resume({
    name: 'one',
    ticket: other.ticket,
    peer: ctx.targetIssuer,
  });

  expect(resuming).rejects.toThrow('this ticket belongs to another move');

  await Promise.allSettled([resuming]);

  const kept = await readMoveSend(ctx.source.db, one.id);
  const keptOne = await readImpByName(ctx.source.db, 'one');
  const keptTwo = await readImpByName(ctx.source.db, 'two');

  expect(keptOne).toBeDefined();
  expect(keptTwo).toBeDefined();
  expect(kept?.ticket).toBe(sent?.ticket);

  await ctx.sourceApp.client.moves.resume({ name: 'one' });

  const resumedOne = await readImpByName(ctx.source.db, 'one');

  expect(resumedOne).toBeUndefined();
});

test('it saves the replacement ticket and issuer of a resume that the target committed, before the copy goes', async () => {
  const state = { isFailing: true, isHolding: false };
  const holder: { run: (sql: string) => Promise<unknown> } = { run: () => Promise.resolve([]) };

  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      if (!request.url.endsWith('/move/commit')) {
        return forward();
      }

      if (state.isFailing) {
        return hosts.signAnswer(Response.json({ error: 'the answer was lost' }, { status: 500 }));
      }

      const answer = await forward();

      // the copy here cannot go once the target has committed
      await holder.run(
        "CREATE TRIGGER keep_imps BEFORE DELETE ON imps BEGIN SELECT RAISE(ABORT, 'kept'); END",
      );

      return answer;
    },
  });

  holder.run = (sql) => runSql(ctx.source.db, sql);

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  await runSql(ctx.source.db, "UPDATE move_sends SET peer_issuer = NULL, ticket = 'old.ticket'");

  const replacement = await ctx.targetApp.client.moves.reissue({
    name: 'dev',
    from: ctx.sourceIssuer,
  });

  state.isFailing = false;

  const resuming = ctx.sourceApp.client.moves.resume({
    name: 'dev',
    ticket: replacement.ticket,
    peer: ctx.targetIssuer,
  });

  expect(resuming).rejects.toThrow();

  await Promise.allSettled([resuming]);

  const send = await readMoveSend(ctx.source.db, created.id);

  expect({ ticket: send?.ticket, issuer: send?.peer_issuer }).toStrictEqual({
    ticket: replacement.ticket,
    issuer: ctx.targetIssuer,
  });
});

test('it keeps the mark of a send from before moves were signed, and says to resume it', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  await updateMoveSendStep(ctx.source.db, created.id, 'streaming', {
    peer_url: TARGET_URL,
    ticket: 'ticket-id.secret',
  });

  const aborting = ctx.sourceApp.client.moves.abort({ name: 'dev' });

  expect(aborting).rejects.toMatchObject({ code: 'CONFLICT' });

  await Promise.allSettled([aborting]);

  const kept = await readImpByName(ctx.source.db, 'dev');

  expect(kept?.moveState).toBe('sending');
});

test('it keeps the mark of a send from before moves were signed through a restart', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  await updateMoveSendStep(ctx.source.db, created.id, 'streaming', {
    peer_url: TARGET_URL,
    ticket: 'ticket-id.secret',
  });

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const kept = await readImpByName(ctx.source.db, 'dev');
  const send = await readMoveSend(ctx.source.db, created.id);

  expect(kept?.moveState).toBe('sending');
  expect(send?.error).toContain('began before moves were signed');
});

test('it commits nothing and keeps the copy when the saved receipt of a send is gone', async () => {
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

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  state.isFailing = false;

  await runSql(ctx.source.db, 'UPDATE move_sends SET receipt = NULL');

  const resuming = ctx.sourceApp.client.moves.resume({ name: 'dev' });

  expect(resuming).rejects.toThrow('no saved receipt');

  await Promise.allSettled([resuming]);

  const kept = await readImpByName(ctx.source.db, 'dev');

  expect(kept?.moveState).toBe('moved');
  expect(ctx.commits).toStrictEqual([]);
});
