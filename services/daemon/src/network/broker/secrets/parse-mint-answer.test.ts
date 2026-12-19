import { expect, test } from 'bun:test';
import { buildMintBody } from './mint-installation-token';
import { parseMintAnswer } from './parse-mint-answer';

function setupTest() {
  const now = Date.UTC(2026, 0, 1);

  return {
    now,
    all: { kind: 'github-app', owner: 'octo-org', repositories: 'all' } as const,
    buildAnswer: (extra: object = {}): string =>
      JSON.stringify({
        token: 'ghs_fake',
        expires_at: new Date(now + 3_600_000).toISOString(),
        ...extra,
      }),
  };
}

test('it reads the token and when it expires from GitHub’s answer', () => {
  const ctx = setupTest();

  expect(
    parseMintAnswer(201, ctx.buildAnswer(), { permissions: undefined, scope: ctx.all }, ctx.now),
  ).toStrictEqual({
    kind: 'token',
    value: 'ghs_fake',
    expiresAt: ctx.now + 3_600_000,
  });
});

test.each([
  ['a body that is not JSON', 201, 'oops'],
  ['a token with a space', 201, '{"token":"a b","expires_at":"2026-01-01T01:00:00Z"}'],
  ['an expiry that is not a date', 201, '{"token":"ghs_fake","expires_at":"soon"}'],
  ['an expiry that has passed', 201, '{"token":"ghs_fake","expires_at":"2025-12-31T23:59:59Z"}'],
])('it fails a mint with %s, with no status', (_name, status, body) => {
  const ctx = setupTest();

  expect(
    parseMintAnswer(status, body, { permissions: undefined, scope: ctx.all }, ctx.now),
  ).toMatchObject({
    kind: 'failed',
    status: null,
  });
});

test.each([
  [401, 401, 'HTTP 401 from GitHub'],
  [404, 404, 'HTTP 404 from GitHub'],
  [422, 422, 'HTTP 422 from GitHub'],
  [500, 500, 'HTTP 500 from GitHub'],
  [503, 503, 'HTTP 503 from GitHub'],
])('it reports GitHub’s %s as the status %s with the error %s', (answered, status, error) => {
  const ctx = setupTest();

  expect(
    parseMintAnswer(
      answered,
      '{"message":"nope"}',
      { permissions: undefined, scope: ctx.all },
      ctx.now,
    ),
  ).toStrictEqual({ kind: 'failed', status, message: 'nope', error });
});

test('it falls back to impd’s own words when GitHub gives no message', () => {
  const ctx = setupTest();

  expect(
    parseMintAnswer(404, '', { permissions: undefined, scope: ctx.all }, ctx.now),
  ).toStrictEqual({
    kind: 'failed',
    status: 404,
    message: 'HTTP 404 from GitHub',
    error: 'HTTP 404 from GitHub',
  });
});

test('it cuts a very long message from GitHub', () => {
  const ctx = setupTest();

  const answer = parseMintAnswer(
    422,
    JSON.stringify({ message: 'x'.repeat(2000) }),
    { permissions: undefined, scope: ctx.all },
    ctx.now,
  );

  const length = answer.kind === 'failed' ? answer.message.length : 0;

  expect(length).toBe(500);
});

test.each([
  ['the same permissions', { contents: 'read' }, { contents: 'read' }, true],
  [
    'the same permissions and GitHub’s metadata read',
    { contents: 'read' },
    { contents: 'read', metadata: 'read' },
    true,
  ],
  ['a permission of another level', { contents: 'read' }, { contents: 'write' }, false],
  ['an extra permission', { contents: 'read' }, { contents: 'read', issues: 'read' }, false],
  ['a missing permission', { contents: 'read', issues: 'read' }, { contents: 'read' }, false],
  [
    'metadata at another level than the one asked',
    { metadata: 'read' },
    { metadata: 'write' },
    false,
  ],
  [
    'no permissions in the answer for a secret that has some',
    { contents: 'read' },
    undefined,
    false,
  ],
  ['any permissions when the secret names none', undefined, { contents: 'write' }, true],
] as const)(
  'it compares a mint’s answer with the secret’s permissions: %s',
  (_name, wanted, answered, isAccepted) => {
    const ctx = setupTest();
    const extra = answered === undefined ? {} : { permissions: answered };

    const answer = parseMintAnswer(
      201,
      ctx.buildAnswer(extra),
      { permissions: wanted, scope: ctx.all },
      ctx.now,
    );

    expect(answer.kind === 'token').toBe(isAccepted);
  },
);

