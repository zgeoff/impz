import { expect, mock, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { readRequestFacts } from '../../../api/read-request-facts';
import type { Principal } from '../../../api/types';
import { CREDENTIAL_TOOLS } from '../../../impd/credential-tools';
import { openStandaloneAccessTables } from '../../../impd/open-standalone-access-tables';
import { findHostName } from '../../../platform/http/find-host-name';
import { generateEd25519Key } from '../../../platform/ssh/generate-ed25519-key';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { buildMockPrincipal } from '../../../test-utils/services/build-mock-principal';
import { buildStubTailscale } from '../../../test-utils/services/build-stub-tailscale';
import { createToken } from '../../../test-utils/services/create-token';
import { ROOT_TOKEN_ID } from '../constants';
import { authenticate } from './authenticate';
import { createTailnetIdentities, runWhois } from './create-tailnet-identities';
import { createKnownHosts } from './is-allowed-ambient-request';
import { loadTokenStore } from './token-store';
import type { CallerSources } from './types';

async function setupTest() {
  const database = await createTestDatabase();
  const storage = await openStandaloneAccessTables(database.db);

  return {
    readCaller: async (
      request: Request,
      sources: CallerSources,
      from: Readonly<{ listener: 'api' | 'public'; peer: string | null; cookie: boolean }>,
    ): Promise<Principal | null> => {
      const answer = await authenticate(
        readRequestFacts(request, {
          listener: from.listener,
          peerAddress: from.peer,
          takesCookies: from.cookie,
        }),
        sources,
      );

      return answer.kind === 'principal' ? answer.principal : null;
    },
    loadTokens: (rootToken: string) =>
      loadTokenStore({
        tools: CREDENTIAL_TOOLS,
        hostId: 'test',
        removeGrants: () => Promise.resolve(),
        storage,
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
    { tokens, waysIn: [], now: Date.now, tailnet: null },
    { listener: 'api', peer: null, cookie: true },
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

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'exec', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'imp:7070', authorization: `Bearer ${made.secret}` },
    }),
    { tokens, waysIn: [], now: Date.now, tailnet: null },
    { listener: 'api', peer: null, cookie: true },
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

test('#authenticate makes a token and its bound key one principal', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'exec', imps: null, sshKeys: [line] },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const api = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'imp:7070', authorization: `Bearer ${made.secret}` },
    }),
    { tokens, waysIn: [], now: Date.now, tailnet: null },
    { listener: 'api', peer: null, cookie: true },
  );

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

  const first = await createToken(
    tokens,
    { name: 'ci', scope: 'exec', imps: null },
    buildMockPrincipal(),
  );

  const [firstId = ''] = first.secret.slice('imp_'.length).split('.');

  await tokens.remove('ci');

  const again = await createToken(
    tokens,
    { name: 'ci', scope: 'exec', imps: null },
    buildMockPrincipal(),
  );

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'imp:7070', authorization: `Bearer ${again.secret}` },
    }),
    { tokens, waysIn: [], now: Date.now, tailnet: null },
    { listener: 'api', peer: null, cookie: true },
  );

  invariant(caller);

  expect(caller.id.sub).not.toBe(`token:${firstId}`);
});

test('#authenticate takes a token under the scheme in any case', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'imp:7070', authorization: 'bearer root-secret' },
    }),
    { tokens, waysIn: [], now: Date.now, tailnet: null },
    { listener: 'api', peer: null, cookie: true },
  );

  expect(caller?.credentialId).toBe(ROOT_TOKEN_ID);
});

test('#authenticate gives an added way in the facts of the request, with no cookie that does not count', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const answer = mock(() => Promise.resolve({ kind: 'absent' } as const));

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'imp:7070', cookie: 'imp_session=planted' },
    }),
    { tokens, waysIn: [{ on: ['api'], authenticate: answer }], now: Date.now, tailnet: null },
    { listener: 'api', peer: null, cookie: false },
  );

  expect(caller).toBeNull();

  expect(answer).toHaveBeenCalledExactlyOnceWith({
    listener: 'api',
    path: '/rpc/imps/list',
    host: 'imp',
    hasAuthorization: false,
    bearer: null,
    sessionCookies: [],
    takesCookies: false,
    isSameOrigin: false,
    isAmbientOrigin: true,
    isSecure: false,
    peerAddress: '',
    inProcess: null,
  });
});

test('#authenticate takes the caller that an added way in finds, before the tailnet peer', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const tailscale = buildStubTailscale();

  tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

  const principal = buildMockPrincipal({ kind: 'dashboard' });

  const caller = await ctx.readCaller(
    new Request('http://localhost:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'localhost:7070' },
    }),
    {
      tokens,
      waysIn: [
        {
          on: ['api'],
          authenticate: () => Promise.resolve({ kind: 'principal', principal }),
        },
      ],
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
          apiHost: null,
          findHostName,
        }),
      },
    },
    { listener: 'api', peer: '100.101.102.103', cookie: true },
  );

  expect(caller).toStrictEqual(principal);
});

