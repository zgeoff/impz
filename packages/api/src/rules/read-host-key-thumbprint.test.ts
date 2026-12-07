import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { buildMockHostKey } from '../test-utils/build-mock-host-key';
import { readHostKeyThumbprint } from './read-host-key-thumbprint';

function setupTest() {
  return { key: buildMockHostKey() };
}

test('#readHostKeyThumbprint hashes the required members in the order RFC 7638 gives', async () => {
  const ctx = setupTest();

  const expected = createHash('sha256')
    .update(`{"crv":"Ed25519","kty":"OKP","x":"${ctx.key.x}"}`)
    .digest('base64url');

  const thumbprint = await readHostKeyThumbprint(ctx.key);

  expect(thumbprint).toBe(expected);
});

test('#readHostKeyThumbprint gives the same thumbprint under another kid', async () => {
  const ctx = setupTest();
  const other = { ...ctx.key, kid: 'host:ffffffffffffffffffffffffffffffff' };

  const first = await readHostKeyThumbprint(ctx.key);
  const second = await readHostKeyThumbprint(other);

  expect(second).toBe(first);
});
