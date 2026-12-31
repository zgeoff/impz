import type { GithubAppConfig, GrantScope } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { listGrantedRules, readSecret } from '../../../platform/db/create-checked-grant';
import type { ImpRightsWriter } from '../../../platform/db/imp-rights-writer';
import { isSameGrantScope } from '../../../platform/db/is-same-grant-scope';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { AnswerTarget } from '../read-answer';
import type { SecretFiles } from '../secrets/secret-files';
import { formatGithubAppFile, parseGithubAppFile } from './github-app-file';
import type {
  AppReady,
  InstallationSecret,
  InstallationTokens,
  MintFailure,
  MintedToken,
} from './installation-tokens';
import { mintInstallationToken } from './mint-installation-token';
import type { InstallationIdCache } from './mint-installation-token';
import { buildFailure } from './parse-mint-answer';
import { readAppStatus } from './read-app-status';

interface TokenRejection {
  readonly token: string;
  readonly canRetry: boolean;
}

interface KeptGrant {
  readonly generation: string;
  readonly scope: GrantScope | null;
}

export interface InstallationTokenCache extends InstallationTokens {
  // after a 401: forgets the token and, for a request that can be sent again, reads a new one.
  // Answers whether to send the request again, which is whether a mint was tried. A key forces a
  // mint at most once in 5 minutes, and inside that window the answer is false.
  readonly reject: (
    impId: string,
    secret: Readonly<InstallationSecret>,
    scope: Readonly<GrantScope>,
    rejection: Readonly<TokenRejection>,
  ) => Promise<boolean>;

  // asks GitHub for the App with the key and client ID a secret would store, which proves both; no
  // installation is known until a grant names its owner. Keeps nothing.
  readonly test: (
    githubApp: Readonly<GithubAppConfig>,
    privateKey: string,
  ) => Promise<AppReady | MintFailure>;

  // writes the outcome of a mint or a test to the secret's value file, when that file is still the
  // secret's
  readonly record: (
    secret: Readonly<InstallationSecret>,
    outcome: MintedToken | AppReady | MintFailure,
  ) => Promise<void>;

  readonly dropSecret: (name: string) => void;

  // forgets every entry of the imp and secret, expired ones too, except those of the grant kept;
  // null keeps none. A grant write calls it before it commits, so no request reads the new grant
  // while a token of an old one is cached.
  readonly dropSuperseded: (
    impId: string,
    secretName: string,
    kept: Readonly<KeptGrant> | null,
  ) => void;

  // forgets each entry that `keep` refuses; an entry of a scope that its grant no longer has goes
  // too, so a grant that returns to an old scope starts with no token of the old one
  readonly prune: (
    keep: (
      impId: string,
      secretName: string,
      generation: string,
      scope: Readonly<GrantScope>,
    ) => boolean,
  ) => void;
}

interface InstallationTokenDeps {
  readonly db: ImpDatabase;
  readonly checkRepoPins: ImpRightsWriter['checkRepoPins'];
  readonly files: Pick<SecretFiles, 'read' | 'rewrite'>;
  readonly target: AnswerTarget;
  readonly now: () => number;
  readonly withLock: <T>(name: string, work: () => Promise<T>) => Promise<T>;
}

interface Entry {
  readonly impId: string;
  readonly secretName: string;
  readonly generation: string;
  readonly scope: Readonly<GrantScope>;
  token: MintedToken | null;
  failure: { readonly at: number; readonly result: MintFailure } | null;
  inflight: Promise<MintedToken | MintFailure> | null;
  forcedAt: number | null;
}

const TOKEN_LEAD_MS = 10 * 60_000;
const FAILURE_MEMORY_MS = 30_000;
const FORCED_MINT_FLOOR_MS = 5 * 60_000;

