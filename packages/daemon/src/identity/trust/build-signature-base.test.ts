import { expect, test } from 'bun:test';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { buildSignatureBase } from './build-signature-base';
import { formatSignatureParams } from './format-signature-params';
import { parseSignatureInput } from './parse-signature-input';

function setupTest() {
  // RFC 9421 appendix B.1.4: test-key-ed25519
  const privateKey = createPrivateKey(`-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIJ+DYvh6SEqVTm50DFtMDoQikTmiCqirVv9mWG9qfSnF
-----END PRIVATE KEY-----`);

  // RFC 9421 appendix B.2: test-request
  const request = {
    method: 'POST',
    targetUri: 'https://example.com/foo?param=Value&Pet=dog',
    headers: new Headers({
      Host: 'example.com',
      Date: 'Tue, 20 Apr 2021 02:07:55 GMT',
      'Content-Type': 'application/json',
      'Content-Digest':
        'sha-512=:WZDPaVn/7XgHaAy8pmojAkGWoRx2UFChF41A2svX+TaPm+AbwAgBWnrIiYllu7BNNyealdVLvRwEmTHWXvJwew==:',
      'Content-Length': '18',
    }),
  };

  const b26Params =
    '("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"';

  const input = parseSignatureInput(`sig-b26=${b26Params}`, 'sig-b26');

  return {
    privateKey,
    publicKey: createPublicKey(privateKey),
    request,
    b26Params,
    b26Signature:
      'wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==',
    b26: buildSignatureBase(request, null, input?.components ?? [], input?.text ?? ''),
  };
}

test('#buildSignatureBase builds the base of RFC 9421 appendix B.2.6', () => {
  const ctx = setupTest();

  expect(ctx.b26).toStrictEqual({
    kind: 'base',
    base: [
      '"date": Tue, 20 Apr 2021 02:07:55 GMT',
      '"@method": POST',
      '"@path": /foo',
      '"@authority": example.com',
      '"content-type": application/json',
      '"content-length": 18',
      `"@signature-params": ${ctx.b26Params}`,
    ].join('\n'),
  });
});

test('#buildSignatureBase gives the Ed25519 signature that RFC 9421 appendix B.2.6 lists', () => {
  const ctx = setupTest();
  const base = ctx.b26.kind === 'base' ? ctx.b26.base : '';

  expect(sign(null, Buffer.from(base), ctx.privateKey).toString('base64')).toBe(ctx.b26Signature);
});

test('#buildSignatureBase builds a base that the key of appendix B.1.4 verifies', () => {
  const ctx = setupTest();
  const base = ctx.b26.kind === 'base' ? ctx.b26.base : '';

  expect(
    verify(null, Buffer.from(base), ctx.publicKey, Buffer.from(ctx.b26Signature, 'base64')),
  ).toBe(true);
});

test('#buildSignatureBase builds the response base of RFC 9421 section 2.4', () => {
  const ctx = setupTest();

  const params =
    '("@status" "content-digest" "content-type" "@authority";req "@method";req "@path";req "content-digest";req);created=1618884479;keyid="test-key-ecc-p256"';

  const input = parseSignatureInput(`reqres=${params}`, 'reqres');

  const response = {
    status: 503,
    headers: new Headers({
      Date: 'Tue, 20 Apr 2021 02:07:56 GMT',
      'Content-Type': 'application/json',
      'Content-Length': '62',
      'Content-Digest':
        'sha-512=:0Y6iCBzGg5rZtoXS95Ijz03mslf6KAMCloESHObfwnHJDbkkWWQz6PhhU9kxsTbARtY2PTBOzq24uJFpHsMuAg==:',
    }),
  };

  const built = buildSignatureBase(
    response,
    ctx.request,
    input?.components ?? [],
    input?.text ?? '',
  );

  expect(built).toStrictEqual({
    kind: 'base',
    base: [
      '"@status": 503',
      '"content-digest": sha-512=:0Y6iCBzGg5rZtoXS95Ijz03mslf6KAMCloESHObfwnHJDbkkWWQz6PhhU9kxsTbARtY2PTBOzq24uJFpHsMuAg==:',
      '"content-type": application/json',
      '"@authority";req: example.com',
      '"@method";req: POST',
      '"@path";req: /foo',
      '"content-digest";req: sha-512=:WZDPaVn/7XgHaAy8pmojAkGWoRx2UFChF41A2svX+TaPm+AbwAgBWnrIiYllu7BNNyealdVLvRwEmTHWXvJwew==:',
      `"@signature-params": ${params}`,
    ].join('\n'),
  });
});

test('#buildSignatureBase reads the query of the request a response answers', () => {
  const ctx = setupTest();
  const params = '("@status" "@query";req);created=1618884479;keyid="test-key-ecc-p256"';
  const input = parseSignatureInput(`reqres=${params}`, 'reqres');

  const built = buildSignatureBase(
    { status: 503, headers: new Headers() },
    ctx.request,
    input?.components ?? [],
    input?.text ?? '',
  );

  expect(built).toStrictEqual({
    kind: 'base',
    base: [
      '"@status": 503',
      '"@query";req: ?param=Value&Pet=dog',
      `"@signature-params": ${params}`,
    ].join('\n'),
  });
});

interface HeaderRow {
  readonly row: string;
  readonly headers: [string, string][];
  readonly base: string | null;
}

test.each<HeaderRow>([
  { row: 'missing', headers: [], base: null },
  { row: 'cased differently', headers: [['IMP-Move-TICKET', 'abc']], base: 'abc' },
  {
    row: 'sent twice',
    headers: [
      ['imp-move-ticket', 'abc'],
      ['Imp-Move-Ticket', 'def'],
    ],
    base: 'abc, def',
  },
  { row: 'padded with spaces', headers: [['imp-move-ticket', '  abc  ']], base: 'abc' },
])('#buildSignatureBase reads a header that is $row', (row) => {
  const covered = [{ name: 'imp-move-ticket', isReq: false }];
  const params = formatSignatureParams(covered, []);
  const built = buildSignatureBase({ headers: new Headers(row.headers) }, null, covered, params);

  const expected =
    row.base === null
      ? { kind: 'missing' as const, component: 'imp-move-ticket' }
      : {
          kind: 'base' as const,
          base: `"imp-move-ticket": ${row.base}\n"@signature-params": ${params}`,
        };

  expect(built).toStrictEqual(expected);
});

test('#buildSignatureBase names a request component when no request is given', () => {
  const built = buildSignatureBase(
    { status: 200, headers: new Headers() },
    null,
    [{ name: 'signature', isReq: true }],
    '("signature";req)',
  );

  expect(built).toStrictEqual({ kind: 'missing', component: 'signature;req' });
});
