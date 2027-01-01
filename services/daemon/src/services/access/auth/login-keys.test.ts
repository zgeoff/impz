import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { formatKeyFingerprint, parseAuthorizedKeys } from '../../../platform/ssh/authorized-keys';
import { generateEd25519Key } from '../../../platform/ssh/generate-ed25519-key';
import { buildMockPrincipal } from '../../../test-utils/services/build-mock-principal';
import { createLoginKeys } from './login-keys';

test('it logs a file key in as its own principal, by fingerprint, shown by its comment', () => {
  const [key] = parseAuthorizedKeys(`${generateEd25519Key().public} me@desk`).keys;

  invariant(key);

  const keys = createLoginKeys({
    hostId: 'test',
    findBound: () => null,
    file: { readKey: () => key },
    formatKeyFingerprint,
  });

  expect(keys.readLoginKey(key.blob)).toStrictEqual({
    key,
    principal: {
      id: { iss: 'host:test', sub: `ssh:${formatKeyFingerprint(key.blob)}` },
      kind: 'ssh',
      display: 'key me@desk',
      leaseDisplay: 'me@desk',
      grants: [{ scope: 'manage', on: 'all' }],
      grantable: [],
      imageRefPrefix: null,
      credentialId: formatKeyFingerprint(key.blob),
      revokedBy: [],
      expiresAt: null,
      impId: null,
      canOwn: true,
    },
  });
});

test('it shows a file key with no comment by its type', () => {
  const [key] = parseAuthorizedKeys(generateEd25519Key().public).keys;

  invariant(key);

  const keys = createLoginKeys({
    hostId: 'test',
    findBound: () => null,
    file: { readKey: () => key },
    formatKeyFingerprint,
  });

  expect(keys.readLoginKey(key.blob)).toStrictEqual({
    key,
    principal: expect.objectContaining({ display: 'key ssh-ed25519' }),
  });
});

test('it logs a key bound to a token in as the token, even when the file lists it', () => {
  const [key] = parseAuthorizedKeys(generateEd25519Key().public).keys;
  const bound = buildMockPrincipal({ kind: 'ssh', display: 'ci' });

  invariant(key);

  const keys = createLoginKeys({
    hostId: 'test',
    findBound: () => ({ key, keyId: 'key-1', principal: bound }),
    file: { readKey: () => key },
    formatKeyFingerprint,
  });

  expect(keys.readLoginKey(key.blob)).toStrictEqual({ key, principal: bound });
});

test('it finds no key that is neither bound nor in the file', () => {
  const keys = createLoginKeys({
    hostId: 'test',
    findBound: () => null,
    file: { readKey: () => null },
    formatKeyFingerprint,
  });

  expect(keys.readLoginKey(Buffer.from('a key'))).toBeNull();
});

test('it finds no file key when authorized_keys is off', () => {
  const keys = createLoginKeys({
    hostId: 'test',
    findBound: () => null,
    file: null,
    formatKeyFingerprint,
  });

  expect(keys.readLoginKey(Buffer.from('a key'))).toBeNull();
});
