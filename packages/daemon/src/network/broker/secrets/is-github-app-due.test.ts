import { expect, test } from 'bun:test';
import { buildMockOAuthStateFile } from '../../../test-utils/identity/build-mock-oauth-state-file';
import { isGithubAppDue } from './is-github-app-due';

test('it is due when the secret has no token yet', () => {
  const state = buildMockOAuthStateFile({ accessToken: null, expiresAt: null });

  expect(isGithubAppDue(state, Date.UTC(2026, 0, 1))).toBeTrue();
});

test('it is due when less than 10 minutes remain', () => {
  const now = Date.UTC(2026, 0, 1);
  const state = buildMockOAuthStateFile({ expiresAt: now + 9 * 60_000 });

  expect(isGithubAppDue(state, now)).toBeTrue();
});

test('it is not due when 10 minutes or more remain', () => {
  const now = Date.UTC(2026, 0, 1);
  const state = buildMockOAuthStateFile({ expiresAt: now + 10 * 60_000 });

  expect(isGithubAppDue(state, now)).toBeFalse();
});
