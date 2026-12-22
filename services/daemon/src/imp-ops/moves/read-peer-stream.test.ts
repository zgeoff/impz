import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  buildTrustedRecord,
  createStubPeerHost,
} from '../../test-utils/imp-ops/create-stub-peer-host';
import { createStubStartTimer } from '../../test-utils/imp-ops/create-stub-start-timer';
import { buildTicketHeader } from './build-ticket-header';
import { readPeerStream } from './read-peer-stream';
import { signPeerRequest } from './sign-peer-request';
import { signPeerStream } from './sign-peer-stream';

async function setupTest() {
  const url = 'http://100.64.0.2:7070/move/set/blob/x';
  const trustedBySource: ReturnType<typeof buildTrustedRecord>[] = [];

  const source = await createStubPeerHost(trustedBySource);
  const target = await createStubPeerHost([]);

  trustedBySource.push(buildTrustedRecord(target, 'target'));

  const request = {
    method: 'GET',
    targetUri: url,
    headers: new Headers(
      signPeerRequest(source.signer, { method: 'GET', url, headers: buildTicketHeader('t.s') }),
    ),
  };

  const timers = createStubStartTimer();

  const bytes = new TextEncoder().encode('the blob');

  const hex = createHash('sha256').update(bytes).digest('hex');

  const read = (response: Response, expectedHex = hex) =>
    readPeerStream(source.signer, {
      path: '/move/set/blob/x',
      issuer: target.issuer,
      request,
      response,
      sha256Hex: expectedHex,
      idle: { delayMs: 60_000, startTimer: timers.startTimer, abort: () => {} },
    });

  const sign = (body: string, signedHex = hex) =>
    signPeerStream(target.signer, request, new Response(body), signedHex);

  return { read, sign, hex, timers };
}

test('it returns the body of an answer that the issuer signed for the requested blob', async () => {
  const ctx = await setupTest();
  const answer = await ctx.read(ctx.sign('the blob'));
  const text = await answer.text();

  expect(text).toBe('the blob');
});

test('it refuses an answer signed for another blob than the request named', async () => {
  const ctx = await setupTest();

  const reading = ctx.read(ctx.sign('the blob', 'ab'.repeat(32)));

  await expect(reading).rejects.toThrow('not signed for the blob');

  await Promise.allSettled([reading]);
});

test('it refuses an answer with no signature', async () => {
  const ctx = await setupTest();

  const reading = ctx.read(new Response('the blob'));

  await expect(reading).rejects.toThrow('the answer carries no signature');

  await Promise.allSettled([reading]);
});
