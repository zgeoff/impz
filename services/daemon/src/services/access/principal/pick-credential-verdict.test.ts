import { expect, test } from 'bun:test';
import { ROOT_TOKEN_ID } from '../../../platform/caller/constants';
import type { Principal } from '../../../platform/caller/types';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { pickCredentialVerdict } from './pick-credential-verdict';
import type { CredentialVerdict, FoundCredentialRows } from './pick-credential-verdict';

test.each<{
  title: string;
  principal: Partial<Principal>;
  found: Partial<Record<keyof FoundCredentialRows, string[]>>;
  expected: CredentialVerdict;
}>([
  {
    title: 'a token whose row exists is live',
    principal: { kind: 'token', credentialId: 'tok-1', revokedBy: ['tok-1'] },
    found: { tokens: ['tok-1'] },
    expected: { kind: 'live' },
  },
  {
    title: 'a token whose row is gone is removed',
    principal: { kind: 'token', credentialId: 'tok-1', revokedBy: ['tok-1'] },
    found: {},
    expected: { kind: 'removed' },
  },
  {
    title: 'a token past its expiry is expired',
    principal: {
      kind: 'token',
      credentialId: 'tok-1',
      revokedBy: ['tok-1'],
      expiresAt: 1000,
    },
    found: { tokens: ['tok-1'] },
    expected: { kind: 'expired' },
  },
  {
    title: 'a token that is both removed and expired is removed',
    principal: {
      kind: 'token',
      credentialId: 'tok-1',
      revokedBy: ['tok-1'],
      expiresAt: 1000,
    },
    found: {},
    expected: { kind: 'removed' },
  },
  {
    title: 'a dashboard session that goes on, and whose token row exists, is live',
    principal: {
      kind: 'dashboard',
      credentialId: 'tok-1',
      revokedBy: ['tok-1', 'session-1'],
      expiresAt: 5000,
      ownCredential: { id: 'session-1', readLive: () => Promise.resolve(true) },
    },
    found: { tokens: ['tok-1'], own: ['session-1'] },
    expected: { kind: 'live' },
  },
  {
    title: 'a dashboard session that was ended is removed',
    principal: {
      kind: 'dashboard',
      credentialId: 'tok-1',
      revokedBy: ['tok-1', 'session-1'],
      expiresAt: 5000,
      ownCredential: { id: 'session-1', readLive: () => Promise.resolve(false) },
    },
    found: { tokens: ['tok-1'] },
    expected: { kind: 'removed' },
  },
  {
    title: 'a dashboard session whose token row is gone is removed',
    principal: {
      kind: 'dashboard',
      credentialId: 'tok-1',
      revokedBy: ['tok-1', 'session-1'],
      expiresAt: 5000,
      ownCredential: { id: 'session-1', readLive: () => Promise.resolve(true) },
    },
    found: { own: ['session-1'] },
    expected: { kind: 'removed' },
  },
  {
    title: 'a dashboard session that lost the answer of its way in is removed',
    principal: {
      kind: 'dashboard',
      credentialId: 'tok-1',
      revokedBy: ['tok-1', 'session-1'],
      expiresAt: 5000,
    },
    found: { tokens: ['tok-1'] },
    expected: { kind: 'removed' },
  },
  {
    title: 'a dashboard session past its expiry is expired',
    principal: {
      kind: 'dashboard',
      credentialId: 'tok-1',
      revokedBy: ['tok-1'],
      expiresAt: 1000,
    },
    found: { tokens: ['tok-1'] },
    expected: { kind: 'expired' },
  },
  {
    title: 'an ssh key whose row and token row exist is live',
    principal: {
      kind: 'ssh',
      credentialId: 'key-1',
      revokedBy: ['tok-1', 'key-1'],
    },
    found: { tokens: ['tok-1'], sshKeys: ['key-1'] },
    expected: { kind: 'live' },
  },
  {
    title: 'an ssh key whose row is gone is removed',
    principal: {
      kind: 'ssh',
      credentialId: 'key-1',
      revokedBy: ['tok-1', 'key-1'],
    },
    found: { tokens: ['tok-1'] },
    expected: { kind: 'removed' },
  },
  {
    title: 'an ssh key whose token row is gone is removed',
    principal: {
      kind: 'ssh',
      credentialId: 'key-1',
      revokedBy: ['tok-1', 'key-1'],
    },
    found: { sshKeys: ['key-1'] },
    expected: { kind: 'removed' },
  },
  {
    title: 'an ssh key from authorized_keys, which has no row, is live',
    principal: { kind: 'ssh', credentialId: 'SHA256:abc', revokedBy: [] },
    found: {},
    expected: { kind: 'live' },
  },
  {
    title: 'an oauth grant that goes on is live',
    principal: {
      kind: 'oauth',
      credentialId: 'grant-1',
      revokedBy: ['grant-1'],
      ownCredential: { id: 'grant-1', readLive: () => Promise.resolve(true) },
    },
    found: { own: ['grant-1'] },
    expected: { kind: 'live' },
  },
  {
    title: 'an oauth grant that was ended is removed',
    principal: {
      kind: 'oauth',
      credentialId: 'grant-1',
      revokedBy: ['grant-1'],
      ownCredential: { id: 'grant-1', readLive: () => Promise.resolve(false) },
    },
    found: {},
    expected: { kind: 'removed' },
  },
  {
    title: 'an oauth grant whose approving token row is gone is removed',
    principal: {
      kind: 'oauth',
      credentialId: 'grant-1',
      revokedBy: ['grant-1', 'tok-1'],
      ownCredential: { id: 'grant-1', readLive: () => Promise.resolve(true) },
    },
    found: { own: ['grant-1'] },
    expected: { kind: 'removed' },
  },
  {
    title: 'an oauth grant that goes on, and whose approving token row exists, is live',
    principal: {
      kind: 'oauth',
      credentialId: 'grant-1',
      revokedBy: ['grant-1', 'tok-1'],
      ownCredential: { id: 'grant-1', readLive: () => Promise.resolve(true) },
    },
    found: { own: ['grant-1'], tokens: ['tok-1'] },
    expected: { kind: 'live' },
  },
  {
    title: 'the root token, which has no row, is live',
    principal: {
      kind: 'token',
      credentialId: ROOT_TOKEN_ID,
      revokedBy: [ROOT_TOKEN_ID],
    },
    found: {},
    expected: { kind: 'live' },
  },
  {
    title: 'a tailnet caller, which has no row, is live',
    principal: { kind: 'tailnet', credentialId: 'node-1', revokedBy: [] },
    found: {},
    expected: { kind: 'live' },
  },
  {
    title: 'a service client, which has no row, is live',
    principal: { kind: 'service', credentialId: 'svc-1', revokedBy: [] },
    found: {},
    expected: { kind: 'live' },
  },
  {
    title: 'a tailnet caller past its expiry is expired',
    principal: {
      kind: 'tailnet',
      credentialId: 'node-1',
      revokedBy: [],
      expiresAt: 1000,
    },
    found: {},
    expected: { kind: 'expired' },
  },
])('#pickCredentialVerdict $title', (row) => {
  const principal = buildMockPrincipal(row.principal);

  const found = {
    tokens: new Set(row.found.tokens),
    sshKeys: new Set(row.found.sshKeys),
    own: new Set(row.found.own),
  };

  expect(pickCredentialVerdict(principal, found, 1000)).toStrictEqual(row.expected);
});

test('#pickCredentialVerdict keeps a credential live up to the instant before its expiry', () => {
  const principal = buildMockPrincipal({
    credentialId: 'tok-1',
    revokedBy: ['tok-1'],
    expiresAt: 1000,
  });

  const found = {
    tokens: new Set(['tok-1']),
    sshKeys: new Set<string>(),
    own: new Set<string>(),
  };

  expect(pickCredentialVerdict(principal, found, 999)).toStrictEqual({ kind: 'live' });
});
