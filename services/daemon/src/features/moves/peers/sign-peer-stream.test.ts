import { expect, test } from 'bun:test';
import { createStubPeerHost } from '../../../test-utils/features/create-stub-peer-host';
import { buildTicketHeader } from './build-ticket-header';
import { signPeerRequest } from './sign-peer-request';
import { signPeerStream } from './sign-peer-stream';

test('it signs the headers with a Content-Digest of the hex, before the body yields a byte', async () => {
  const host = await createStubPeerHost([]);

  const url = 'http://100.64.0.2:7070/move/set/blob/x';

  const request = {
    method: 'GET',
    targetUri: url,
    headers: new Headers(
      signPeerRequest(host.signer, { method: 'GET', url, headers: buildTicketHeader('t.s') }),
    ),
  };

  const answer = signPeerStream(
    host.signer,
    request,
    new Response(new ReadableStream({ pull: () => new Promise(() => {}) })),
    'ab'.repeat(32),
  );

  expect({
    isSigned: answer.headers.has('signature') && answer.headers.has('signature-input'),
    digest: answer.headers.get('content-digest'),
  }).toStrictEqual({
    isSigned: true,
    digest: `sha-256=:${Buffer.from('ab'.repeat(32), 'hex').toString('base64')}:`,
  });
});