test('#authenticate refuses a wrong bearer token, though an added way in would take the request', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const caller = await ctx.readCaller(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { host: 'imp:7070', authorization: 'Bearer wrong' },
    }),
    {
      tokens,
      waysIn: [
        {
          on: ['api'],
          authenticate: () =>
            Promise.resolve({ kind: 'principal', principal: buildMockPrincipal() }),
        },
      ],
      now: Date.now,
      tailnet: null,
    },
    { listener: 'api', peer: null, cookie: true },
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
      waysIn: [],
      now: Date.now,
      tailnet: {
        identities: createTailnetIdentities({
          hostId: 'test',
          rules: [{ match: 'user:alice@example.com', scope: 'read', imps: ['dev-*'] }],
          whois: (address) => runWhois(address, tailscale.run),
          readTailscale: tailscale.readTailscale,
          now: Date.now,
        }),
        knownHosts: createKnownHosts({
          readTailscale: tailscale.readTailscale,
          apiHost: null,
          findHostName,
        }),
      },
    },
    { listener: 'api', peer: '100.101.102.103', cookie: false },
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
      waysIn: [],
      now: Date.now,
      tailnet: {
        identities: createTailnetIdentities({
          hostId: 'test',
          rules: [{ match: 'user:alice@example.com', scope: 'read', imps: ['dev-*'] }],
          whois: (address) => runWhois(address, tailscale.run),
          readTailscale: tailscale.readTailscale,
          now: Date.now,
        }),
        knownHosts: createKnownHosts({
          readTailscale: tailscale.readTailscale,
          apiHost: null,
          findHostName,
        }),
      },
    },
    { listener: 'api', peer: '100.101.102.104', cookie: false },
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
    { tokens, waysIn: [], now: Date.now, tailnet: null },
    { listener: 'api', peer: '100.101.102.103', cookie: false },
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
      waysIn: [],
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
          apiHost: null,
          findHostName,
        }),
      },
    },
    { listener: 'api', peer: '172.17.0.1', cookie: false },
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
      waysIn: [],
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
          apiHost: null,
          findHostName,
        }),
      },
    },
    { listener: 'api', peer: null, cookie: false },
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
      waysIn: [],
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
          apiHost: null,
          findHostName,
        }),
      },
    },
    { listener: 'api', peer: '100.101.102.103', cookie: false },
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
        waysIn: [],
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
            findHostName,
          }),
        },
      },
      { listener: 'api', peer: '100.101.102.103', cookie: false },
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
        waysIn: [],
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
            apiHost: null,
            findHostName,
          }),
        },
      },
      { listener: 'api', peer: '100.101.102.103', cookie: false },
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
      waysIn: [],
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
          apiHost: null,
          findHostName,
        }),
      },
    },
    { listener: 'api', peer: '100.101.102.103', cookie: false },
  );

  expect(caller?.kind).toBe('tailnet');
});

test('#authenticate refuses a removed token’s bearer and does not fall through to an added way in', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'exec', imps: null },
    buildMockPrincipal(),
  );

  await tokens.remove('ci');

  const answer = await authenticate(
    readRequestFacts(
      new Request('http://imp:7070/rpc/imps/list', {
        method: 'POST',
        headers: { host: 'imp:7070', authorization: `Bearer ${made.secret}` },
      }),
      { listener: 'api', peerAddress: null, takesCookies: true },
    ),
    {
      tokens,
      waysIn: [
        {
          on: ['api'],
          authenticate: () =>
            Promise.resolve({ kind: 'principal', principal: buildMockPrincipal() }),
        },
      ],
      now: Date.now,
      tailnet: null,
    },
  );

  expect(answer).toStrictEqual({ kind: 'refused', message: expect.toBeString() });
});

test('#authenticate answers absent when no way in is tried', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const answer = await authenticate(
    readRequestFacts(
      new Request('http://imp:7070/rpc/imps/list', {
        method: 'POST',
        headers: { host: 'imp:7070' },
      }),
      { listener: 'api', peerAddress: null, takesCookies: true },
    ),
    { tokens, waysIn: [], now: Date.now, tailnet: null },
  );

  expect(answer).toStrictEqual({ kind: 'absent' });
});

test('#authenticate gives a bearer token a principal with its ID, grants and revocation IDs', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.loadTokens('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'exec', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const answer = await authenticate(
    readRequestFacts(
      new Request('http://imp:7070/rpc/imps/list', {
        method: 'POST',
        headers: { host: 'imp:7070', authorization: `Bearer ${made.secret}` },
      }),
      { listener: 'api', peerAddress: null, takesCookies: true },
    ),
    { tokens, waysIn: [], now: Date.now, tailnet: null },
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