test.each([
  ['the same repos in another order and case', ['b', 'a'], ['Octo-Org/A', 'octo-org/b'], true],
  ['another repo', ['a'], ['octo-org/b'], false],
  ['an extra repo', ['a'], ['octo-org/a', 'octo-org/b'], false],
  ['the same name under another owner', ['a'], ['other-org/a'], false],
  ['no repos in the answer', ['a'], undefined, false],
] as const)(
  'it compares a mint’s answer with the scope’s repositories: %s',
  (_name, wanted, answered, isAccepted) => {
    const ctx = setupTest();

    const extra =
      answered === undefined
        ? {}
        : {
            repositories: answered.map((fullName, index) => ({
              full_name: fullName,
              id: index + 1,
            })),
          };

    const answer = parseMintAnswer(
      201,
      ctx.buildAnswer(extra),
      {
        permissions: undefined,
        scope: { kind: 'github-app', owner: 'octo-org', repositories: wanted },
      },
      ctx.now,
    );

    expect(answer.kind === 'token').toBe(isAccepted);
  },
);

test.each([
  [
    'no permissions and every repo',
    undefined,
    { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
    undefined,
  ],
  [
    'an empty permission set',
    {},
    { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
    undefined,
  ],
  [
    'permissions',
    { contents: 'read' },
    { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
    '{"permissions":{"contents":"read"}}',
  ],
  [
    'repositories, sorted',
    undefined,
    { kind: 'github-app', owner: 'octo-org', repositories: ['b', 'a'] },
    '{"repositories":["a","b"]}',
  ],
  [
    'both',
    { issues: 'write' },
    { kind: 'github-app', owner: 'octo-org', repositories: ['a'] },
    '{"permissions":{"issues":"write"},"repositories":["a"]}',
  ],
] as const)('#buildMintBody sends %s', (_name, permissions, scope, body) => {
  expect(buildMintBody(permissions, scope)).toBe(body);
});

test('it reads each repo’s full name and ID from the answer for a scope with a list', () => {
  const ctx = setupTest();

  const answer = parseMintAnswer(
    201,
    ctx.buildAnswer({ repositories: [{ name: 'widgets', full_name: 'octo-org/widgets', id: 11 }] }),
    {
      permissions: undefined,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    },
    ctx.now,
  );

  expect(answer).toMatchObject({
    kind: 'token',
    repositories: [{ fullName: 'octo-org/widgets', id: 11 }],
  });
});

test('it refuses a token whose repo has the scope’s name under another owner', () => {
  const ctx = setupTest();

  const answer = parseMintAnswer(
    201,
    ctx.buildAnswer({
      repositories: [{ name: 'widgets', full_name: 'other-org/widgets', id: 11 }],
    }),
    {
      permissions: undefined,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    },
    ctx.now,
  );

  expect(answer).toMatchObject({
    kind: 'failed',
    status: null,
    error: 'repositories in the answer differ from the grant’s',
  });
});

test.each([
  ['repos of the scope’s owner, in another case', ['Octo-Org/widgets', 'octo-org/gadgets'], true],
  ['no repos', [], true],
  ['a repo of another owner, as after the owner’s rename', ['new-team/widgets'], false],
] as const)(
  'it compares the owner of each repo an answer lists with a scope of every repo: %s',
  (_name, answered, isAccepted) => {
    const ctx = setupTest();

    const answer = parseMintAnswer(
      201,
      ctx.buildAnswer({
        repositories: answered.map((fullName, index) => ({ full_name: fullName, id: index + 1 })),
      }),
      { permissions: undefined, scope: ctx.all },
      ctx.now,
    );

    expect(answer.kind === 'token').toBe(isAccepted);
  },
);

test('it fails a mint whose answer gives a repo no ID, so the repo cannot be pinned', () => {
  const ctx = setupTest();

  const answer = parseMintAnswer(
    201,
    ctx.buildAnswer({ repositories: [{ full_name: 'octo-org/widgets' }] }),
    {
      permissions: undefined,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    },
    ctx.now,
  );

  expect(answer).toMatchObject({ kind: 'failed', status: null });
});
