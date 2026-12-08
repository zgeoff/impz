import { expect, test } from 'bun:test';
import { parseInstallationTokenAnswer } from './parse-installation-token-answer';

test('it reads the token and when it expires from GitHub’s answer', () => {
  const answer = JSON.stringify({
    token: 'ghs_fake',
    expires_at: new Date(Date.UTC(2026, 0, 1) + 3_600_000).toISOString(),
  });

  expect(parseInstallationTokenAnswer(201, answer, Date.UTC(2026, 0, 1))).toStrictEqual({
    kind: 'ok',
    tokens: {
      accessToken: 'ghs_fake',
      refreshToken: null,
      idToken: null,
      expiresInMs: null,
      expiresAt: Date.UTC(2026, 0, 1) + 3_600_000,
    },
  });
});

test.each([
  ['an error status', 401, '{"message":"Bad credentials"}'],
  ['a body that is not JSON', 201, 'oops'],
  ['a token with a space', 201, '{"token":"a b","expires_at":"2026-01-01T01:00:00Z"}'],
  ['an expiry that is not a date', 201, '{"token":"ghs_fake","expires_at":"soon"}'],
  ['an expiry that has passed', 201, '{"token":"ghs_fake","expires_at":"2025-12-31T23:59:59Z"}'],
])('it calls %s transient', (_name, status, body) => {
  expect(parseInstallationTokenAnswer(status, body, Date.UTC(2026, 0, 1)).kind).toBe('transient');
});
