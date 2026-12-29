import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { ROOT_TOKEN_ID } from '../../../platform/caller/constants';
import type { Principal } from '../../../platform/caller/types';
import { buildSessionValue } from '../../../platform/http/session-cookie';
import { generateEd25519Key } from '../../../platform/ssh/generate-ed25519-key';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { buildStubTailscale } from '../../../test-utils/network/build-stub-tailscale';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { authenticate } from './authenticate';
import { createTailnetIdentities, runWhois } from './create-tailnet-identities';
import { createKnownHosts } from './is-allowed-ambient-request';
import { loadTokenStore } from './token-store';

async function setupTest() {
  const database = await createTestDatabase();

  return {
    readCaller: async (...args: Parameters<typeof authenticate>): Promise<Principal | null> => {
      const answer = await authenticate(...args);

      return answer.kind === 'principal' ? answer.principal : null;
    },
    loadTokens: (rootToken: string) =>
      loadTokenStore({
        hostId: 'test',
        removeGrants: () => Promise.resolve(),
        db: database.db,
        rootToken,
        now: Date.now,
        onRemove: () => {},
        isFileKey: () => false,
      }),
  };
}

test('#authenticate takes the root token as root, from any origin', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'imp:7070', authorization: 'Bearer root-secret', origin: 'http://evil' },
    }),
    { tokens, rootToken: 'root-secret', now: Date.now, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(caller).toStrictEqual({
    id: { iss: 'host:test', sub: 'token:root' },
    kind: 'token',
    display: 'root',
    leaseDisplay: 'root',
    grants: [{ scope: 'manage', on: 'all' }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: ROOT_TOKEN_ID,
    revokedBy: [ROOT_TOKEN_ID],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });
});

test('#authenticate takes a made token as itself, with its scope and imps', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const made = await tokens.create(
    { name: 'ci', scope: 'exec', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'imp:7070', authorization: `Bearer ${made.secret}` },
    }),
    { tokens, rootToken: 'root-secret', now: Date.now, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(caller).toStrictEqual({
    id: { iss: 'host:test', sub: `token:${tokenId}` },
    kind: 'token',
    display: 'ci',
    leaseDisplay: 'ci',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: tokenId,
    revokedBy: [tokenId],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });
});

test('#authenticate makes a token, its dashboard session and its bound key one principal', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;

  const made = await tokens.create(
    { name: 'ci', scope: 'exec', imps: null, sshKeys: [line] },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');
  const sources = { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null };
  const session = buildSessionValue('root-secret', { tokenId, expiresAt: 1_800_000_060_000 });

  const [api, dashboard] = await Promise.all([
    ctx.readCaller(
      new Request('http://imp:7070/rpc/imps/list', {
        method: 'POST',
        headers: { host: 'imp:7070', authorization: `Bearer ${made.secret}` },
      }),
      sources,
      { peer: null, cookie: true },
    ),
    ctx.readCaller(
      new Request('http://imp:7070/rpc/imps/list', {
        method: 'POST',
        headers: {
          host: 'imp:7070',
          'sec-fetch-site': 'same-origin',
          cookie: `imp_session=${session}`,
        },
      }),
      sources,
      { peer: null, cookie: true },
    ),
  ]);

  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');
  const bound = tokens.findSshKey(blob);
  const ssh = bound?.principal;
  const keyId = bound?.keyId ?? '';

  expect(api).toStrictEqual({
    id: { iss: 'host:test', sub: `token:${tokenId}` },
    kind: 'token',
    display: 'ci',
    leaseDisplay: 'ci',
    grants: [{ scope: 'exec', on: 'all' }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: tokenId,
    revokedBy: [tokenId],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });

  expect(dashboard).toStrictEqual({
    id: { iss: 'host:test', sub: `token:${tokenId}` },
    kind: 'dashboard',
    display: 'ci',
    leaseDisplay: 'ci',
    grants: [{ scope: 'exec', on: 'all' }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: tokenId,
    revokedBy: [tokenId],
    expiresAt: 1_800_000_060_000,
    impId: null,
    canOwn: true,
  });

  expect(ssh).toStrictEqual({
    id: { iss: 'host:test', sub: `token:${tokenId}` },
    kind: 'ssh',
    display: 'ci',
    leaseDisplay: 'ci',
    grants: [{ scope: 'exec', on: 'all' }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: keyId,
    revokedBy: [tokenId, keyId],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });
});

test('#authenticate makes a new token under a removed token’s name another principal', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const first = await tokens.create(
    { name: 'ci', scope: 'exec', imps: null },
    buildMockPrincipal(),
  );

  const [firstId = ''] = first.secret.slice('imp_'.length).split('.');

  await tokens.remove('ci');

  const again = await tokens.create(
    { name: 'ci', scope: 'exec', imps: null },
    buildMockPrincipal(),
  );

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'imp:7070', authorization: `Bearer ${again.secret}` },
    }),
    { tokens, rootToken: 'root-secret', now: Date.now, tailnet: null },
    { peer: null, cookie: true },
  );

  invariant(caller);

  expect(caller.id.sub).not.toBe(`token:${firstId}`);
});

