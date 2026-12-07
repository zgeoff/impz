import type { OAuthStateFile } from './parse-oauth-state';

const MIN_LEAD_MS = 10 * 60_000;

export function isGithubAppDue(state: Readonly<OAuthStateFile>, at: number): boolean {
  if (state.accessToken === null || state.expiresAt === null) {
    return true;
  }

  return state.expiresAt - at < MIN_LEAD_MS;
}
