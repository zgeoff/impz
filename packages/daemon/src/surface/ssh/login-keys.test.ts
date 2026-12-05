import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { formatKeyFingerprint, parseAuthorizedKeys } from '../../imps/ssh/authorized-keys';
import { buildMockAuthenticated } from '../../test-utils/identity/build-mock-authenticated';
import { generateEd25519Key } from './load-or-create-host-key';
import { createLoginKeys } from './login-keys';

test('it logs a file key in as its own principal, by fingerprint, shown by its comment', () => {
  const [key] = parseAuthorizedKeys(`${generateEd25519Key().public} me@desk`).keys;

  invariant(key);

  const keys = createLoginKeys({
    hostId: 'test',
    findBound: () => null,
    file: { readKey: () => key, probeListed: () => true },
  });

  expect(keys.readLoginKey(key.blob)).toStrictEqual({
    key,
    keyId: null,
    principal: {
      id: { iss: 'host:test', sub: `ssh:${formatKeyFingerprint(key.blob)}` },
      kind: 'ssh',
      display: 'key me@desk',
      grants: [{ scope: 'manage', on: 'all' }],
      grantable: [],
      imageRefPrefix: null,
      credentialId: formatKeyFingerprint(key.blob),
      revokedBy: [],
      expiresAt: null,
      impId: null,
    },
    caller: {
      kind: 'ssh',
      name: 'key me@desk',
      scope: 'manage',
      imps: null,
      grantable: [],
      imageRefPrefix: null,
      tokenId: null,
      grantId: null,
      expiresAt: null,
      principal: `key:${formatKeyFingerprint(key.blob)}`,
      display: 'me@desk',
    },
  });
});

test('it shows a file key with no comment by its type', () => {
  const [key] = parseAuthorizedKeys(generateEd25519Key().public).keys;

  invariant(key);

  const keys = createLoginKeys({
    hostId: 'test',
    findBound: () => null,
    file: { readKey: () => key, probeListed: () => true },
  });

  expect(keys.readLoginKey(key.blob)).toStrictEqual({
    key,
    keyId: null,
    principal: expect.objectContaining({ display: 'key ssh-ed25519' }),
    caller: {
      kind: 'ssh',
      name: 'key ssh-ed25519',
      scope: 'manage',
      imps: null,
      grantable: [],
      imageRefPrefix: null,
      tokenId: null,
      grantId: null,
      expiresAt: null,
      principal: `key:${formatKeyFingerprint(key.blob)}`,
      display: 'ssh-ed25519',
    },
  });
});

test('it logs a key bound to a token in as the token, even when the file lists it', () => {
  const [key] = parseAuthorizedKeys(generateEd25519Key().public).keys;
  const bound = buildMockAuthenticated({ kind: 'ssh', name: 'ci' });

  invariant(key);

  const keys = createLoginKeys({
    hostId: 'test',
    findBound: () => ({ key, keyId: 'key-1', ...bound }),
    file: { readKey: () => key, probeListed: () => true },
  });

  expect(keys.readLoginKey(key.blob)).toStrictEqual({ key, keyId: 'key-1', ...bound });
});

test('it finds no key that is neither bound nor in the file', () => {
  const keys = createLoginKeys({
    hostId: 'test',
    findBound: () => null,
    file: { readKey: () => null, probeListed: () => false },
  });

  expect(keys.readLoginKey(Buffer.from('a key'))).toBeNull();
});

test('it finds no file key when authorized_keys is off', () => {
  const keys = createLoginKeys({ hostId: 'test', findBound: () => null, file: null });

  expect(keys.readLoginKey(Buffer.from('a key'))).toBeNull();
});