test('#authenticate makes a root dashboard session the principal root', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId: ROOT_TOKEN_ID, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(caller?.kind).toBe('dashboard');
  expect(caller?.id.sub).toBe('token:root');
});

test('#authenticate refuses a wrong bearer token, even with a valid session beside it', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        authorization: 'Bearer wrong',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId: ROOT_TOKEN_ID, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(caller).toBeNull();
});

test('#authenticate takes a same-origin session as the dashboard, with its token’s scope and the session’s expiry', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const made = await tokens.create(
    { name: 'viewer', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(caller).toStrictEqual({
    id: { iss: 'host:test', sub: `token:${tokenId}` },
    kind: 'dashboard',
    display: 'viewer',
    leaseDisplay: 'viewer',
    grants: [{ scope: 'read', on: 'all' }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: tokenId,
    revokedBy: [tokenId],
    expiresAt: 1_800_000_060_000,
    impId: null,
    canOwn: true,
  });
});

test('#authenticate refuses a session at its expiry', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const made = await tokens.create(
    { name: 'viewer', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_060_000, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(caller).toBeNull();
});

test('#authenticate refuses a session whose token was removed', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const made = await tokens.create(
    { name: 'viewer', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  await tokens.remove('viewer');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(caller).toBeNull();
});

test('#authenticate refuses a v1 session from before named tokens', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: 'imp_session=v1.1800000060000.c2lnbmF0dXJl',
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(caller).toBeNull();
});

test('#authenticate finds the real session behind a bad one an imp planted first', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=planted; imp_session=${buildSessionValue('root-secret', { tokenId: ROOT_TOKEN_ID, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(caller?.kind).toBe('dashboard');
});

test('#authenticate refuses a session from another port of the same host', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-site',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId: ROOT_TOKEN_ID, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(caller).toBeNull();
});

test('#authenticate refuses a session where cookies do not count', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId: ROOT_TOKEN_ID, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null },
    { peer: null, cookie: false },
  );

  expect(caller).toBeNull();
});

test('#authenticate gives a tailnet peer that a rule matches the rule’s scope and imps', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const tailscale = buildStubTailscale();

  tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

  const caller = await ctx.readCaller(
    new Request('http://localhost:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'localhost:7070' },
    }),
    {
      tokens,
      rootToken: 'root-secret',
      now: Date.now,
      tailnet: {
        identities: createTailnetIdentities({
          hostId: 'test',
          rules: [{ match: 'user:alice@example.com', scope: 'read', imps: ['dev-*'] }],
          whois: (address) => runWhois(address, tailscale.run),
          readTailscale: tailscale.readTailscale,
          now: Date.now,
        }),
        knownHosts: createKnownHosts({ readTailscale: tailscale.readTailscale, apiHost: null }),
      },
    },
    { peer: '100.101.102.103', cookie: false },
  );

  expect(caller).toStrictEqual({
    id: { iss: 'host:test', sub: 'tailnet:alice@example.com' },
    kind: 'tailnet',
    display: 'alice@example.com',
    leaseDisplay: 'laptop',
    grants: [{ scope: 'read', on: { names: ['dev-*'] } }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: 'alice@example.com',
    revokedBy: [],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });
});

test('#authenticate refuses another user’s tailnet peer that no rule matches', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const tailscale = buildStubTailscale();

  tailscale.registerPeer('100.101.102.104', { node: 'desk', login: 'bob@example.com' });

  const caller = await ctx.readCaller(
    new Request('http://localhost:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'localhost:7070' },
    }),
    {
      tokens,
      rootToken: 'root-secret',
      now: Date.now,
      tailnet: {
        identities: createTailnetIdentities({
          hostId: 'test',
          rules: [{ match: 'user:alice@example.com', scope: 'read', imps: ['dev-*'] }],
          whois: (address) => runWhois(address, tailscale.run),
          readTailscale: tailscale.readTailscale,
          now: Date.now,
        }),
        knownHosts: createKnownHosts({ readTailscale: tailscale.readTailscale, apiHost: null }),
      },
    },
    { peer: '100.101.102.104', cookie: false },
  );

  expect(caller).toBeNull();
});

