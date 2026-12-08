import type { OAuthStateFile } from './parse-oauth-state';

export const GITHUB_APP_REFRESH_LEAD_MS = 10 * 60_000;

export function isGithubAppDue(state: Readonly<OAuthStateFile>, at: number): boolean {
  if (state.accessToken === null || state.expiresAt === null) {
    return true;
  }

  return state.expiresAt - at < GITHUB_APP_REFRESH_LEAD_MS;
}
