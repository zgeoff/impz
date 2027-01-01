import type { Log } from '../../core/tables/types';
import { createCredentials } from './credentials/create-credentials';
import { createInstallationTokens } from './github-app/create-installation-tokens';
import { rewriteGithubAppFiles } from './github-app/rewrite-github-app-files';
import { createGrants } from './grants/create-grants';
import type { GrantDeps } from './grants/create-grants';
import { isSameGrantScope } from './grants/is-same-grant-scope';
import { createOAuthRefresher } from './oauth/oauth-refresher';
import type { StartLoop } from './oauth/oauth-refresher';
import type { AnswerTarget, OAuthFetch } from './read-answer';
import { createSecretStore } from './secrets/create-secret-store';
import type { SecretStoreDeps } from './secrets/create-secret-store';
import { removeStaleSecretFiles } from './secrets/remove-stale-secret-files';
import type { SecretFiles } from './secrets/secret-files';
import { listGrantedHosts } from './storage/list-granted-hosts';
import type { SecretTables } from './storage/types';
import type { SecretsAndGrants } from './types';

export interface SecretsAndGrantsDeps extends Pick<SecretStoreDeps, 'listImps' | 'isIdentityOn'> {
  readonly secretTables: SecretTables;
  readonly imps: GrantDeps['imps'];
  readonly files: SecretFiles;

  // sends a request to an OAuth provider or to GitHub
  readonly oauthFetch: OAuthFetch;
  readonly resolveUpstream: AnswerTarget['resolveUpstream'];
  readonly now: () => number;
  readonly startLoop: StartLoop;
  readonly log: Log;
}

// Ends the file work that a stop cut, before anything reads a secret.
export async function createSecretsAndGrants(
  deps: Readonly<SecretsAndGrantsDeps>,
): Promise<SecretsAndGrants> {
  const storage = deps.secretTables;
  const files = deps.files;
  const now = deps.now;
  const log = deps.log;

  await removeStaleSecretFiles({ storage, files, log }, new Date(now()));
  await rewriteGithubAppFiles({ storage, files, log });

  const refresher = createOAuthRefresher({
    storage,
    files,
    resolveUpstream: deps.resolveUpstream,
    fetch: deps.oauthFetch,
    now,
    startLoop: deps.startLoop,
    log,
  });

  const grants = createGrants({
    storage,
    imps: deps.imps,
    onWritten: (impID, secretName, written) => {
      tokens.dropSuperseded(impID, secretName, written);
    },
    onApplied: async () => {
      const granted = await listGrantedHosts(storage, null);

      tokens.prune((impID, secretName, generation, scope) =>
        granted.some(
          (grant) =>
            grant.impID === impID &&
            grant.secretName === secretName &&
            grant.generation === generation &&
            isSameGrantScope(grant.scope, scope),
        ),
      );
    },
    log,
  });

  const tokens = createInstallationTokens({
    storage,
    checkRepoPins: grants.checkRepoPins,
    files,
    target: {
      send: deps.oauthFetch,
      resolveUpstream: deps.resolveUpstream,
      timeoutMs: 30_000,
    },
    now,
    withLock: refresher.withLock,
    log,
  });

  const secrets = createSecretStore({
    storage,
    listImps: deps.listImps,
    files,
    refresher,
    tokens,
    applyGrants: grants.applyGrants,
    isIdentityOn: deps.isIdentityOn,
    now,
    log,
  });

  let draining: Promise<void> | undefined;

  return {
    ...grants,
    ...secrets,
    ...createCredentials({
      storage,
      files,
      tokens,
      refreshAfterRejection: refresher.refreshAfterRejection,
    }),
    listGrantedHosts: () => listGrantedHosts(storage, null),
    startRefreshes: refresher.start,
    stopRefreshes: () => {
      draining ??= refresher.stop();

      return draining;
    },
  };
}