test('#authenticate refuses a tailnet peer when no rule gives the tailnet access', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const caller = await ctx.readCaller(
    new Request('http://localhost:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'localhost:7070' },
    }),
    { tokens, rootToken: 'root-secret', now: Date.now, tailnet: null },
    { peer: '100.101.102.103', cookie: false },
  );

  expect(caller).toBeNull();
});

test('#authenticate refuses a peer on the docker bridge, whatever whois says', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const tailscale = buildStubTailscale();

  tailscale.registerPeer('172.17.0.1', { node: 'laptop', login: 'alice@example.com' });

  const caller = await ctx.readCaller(
    new Request('http://localhost:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'localhost:7070' },
    }),
    {
      tokens,
      rootToken: 'root-secret',
      now: Date.now,
      tailnet: {
        identities: createTailnetIdentities({
          hostId: 'test',
          rules: [{ match: '*', scope: 'read' }],
          whois: (address) => runWhois(address, tailscale.run),
          readTailscale: tailscale.readTailscale,
          now: Date.now,
        }),
        knownHosts: createKnownHosts({ readTailscale: tailscale.readTailscale, apiHost: null }),
      },
    },
    { peer: '172.17.0.1', cookie: false },
  );

  expect(caller).toBeNull();
});

test('#authenticate refuses a request whose peer is unknown, with tailnet rules', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const tailscale = buildStubTailscale();

  const caller = await ctx.readCaller(
    new Request('http://localhost:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'localhost:7070' },
    }),
    {
      tokens,
      rootToken: 'root-secret',
      now: Date.now,
      tailnet: {
        identities: createTailnetIdentities({
          hostId: 'test',
          rules: [{ match: '*', scope: 'read' }],
          whois: (address) => runWhois(address, tailscale.run),
          readTailscale: tailscale.readTailscale,
          now: Date.now,
        }),
        knownHosts: createKnownHosts({ readTailscale: tailscale.readTailscale, apiHost: null }),
      },
    },
    { peer: null, cookie: false },
  );

  expect(caller).toBeNull();
});

test.each([
  [{ host: 'evil.example:7070', origin: 'http://evil.example:7070' }, 'with its origin'],
  [{ host: 'evil.example:7070' }, 'without an origin'],
])('#authenticate refuses a tailnet identity on a rebound host name, %p %s', async (headers) => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const tailscale = buildStubTailscale();

  tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

  const caller = await ctx.readCaller(
    new Request(`http://${headers.host}/rpc/imps/list`, { method: 'POST', headers }),
    {
      tokens,
      rootToken: 'root-secret',
      now: Date.now,
      tailnet: {
        identities: createTailnetIdentities({
          hostId: 'test',
          rules: [{ match: '*', scope: 'read' }],
          whois: (address) => runWhois(address, tailscale.run),
          readTailscale: tailscale.readTailscale,
          now: Date.now,
        }),
        knownHosts: createKnownHosts({ readTailscale: tailscale.readTailscale, apiHost: null }),
      },
    },
    { peer: '100.101.102.103', cookie: false },
  );

  expect(caller).toBeNull();
});

test.each([['imp:7070'], ['imp.tail1234.ts.net:7070'], ['100.64.0.1:7070'], ['imp.example.com']])(
  '#authenticate takes a tailnet identity on the known host %p',
  async (host) => {
    const ctx = await setupTest();
    const tokens = await ctx.loadTokens('root-secret');

    const tailscale = buildStubTailscale({
      status: {
        hostname: 'imp',
        dnsName: 'imp.tail1234.ts.net',
        ip: '100.64.0.1',
        ips: ['100.64.0.1'],
      },
    });

    tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

    const caller = await ctx.readCaller(
      new Request(`http://${host}/rpc/imps/list`, { method: 'POST', headers: { host } }),
      {
        tokens,
        rootToken: 'root-secret',
        now: Date.now,
        tailnet: {
          identities: createTailnetIdentities({
            hostId: 'test',
            rules: [{ match: '*', scope: 'read' }],
            whois: (address) => runWhois(address, tailscale.run),
            readTailscale: tailscale.readTailscale,
            now: Date.now,
          }),
          knownHosts: createKnownHosts({
            readTailscale: tailscale.readTailscale,
            apiHost: 'imp.example.com',
          }),
        },
      },
      { peer: '100.101.102.103', cookie: false },
    );

    expect(caller?.display).toBe('alice@example.com');
  },
);