export function createInstallationTokens(deps: InstallationTokenDeps): InstallationTokenCache {
  const entries = new Map<string, Entry>();

  // the installation ID of each secret's App on each owner, beside the tokens it minted
  const installationIds = new Map<string, { readonly secretName: string; readonly id: string }>();

  const buildInstallationIdCache = (
    secret: Readonly<InstallationSecret>,
    owner: string,
  ): InstallationIdCache => {
    const key = JSON.stringify([secret.name, secret.generation, owner.toLowerCase()]);

    return {
      read: () => installationIds.get(key)?.id,
      write: (id) => {
        installationIds.set(key, { secretName: secret.name, id });
      },
      drop: () => {
        installationIds.delete(key);
      },
    };
  };

  const getEntry = (
    impId: string,
    secret: Readonly<InstallationSecret>,
    scope: Readonly<GrantScope>,
  ): Entry => {
    const key = buildKey(impId, secret, scope);
    const found = entries.get(key);

    if (found !== undefined) {
      return found;
    }

    const made: Entry = {
      impId,
      secretName: secret.name,
      generation: secret.generation,
      scope,
      token: null,
      failure: null,
      inflight: null,
      forcedAt: null,
    };

    entries.set(key, made);

    return made;
  };

  // the old token serves until it expires when the new mint fails
  const pickServed = (entry: Readonly<Entry>, result: MintedToken | MintFailure) =>
    result.kind === 'failed' && entry.token !== null && entry.token.expiresAt > deps.now()
      ? entry.token
      : result;

  const record = async (
    secret: Readonly<InstallationSecret>,
    outcome: MintedToken | AppReady | MintFailure,
  ): Promise<void> => {
    try {
      await deps.withLock(secret.name, async () => {
        const current = await readSecret(deps.db, secret.name);

        if (current?.valueFile !== secret.valueFile || current.generation !== secret.generation) {
          return;
        }

        const text = deps.files.read(current.valueFile);
        const file = text === null ? null : parseGithubAppFile(text);

        if (file === null) {
          return;
        }

        deps.files.rewrite(
          current.valueFile,
          formatGithubAppFile({
            ...file,
            status: outcome.kind === 'failed' ? 'failed' : 'ready',
            lastMintAt: deps.now(),
            error: outcome.kind === 'failed' ? outcome.error.slice(0, 200) : null,
          }),
        );
      });
    } catch (error) {
      getImpdLogger('broker').warning(
        'github-app secret {name}: could not record the outcome of a mint: {error}',
        { name: secret.name, error: getErrorMessage(error) },
      );
    }
  };

  // a mint's token is kept only while the secret is the one the mint started with and the imp
  // still holds the grant
  const probeCurrent = async (
    impId: string,
    secret: Readonly<InstallationSecret>,
    scope: Readonly<GrantScope>,
  ): Promise<boolean> => {
    const granted = await listGrantedRules(deps.db, impId);

    return granted.some(
      (rule) =>
        rule.secretName === secret.name &&
        rule.generation === secret.generation &&
        rule.valueFile === secret.valueFile &&
        isSameGrantScope(rule.scope, scope),
    );
  };

  // a token's repos must be the repos the grant first reached
  const checkPins = async (
    impId: string,
    secret: Readonly<InstallationSecret>,
    scope: Readonly<GrantScope>,
    result: MintedToken | MintFailure,
  ): Promise<MintedToken | MintFailure> => {
    if (result.kind === 'failed' || scope.repositories === 'all') {
      return result;
    }

    const pinned = await deps.checkRepoPins(
      { impId, secretName: secret.name, generation: secret.generation, scope },
      result.repositories ?? [],
    );

    if (pinned.kind === 'blocked') {
      return buildFailure(
        null,
        pinned.message,
        'the imp could not store the token’s repository IDs',
      );
    }

    if (pinned.kind !== 'moved') {
      return result;
    }

    return buildFailure(
      null,
      `GitHub’s token covers another repo than the one the grant first reached as ${pinned.fullName}`,
      'a repo’s ID differs from the one the grant first reached',
    );
  };

  const runMint = async (
    entry: Entry,
    impId: string,
    secret: Readonly<InstallationSecret>,
    scope: Readonly<GrantScope>,
  ): Promise<MintedToken | MintFailure> => {
    const text = deps.files.read(secret.valueFile);
    const file = text === null ? null : parseGithubAppFile(text);

    const result =
      file === null
        ? buildFailure(
            null,
            'impd could not read the secret’s private key',
            'value file missing or unreadable',
          )
        : await mintInstallationToken(deps.target, deps.now(), {
            githubApp: secret.githubApp,
            privateKey: file.privateKey,
            scope,
            installationIds: buildInstallationIdCache(secret, scope.owner),
          });

    const checked = await checkPins(impId, secret, scope, result);

    // the secret's own outcome is recorded whether or not the imp still holds the grant
    await record(secret, checked);

    // last before the token is kept, so a change that landed during the mint is seen
    if (!(await probeCurrent(impId, secret, scope))) {
      return buildFailure(
        null,
        'the secret or its grant changed during the mint',
        'the secret or its grant changed during the mint',
      );
    }

    if (checked.kind === 'token') {
      entry.token = checked;
      entry.failure = null;
    } else {
      entry.failure = { at: deps.now(), result: checked };

      getImpdLogger('broker').warning(
        'github-app secret {name}: a mint for imp {impId} failed: {error}',
        { name: secret.name, impId, error: checked.error },
      );
    }

    return checked;
  };

  const read: InstallationTokens['read'] = async (impId, secret, scope) => {
    const entry = getEntry(impId, secret, scope);
    const at = deps.now();

    if (entry.token !== null && entry.token.expiresAt - at > TOKEN_LEAD_MS) {
      return entry.token;
    }

    if (entry.inflight !== null) {
      const shared = await entry.inflight;

      return pickServed(entry, shared);
    }

    if (entry.failure !== null && at - entry.failure.at < FAILURE_MEMORY_MS) {
      return pickServed(entry, entry.failure.result);
    }

    const minting = runMint(entry, impId, secret, scope);

    entry.inflight = minting;

    try {
      const minted = await minting;

      return pickServed(entry, minted);
    } finally {
      entry.inflight = null;
    }
  };

  return {
    read,

    drop: (impId, secret, scope, value) => {
      const entry = entries.get(buildKey(impId, secret, scope));

      if (entry?.token?.value === value) {
        entry.token = null;
      }
    },

    reject: async (impId, secret, scope, rejection) => {
      const entry = entries.get(buildKey(impId, secret, scope));

      if (entry === undefined) {
        return false;
      }

      if (entry.token !== null && entry.token.value !== rejection.token) {
        return rejection.canRetry;
      }

      // the token is forgotten even when no mint follows
      entry.token = null;

      const at = deps.now();

      if (entry.forcedAt !== null && at - entry.forcedAt < FORCED_MINT_FLOOR_MS) {
        return false;
      }

      entry.forcedAt = at;

      if (!rejection.canRetry) {
        return false;
      }

      // a failed mint is remembered, so the request that asks again gets the failure
      await read(impId, secret, scope);

      return true;
    },

    test: (githubApp, privateKey) => readAppStatus(deps.target, deps.now(), githubApp, privateKey),

    record,

    dropSecret: (name) => {
      for (const [key, entry] of entries) {
        if (entry.secretName === name) {
          entries.delete(key);
        }
      }

      for (const [key, installation] of installationIds) {
        if (installation.secretName === name) {
          installationIds.delete(key);
        }
      }
    },

    dropSuperseded: (impId, secretName, kept) => {
      for (const [key, entry] of entries) {
        const isKept =
          kept !== null &&
          entry.generation === kept.generation &&
          isSameGrantScope(kept.scope, entry.scope);

        if (entry.impId === impId && entry.secretName === secretName && !isKept) {
          entries.delete(key);
        }
      }
    },

    prune: (keep) => {
      for (const [key, entry] of entries) {
        if (!keep(entry.impId, entry.secretName, entry.generation, entry.scope)) {
          entries.delete(key);
        }
      }
    },
  };
}

function buildKey(
  impId: string,
  secret: Readonly<InstallationSecret>,
  scope: Readonly<GrantScope>,
): string {
  // null for the whole installation, so a list never matches it; two owners' repos of one name
  // never share a key
  const repositories = scope.repositories === 'all' ? null : scope.repositories.toSorted();

  return JSON.stringify([
    impId,
    secret.name,
    secret.generation,
    secret.valueFile,
    scope.kind,
    scope.owner.toLowerCase(),
    repositories,
  ]);
}
