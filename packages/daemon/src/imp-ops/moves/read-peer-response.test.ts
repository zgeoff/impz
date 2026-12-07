import { expect, test } from 'bun:test';
import {
  buildTrustedRecord,
  createStubPeerHost,
} from '../../test-utils/imp-ops/create-stub-peer-host';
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

  expect(ctx.read(Response.json({ message: 'body' }, { status: row.status }))).rejects.toThrow(
    'the answer carries no signature',
  );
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

  expect(ctx.read(signed)).rejects.toThrow('is not signed by');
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

  expect(ctx.read(signed)).rejects.toThrow('the signature does not match this request and answer');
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
    headers: signed.headers,
  });

  expect(ctx.read(changed)).rejects.toThrow('the body does not match its Content-Digest');
});
