import type { GithubAppConfig, GrantScope } from '@impz/api';

// The part of a stored github-app secret a mint reads.
export interface InstallationSecret {
  readonly name: string;
  readonly generation: string;
  readonly valueFile: string;
  readonly githubApp: GithubAppConfig;
}

export interface MintedToken {
  readonly kind: 'token';
  readonly value: string;
  readonly expiresAt: number;

  // the repos GitHub says the token covers, as owner/name with their IDs; none for a token for
  // every repo
  readonly repositories?: readonly { readonly fullName: string; readonly id: number }[];
}

// GitHub accepted the App's key and client ID, with no installation asked for
export interface AppReady {
  readonly kind: 'ready';
}

export interface MintFailure {
  readonly kind: 'failed';

  // GitHub's status; null when GitHub gave no answer or the JWT could not be signed
  readonly status: number | null;

  // GitHub's message, or impd's words when GitHub gave none. Only the audit row and the guest's 502
  // carry it, because it can name a repo.
  readonly message: string;

  // GitHub's status and impd's own words, such as `HTTP 404 from GitHub`; what `secrets.list` shows
  readonly error: string;
}

export interface InstallationTokens {
  readonly read: (
    impId: string,
    secret: Readonly<InstallationSecret>,
    scope: Readonly<GrantScope>,
  ) => Promise<MintedToken | MintFailure>;

  // after a 401: forgets the token when it is still the one cached
  readonly drop: (
    impId: string,
    secret: Readonly<InstallationSecret>,
    scope: Readonly<GrantScope>,
    value: string,
  ) => void;
}
