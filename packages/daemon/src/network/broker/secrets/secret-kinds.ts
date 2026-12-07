import type { SecretKind } from '@impz/api';
import { buildPendingState, formatOAuthState, parseOAuthState } from './parse-oauth-state';

interface StoredCredential {
  readonly value: string;
  readonly oauth: { readonly refreshedAt: number | null } | null;
}

interface SecretKindRules {
  readonly formatValueFile: (value: string) => string;
  readonly findCredential: (content: string, at: number) => StoredCredential | null;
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

  // The state file keeps the App's private key where an oauth secret keeps its refresh token.
  // An installation token that has expired is not sent: GitHub refuses it, and a stale one hides
  // that the mint is failing.
  'github-app': {
    formatValueFile: (privateKey) => formatOAuthState(buildPendingState(privateKey)),
    findCredential: (content, at) => {
      const state = parseOAuthState(content);

      if (state === null || state.accessToken === null) {
        return null;
      }

      if (state.expiresAt !== null && state.expiresAt <= at) {
        return null;
      }

      return { value: state.accessToken, oauth: { refreshedAt: state.refreshedAt } };
    },
    isRefreshed: true,
  },
} as const satisfies Readonly<Record<SecretKind, SecretKindRules>>;
