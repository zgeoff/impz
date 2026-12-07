import { expect, test } from 'bun:test';
import { verify } from 'node:crypto';
import { buildMockGithubAppKey } from '../../../test-utils/network/build-mock-github-app-key';
import { signAppJwt } from './sign-app-jwt';

test('it signs a JWT that the App’s public key verifies, with RS256 and the client ID as issuer', () => {
  const key = buildMockGithubAppKey();
  const at = Date.UTC(2026, 0, 1);
  const jwt = signAppJwt(key.privateKeyPem, 'Iv1.fakeclient', at);
  const [header = '', claims = '', signature = ''] = jwt.split('.');

  expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toStrictEqual({
    alg: 'RS256',
    typ: 'JWT',
  });

  expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toStrictEqual({
    iat: at / 1000 - 60,
    exp: at / 1000 + 9 * 60,
    iss: 'Iv1.fakeclient',
  });

  expect(
    verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${claims}`),
      key.publicKey,
      Buffer.from(signature, 'base64url'),
    ),
  ).toBeTrue();
});

test('it throws on a key that is not a private key', () => {
  expect(() => signAppJwt('not a key', 'Iv1.fakeclient', 0)).toThrow();
});
