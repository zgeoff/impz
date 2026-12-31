import type { SecretKind } from '@impz/api';
import { buildPendingGithubAppFile, formatGithubAppFile } from '../github-app/github-app-file';
import { buildPendingState, formatOAuthState, parseOAuthState } from '../oauth/parse-oauth-state';

interface StoredCredential {
  readonly value: string;
  readonly oauth: { readonly refreshedAt: number | null } | null;
}

interface SecretKindRules {
  readonly formatValueFile: (value: string) => string;
  readonly findCredential: (content: string) => StoredCredential | null;
  readonly isRefreshed: boolean;
}

export const SECRET_KINDS = {
  static: {
    formatValueFile: (value) => value,
    findCredential: (content) => ({ value: content, oauth: null }),
    isRefreshed: false,
  },
  oauth: {
    formatValueFile: (refreshToken) => formatOAuthState(buildPendingState(refreshToken)),
    findCredential: (content) => {
      const state = parseOAuthState(content);

      return state === null || state.accessToken === null
        ? null
        : { value: state.accessToken, oauth: { refreshedAt: state.refreshedAt } };
    },
    isRefreshed: true,
  },

  // The value file holds the App's private key and the outcome of the last mint. The broker mints
  // an installation token for each imp on demand and keeps it in memory, so the file yields no
  // credential.
  'github-app': {
    formatValueFile: (privateKey) => formatGithubAppFile(buildPendingGithubAppFile(privateKey)),
    findCredential: () => null,
    isRefreshed: false,
  },
} as const satisfies Readonly<Record<SecretKind, SecretKindRules>>;
