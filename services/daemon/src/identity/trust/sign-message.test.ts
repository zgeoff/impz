import { expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import invariant from 'tiny-invariant';
import { findSigningKey } from './find-signing-key';
import { parseSignature } from './parse-signature';
import { parseSignatureInput } from './parse-signature-input';
import { signMessage } from './sign-message';

function setupTest() {
  const pair = generateKeyPairSync('ed25519');
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const key = buildMockHostKey({ x: jwk.x ?? '' });
  const other = buildMockHostKey();

  const components = [
    { name: '@method', isReq: false },
    { name: '@target-uri', isReq: false },
    { name: 'imp-move-ticket', isReq: false },
  ];

  const request = {
    method: 'POST',
    targetUri: 'http://100.100.0.2:7070/move/commit',
    headers: new Headers({ 'imp-move-ticket': 'abc.def' }),
  };

  const signed = signMessage({
    message: request,
    request: null,
    components,
    params: [
      ['created', 1_700_000_000],
      ['keyid', key.kid],
    ],
    sign: (bytes) => new Uint8Array(sign(null, bytes, pair.privateKey)),
  });

  invariant(signed.kind === 'signed');

  const input = parseSignatureInput(signed.signatureInput, 'imp');
  const signature = parseSignature(signed.signature, 'imp');

  invariant(input !== null && signature !== null);

  const claim = { input, signature };

  return { key, other, request, claim, signed };
}

test('#signMessage gives fields that a key accepts for the same message', () => {
  const ctx = setupTest();

  const found = findSigningKey(
    {
      message: ctx.request,
      request: null,
      input: ctx.claim.input,
      signature: ctx.claim.signature,
    },
    [ctx.key],
  );

  expect(found).toStrictEqual(ctx.key);
});

test.each([
  { row: 'a changed method', change: { method: 'GET' } },
  { row: 'a changed target', change: { targetUri: 'http://100.100.0.2:7070/move/abort' } },
  { row: 'a changed ticket', change: { headers: new Headers({ 'imp-move-ticket': 'abc.xyz' }) } },
  { row: 'a ticket that is gone', change: { headers: new Headers() } },
])('#findSigningKey refuses $row', (row) => {
  const ctx = setupTest();

  const found = findSigningKey(
    {
      message: { ...ctx.request, ...row.change },
      request: null,
      input: ctx.claim.input,
      signature: ctx.claim.signature,
    },
    [ctx.key],
  );

  expect(found).toBeNull();
});

test('#findSigningKey refuses a key that did not sign', () => {
  const ctx = setupTest();

  const found = findSigningKey(
    {
      message: ctx.request,
      request: null,
      input: ctx.claim.input,
      signature: ctx.claim.signature,
    },
    [ctx.other],
  );

  expect(found).toBeNull();
});

test('#signMessage names a covered component that the message lacks', () => {
  const signed = signMessage({
    message: { method: 'POST', headers: new Headers() },
    request: null,
    components: [{ name: 'content-digest', isReq: false }],
    params: [],
    sign: () => new Uint8Array(),
  });

  expect(signed).toStrictEqual({ kind: 'missing', component: 'content-digest' });
});
