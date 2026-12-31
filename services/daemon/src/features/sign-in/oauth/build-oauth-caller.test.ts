import { expect, test } from 'bun:test';
import type { Scope } from '@impz/api';
import type { GrantID, OAuthClientID } from '@zgeoff/mcp-auth';
import { toTagged } from '@zgeoff/std';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { buildOAuthCaller } from './build-oauth-caller';
import type { ImpLimits } from './imp-limits-schema';

test.each<[string, readonly Scope[], ImpLimits | null]>([
  ['no scope', [], { imps: ['dev-*'], grantable: false }],
  ['no limits', ['read'], null],
])('#buildOAuthCaller builds no principal for a grant with %s', (_what, scopes, limits) => {
  const access: Parameters<typeof buildOAuthCaller>[0] = {
    kind: 'oauth',
    grantID: toTagged<GrantID>('grant-1'),
    clientID: toTagged<OAuthClientID>('impc_conn'),
    clientName: 'conn',
    scopes,
    limits,
  };

  expect(buildOAuthCaller(access, null, 'h1')).toBeNull();
});

test('#buildOAuthCaller builds a principal of a passkey grant that only the grant ends', () => {
  const access: Parameters<typeof buildOAuthCaller>[0] = {
    kind: 'oauth',
    grantID: toTagged<GrantID>('grant-1'),
    clientID: toTagged<OAuthClientID>('impc_conn'),
    clientName: 'conn',
    scopes: ['read', 'exec'],
    limits: { imps: ['dev-*'], grantable: false },
  };

  expect(buildOAuthCaller(access, null, 'h1')).toStrictEqual({
    id: { iss: 'host:h1', sub: 'grant:grant-1' },
    kind: 'oauth',
    display: 'conn/grant-1',
    leaseDisplay: 'conn via passkey',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: 'grant-1',
    revokedBy: ['grant-1'],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });
});

test('#buildOAuthCaller names the principal by its client and grant, as a refusal shows it', () => {
  const access: Parameters<typeof buildOAuthCaller>[0] = {
    kind: 'oauth',
    grantID: toTagged<GrantID>('grant-1'),
    clientID: toTagged<OAuthClientID>('impc_conn'),
    clientName: 'conn',
    scopes: ['read'],
    limits: { imps: null, grantable: false },
  };

  expect(buildOAuthCaller(access, null, 'h1')?.display).toBe('conn/grant-1');
});

test('#buildOAuthCaller builds a principal of a grant an imp token approved that either one ends', () => {
  const access: Parameters<typeof buildOAuthCaller>[0] = {
    kind: 'oauth',
    grantID: toTagged<GrantID>('grant-1'),
    clientID: toTagged<OAuthClientID>('impc_conn'),
    clientName: 'conn',
    scopes: ['read'],
    limits: { imps: null, grantable: true },
  };

  const approver = buildMockPrincipal({
    credentialId: 'tok-1',
    display: 'laptop',
    grantable: [{ name: 'gh', generation: 'gen-1' }],
    expiresAt: 5000,
  });

  expect(buildOAuthCaller(access, approver, 'h1')).toMatchObject({
    id: { iss: 'host:h1', sub: 'grant:grant-1' },
    credentialId: 'grant-1',
    revokedBy: ['grant-1', 'tok-1'],
    expiresAt: 5000,
    grantable: [{ name: 'gh', generation: 'gen-1' }],
  });
});
