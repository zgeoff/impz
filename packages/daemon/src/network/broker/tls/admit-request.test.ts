import { expect, mock, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import type { NewAuditEntry } from '../../../platform/db/write-audit-entry';
import { buildMockCredential } from '../../../test-utils/network/build-mock-credential';
import { admitRequest } from './admit-request';

test('it admits a request for its host with the granted credential', async () => {
  const credential = buildMockCredential({ secretName: 'gh' });

  const admission = await admitRequest(
    {
      now: Date.now,
      impId: 'imp-1',
      impName: 'dev',
      host: 'api.example.com',
      findCredential: () => Promise.resolve(credential),
      recordAudit: () => {},
    },
    new Request('https://api.example.com/v1/models?limit=2', {
      headers: { host: 'api.example.com' },
    }),
    performance.now(),
    'request',
  );

  invariant(admission.kind === 'admitted');

  expect(admission.credential).toBe(credential);
  expect(admission.auditPath).toBe('/v1/models');
});

test.each([
  [
    'request',
    'GET',
    'https://api.example.com/user',
    { authorization: 'Bearer imp-broker-placeholder' },
  ],
  ['request', 'POST', 'https://api.example.com/v1/chat', { 'content-type': 'application/json' }],
  ['request', 'DELETE', 'https://api.example.com/repos/a/b', {}],
  ['request', 'GET', 'https://api.example.com:443/user', {}],
  ['upgrade', 'GET', 'https://api.example.com/v1/realtime', { upgrade: 'websocket' }],
] as const)(
  'it refuses a %s for %s %s with no granted credential, and records no secret',
  async (kind, method, url, headers) => {
    const recordAudit = mock<(entry: NewAuditEntry) => void>();

    const admission = await admitRequest(
      {
        now: Date.now,
        impId: 'imp-1',
        impName: 'dev',
        host: 'api.example.com',
        findCredential: () => Promise.resolve(null),
        recordAudit,
      },
      new Request(url, { method, headers: { host: 'api.example.com', ...headers } }),
      performance.now(),
      kind,
    );

    invariant(admission.kind === 'refused');

    expect(admission.response.status).toBe(403);

    expect(recordAudit).toHaveBeenCalledExactlyOnceWith({
      impId: 'imp-1',
      impName: 'dev',
      secretName: null,
      at: expect.toBeValidDate(),
      method,
      host: 'api.example.com',
      path: new URL(url).pathname,
      status: 403,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: expect.toBeNumber(),
      reason: 'no-grant',
    });
  },
);

test('it admits a request inside the grant’s filter', async () => {
  const admission = await admitRequest(
    {
      now: Date.now,
      impId: 'imp-1',
      impName: 'dev',
      host: 'api.example.com',
      findCredential: () =>
        Promise.resolve(
          buildMockCredential({ filter: { methods: ['GET'], paths: ['/repos/*/*/issues'] } }),
        ),
      recordAudit: () => {},
    },
    new Request('https://api.example.com/repos/acme/app/issues', {
      headers: { host: 'api.example.com' },
    }),
    performance.now(),
    'request',
  );

  expect(admission.kind).toBe('admitted');
});

test.each([
  ['request', 'POST', 'https://api.example.com/repos/acme/app/issues', '/repos/acme/app/issues'],
  ['request', 'DELETE', 'https://api.example.com/repos/acme/app/issues', '/repos/acme/app/issues'],
  ['request', 'GET', 'https://api.example.com/repos/acme/app/pulls', '/repos/acme/app/pulls'],
  ['request', 'GET', 'https://api.example.com/repos/acme/issues', '/repos/acme/issues'],
  ['request', 'GET', 'https://api.example.com/repos/acme/app/issues/1', '/repos/acme/app/issues/1'],
  ['request', 'GET', 'https://api.example.com/repos//app/issues', '/repos//app/issues'],
  [
    'request',
    'GET',
    'https://api.example.com/repos/acme%2fapp/x/issues',
    '/repos/acme%2fapp/x/issues',
  ],
  ['request', 'GET', 'https://api.example.com/repos/a/b/../../../admin', '/admin'],
  ['request', 'GET', 'https://api.example.com/REPOS/acme/app/issues', '/REPOS/acme/app/issues'],
  ['upgrade', 'GET', 'https://api.example.com/repos/acme/app/pulls', '/repos/acme/app/pulls'],
] as const)(
  'it refuses a %s for %s %s outside the grant’s filter',
  async (kind, method, url, path) => {
    const recordAudit = mock<(entry: NewAuditEntry) => void>();

    const admission = await admitRequest(
      {
        now: Date.now,
        impId: 'imp-1',
        impName: 'dev',
        host: 'api.example.com',
        findCredential: () =>
          Promise.resolve(
            buildMockCredential({ filter: { methods: ['GET'], paths: ['/repos/*/*/issues'] } }),
          ),
        recordAudit,
      },
      new Request(url, { method, headers: { host: 'api.example.com' } }),
      performance.now(),
      kind,
    );

    invariant(admission.kind === 'refused');

    expect(admission.response.status).toBe(403);

    expect(recordAudit).toHaveBeenCalledExactlyOnceWith({
      impId: 'imp-1',
      impName: 'dev',
      secretName: null,
      at: expect.toBeValidDate(),
      method,
      host: 'api.example.com',
      path,
      status: 403,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: expect.toBeNumber(),
      reason: 'outside-filter',
    });
  },
);

test.each([
  [422, 'permissions: actions is not granted', 'HTTP 422: permissions: actions is not granted'],
  [null, 'GitHub gave no answer', 'GitHub gave no answer'],
] as const)(
  'it refuses with 502 a request whose token could not be minted (GitHub status %s), and records GitHub’s status and message',
  async (status, message, detail) => {
    const recordAudit = mock<(entry: NewAuditEntry) => void>();

    const admission = await admitRequest(
      {
        now: Date.now,
        impId: 'imp-1',
        impName: 'dev',
        host: 'api.github.com',
        findCredential: () => Promise.resolve({ mintFailed: { status, message } }),
        recordAudit,
      },
      new Request('https://api.github.com/user', { headers: { host: 'api.github.com' } }),
      performance.now(),
      'request',
    );

    invariant(admission.kind === 'refused');

    const body = await admission.response.text();

    expect(admission.response.status).toBe(502);
    expect(body).toBe(`impd could not get a GitHub token for api.github.com: ${detail}\n`);

    expect(recordAudit).toHaveBeenCalledExactlyOnceWith({
      impId: 'imp-1',
      impName: 'dev',
      secretName: null,
      at: expect.toBeValidDate(),
      method: 'GET',
      host: 'api.github.com',
      path: '/user',
      status: 502,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: expect.toBeNumber(),
      reason: 'mint-failed',
      detail,
    });
  },
);

test('it stamps a refusal’s audit row with the time of the clock', async () => {
  const clock = createFakeClock({ startMs: Date.UTC(2030, 5, 1, 12) });
  const recordAudit = mock<(entry: NewAuditEntry) => void>();

  await admitRequest(
    {
      impId: 'imp-1',
      impName: 'dev',
      host: 'api.example.com',
      findCredential: () => Promise.resolve(null),
      recordAudit,
      now: clock.now,
    },
    new Request('https://api.example.com/user', { headers: { host: 'api.example.com' } }),
    performance.now(),
    'request',
  );

  expect(recordAudit.mock.calls.map(([entry]) => entry.at)).toStrictEqual([
    new Date(Date.UTC(2030, 5, 1, 12)),
  ]);
});
