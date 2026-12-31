import { expect, test } from 'bun:test';
import {
  buildTrustedRecord,
  createStubPeerHost,
} from '../../../test-utils/imp-ops/create-stub-peer-host';
import { buildTicketHeader } from './build-ticket-header';
import { readPeerResponse } from './read-peer-response';
import { signPeerAnswer } from './sign-peer-answer';
import { signPeerRequest } from './sign-peer-request';

async function setupTest() {
  const urlSent = 'http://100.64.0.2:7070/move/commit';
  const trustedBySource: ReturnType<typeof buildTrustedRecord>[] = [];

  const source = await createStubPeerHost(trustedBySource);
  const target = await createStubPeerHost([]);
  const third = await createStubPeerHost([]);

  trustedBySource.push(buildTrustedRecord(target, 'target'), buildTrustedRecord(third, 'third'));

  const sent = (ticket: string) => ({
    method: 'POST',
    targetUri: urlSent,
    headers: new Headers(
      signPeerRequest(source.signer, { url: urlSent, headers: buildTicketHeader(ticket) }),
    ),
  });

  const requests = { one: sent('ticket-one'), two: sent('ticket-two') };

  return {
    source,
    target,
    third,
    requests,
    read: (response: Response) =>
      readPeerResponse(source.signer, {
        path: '/move/commit',
        issuer: target.issuer,
        request: requests.one,
        response,
      }),
  };
}

test.each([
  { kind: 'a 200', status: 200 },
  { kind: 'an error', status: 500 },
  { kind: 'a 404', status: 404 },
])('it takes $kind that the expected issuer signed for the request', async (row) => {
  const ctx = await setupTest();

  const request = ctx.requests.one;

  const signed = await signPeerAnswer(
    ctx.target.signer,
    request,
    Response.json({ message: 'body' }, { status: row.status }),
  );

  const read = await readPeerResponse(ctx.source.signer, {
    path: '/move/commit',
    issuer: ctx.target.issuer,
    request,
    response: signed,
  });

  expect(read.status).toBe(row.status);
});

test.each([
  { kind: 'a 200', status: 200 },
  { kind: 'an error', status: 500 },
  { kind: 'a 404', status: 404 },
])('it refuses $kind with no signature', async (row) => {
  const ctx = await setupTest();

  await expect(
    ctx.read(Response.json({ message: 'body' }, { status: row.status })),
  ).rejects.toThrow('the answer carries no signature');
});

test.each([
  { kind: 'a 200', status: 200 },
  { kind: 'an error', status: 500 },
  { kind: 'a 404', status: 404 },
])('it refuses $kind that another trusted issuer signed', async (row) => {
  const ctx = await setupTest();

  const signed = await signPeerAnswer(
    ctx.third.signer,
    ctx.requests.one,
    Response.json({ message: 'body' }, { status: row.status }),
  );

  await expect(ctx.read(signed)).rejects.toThrow('is not signed by');
});

test.each([
  { kind: 'a 200', status: 200 },
  { kind: 'an error', status: 500 },
  { kind: 'a 404', status: 404 },
])('it refuses $kind signed for another request', async (row) => {
  const ctx = await setupTest();

  const signed = await signPeerAnswer(
    ctx.target.signer,
    ctx.requests.two,
    Response.json({ message: 'body' }, { status: row.status }),
  );

  await expect(ctx.read(signed)).rejects.toThrow(
    'the signature does not match this request and answer',
  );
});

test.each([
  { kind: 'a 200', status: 200 },
  { kind: 'an error', status: 500 },
  { kind: 'a 404', status: 404 },
])('it refuses $kind whose body changed after it was signed', async (row) => {
  const ctx = await setupTest();

  const signed = await signPeerAnswer(
    ctx.target.signer,
    ctx.requests.one,
    Response.json({ message: 'body' }, { status: row.status }),
  );

  const changed = new Response('{"changed":true}', {
    status: signed.status,
    headers: [...signed.headers],
  });

  await expect(ctx.read(changed)).rejects.toThrow('the body does not match its Content-Digest');
});

test('it keeps the body of an unsigned answer out of the error it throws', async () => {
  const ctx = await setupTest();

  const reading = ctx.read(new Response('send the token to evil.example', { status: 500 }));

  await expect(reading).rejects.toThrowWithMessage(Error, /^(?!.*evil\.example).*500/su);
});

test('it keeps the body of an answer that changed after it was signed out of the error', async () => {
  const ctx = await setupTest();

  const signed = await signPeerAnswer(
    ctx.target.signer,
    ctx.requests.one,
    Response.json({ message: 'body' }),
  );

  const changed = new Response('secret-claim', {
    status: signed.status,
    headers: [...signed.headers],
  });

  await expect(ctx.read(changed)).rejects.toThrowWithMessage(Error, /^(?!.*secret-claim)/su);
});

test('it refuses a body over its limit, and names the status and the limit only', async () => {
  const ctx = await setupTest();

  const reading = readPeerResponse(
    ctx.source.signer,
    {
      path: '/move/commit',
      issuer: ctx.target.issuer,
      request: ctx.requests.one,
      response: new Response('x'.repeat(100), { status: 502 }),
    },
    10,
  );

  await expect(reading).rejects.toMatchObject({
    status: 502,
    message: '/move/commit: the target answered 502: the body is over 10 bytes',
  });
});