test.each([
  [{ origin: 'http://localhost:20001', 'sec-fetch-site': 'same-site' }, 'with fetch metadata'],
  [{ origin: 'http://localhost:20001' }, 'without fetch metadata'],
])(
  '#authenticate refuses a tailnet identity to a page on an imp’s port, %p %s',
  async (headers) => {
    const ctx = await setupTest();
    const tokens = await ctx.loadTokens('root-secret');

    const tailscale = buildStubTailscale();

    tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

    const caller = await ctx.readCaller(
      new Request('http://localhost:7070/rpc/imps/list', {
        method: 'POST',
        headers: { host: 'localhost:7070', ...headers },
      }),
      {
        tokens,
        rootToken: 'root-secret',
        now: Date.now,
        tailnet: {
          identities: createTailnetIdentities({
            hostId: 'test',
            rules: [{ match: '*', scope: 'read' }],
            whois: (address) => runWhois(address, tailscale.run),
            readTailscale: tailscale.readTailscale,
            now: Date.now,
          }),
          knownHosts: createKnownHosts({ readTailscale: tailscale.readTailscale, apiHost: null }),
        },
      },
      { peer: '100.101.102.103', cookie: false },
    );

    expect(caller).toBeNull();
  },
);

test('#authenticate takes a tailnet identity from the dashboard’s own page', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const tailscale = buildStubTailscale();

  tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

  const caller = await ctx.readCaller(
    new Request('http://localhost:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'localhost:7070',
        origin: 'http://localhost:7070',
        'sec-fetch-site': 'same-origin',
      },
    }),
    {
      tokens,
      rootToken: 'root-secret',
      now: Date.now,
      tailnet: {
        identities: createTailnetIdentities({
          hostId: 'test',
          rules: [{ match: '*', scope: 'read' }],
          whois: (address) => runWhois(address, tailscale.run),
          readTailscale: tailscale.readTailscale,
          now: Date.now,
        }),
        knownHosts: createKnownHosts({ readTailscale: tailscale.readTailscale, apiHost: null }),
      },
    },
    { peer: '100.101.102.103', cookie: false },
  );

  expect(caller?.kind).toBe('tailnet');
});

test('#authenticate refuses a removed token’s bearer and does not fall through to the cookie', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');
  const made = await tokens.create({ name: 'ci', scope: 'exec', imps: null }, buildMockPrincipal());

  await tokens.remove('ci');

  const answer = await authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        authorization: `Bearer ${made.secret}`,
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId: ROOT_TOKEN_ID, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(answer).toStrictEqual({ kind: 'refused', message: expect.toBeString() });
});

test('#authenticate answers absent when no way in is tried', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const answer = await authenticate(
    new Request('http://imp:7070/rpc/imps/list', { method: 'POST', headers: { host: 'imp:7070' } }),
    { tokens, rootToken: 'root-secret', now: Date.now, tailnet: null },
    { peer: null, cookie: true },
  );

  expect(answer).toStrictEqual({ kind: 'absent' });
});

test('#authenticate gives a bearer token a principal with its ID, grants and revocation IDs', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const made = await tokens.create(
    { name: 'ci', scope: 'exec', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const answer = await authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'imp:7070', authorization: `Bearer ${made.secret}` },
    }),
    { tokens, rootToken: 'root-secret', now: Date.now, tailnet: null },
    { peer: null, cookie: true },
  );

  invariant(answer.kind === 'principal');

  expect(answer.principal).toStrictEqual({
    id: { iss: 'host:test', sub: `token:${tokenId}` },
    kind: 'token',
    display: 'ci',
    leaseDisplay: 'ci',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: tokenId,
    revokedBy: [tokenId],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });
});

test('#authenticate gives a dashboard session the session’s expiry and its token’s revocation ID', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const made = await tokens.create(
    { name: 'viewer', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const answer = await authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
    { tokens, rootToken: 'root-secret', now: () => 1_800_000_000_000, tailnet: null },
    { peer: null, cookie: true },
  );

  invariant(answer.kind === 'principal');

  expect(answer.principal).toStrictEqual({
    id: { iss: 'host:test', sub: `token:${tokenId}` },
    kind: 'dashboard',
    display: 'viewer',
    leaseDisplay: 'viewer',
    grants: [{ scope: 'read', on: 'all' }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: tokenId,
    revokedBy: [tokenId],
    expiresAt: 1_800_000_060_000,
    impId: null,
    canOwn: true,
  });
});
