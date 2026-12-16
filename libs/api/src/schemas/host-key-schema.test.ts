import { expect, test } from 'bun:test';
import { buildMockHostKey } from '../test-utils/build-mock-host-key';
import { HostKeySchema, TrustedHostNameSchema } from './host-key-schema';

function setupTest() {
  return { key: buildMockHostKey() };
}

test('#HostKeySchema accepts an Ed25519 key document', () => {
  const ctx = setupTest();

  expect(HostKeySchema.safeParse(ctx.key).data).toStrictEqual(ctx.key);
});

test.each([
  ['a private d', Object.fromEntries([['d', 'AAAA']])],
  ['an extra member', { ext: true }],
  ['an EC key', { kty: 'EC', crv: 'P-256', alg: 'ES256' }],
  ['an RSA key', { kty: 'RSA', alg: 'RS256' }],
  ['a kid that is not host: and 32 hex digits', { kid: 'host:0123' }],
  ['a kid in capitals', { kid: 'host:0123456789ABCDEF0123456789ABCDEF' }],
  ['an x of 31 bytes', { x: 'A'.repeat(42) }],
  ['an x of 33 bytes', { x: 'A'.repeat(44) }],
  ['an x with = padding', { x: `${'A'.repeat(43)}=` }],
  ['an x whose last character holds stray bits', { x: `${'A'.repeat(42)}p` }],
  ['an x in standard base64', { x: `${'A'.repeat(41)}/A` }],
  ['no use', { use: undefined }],
])('#HostKeySchema rejects %s', (_label, change) => {
  const ctx = setupTest();

  expect(HostKeySchema.safeParse({ ...ctx.key, ...change }).success).toBe(false);
});

test.each(['cobalt', 'a', 'peer-1.example_x', '0host'])(
  '#TrustedHostNameSchema accepts %s',
  (name) => {
    expect(TrustedHostNameSchema.safeParse(name).success).toBe(true);
  },
);

test.each(['', '-cobalt', 'Cobalt', 'a'.repeat(64), 'a b', '.x'])(
  '#TrustedHostNameSchema rejects %p',
  (name) => {
    expect(TrustedHostNameSchema.safeParse(name).success).toBe(false);
  },
);
