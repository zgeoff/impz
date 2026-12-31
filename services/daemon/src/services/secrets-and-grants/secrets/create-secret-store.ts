import type { Secret, SecretAdd, SecretAdded } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { LiveCheck, LiveGuard } from '../../../platform/db/types';
import {
  buildConflictError,
  buildNotFoundError,
} from '../../../platform/errors/build-not-found-error';
import { ImpdError } from '../../../platform/errors/impd-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { requireAllowed } from '../../access/principal/require-allowed';
import type { InstallationTokenCache } from '../github-app/create-installation-tokens';
import { formatGithubAppFile, parseGithubAppFile } from '../github-app/github-app-file';
import type { MintFailure } from '../github-app/installation-tokens';
import type { OAuthRefresher } from '../oauth/oauth-refresher';
import { findIdClaims, parseOAuthState } from '../oauth/parse-oauth-state';
import { removeFileRemoval } from '../storage/list-file-removals';
import { listLiveGrants } from '../storage/list-live-grants';
import { listSecrets } from '../storage/list-secrets';
import { readSecret } from '../storage/read-secret';
import type { NewSecret, SecretRecord, SecretTableSource } from '../storage/types';
import { createSecret, removeSecret, upsertSecret } from '../storage/upsert-secret';
import { buildStoredBinding } from './build-stored-binding';
import type { StoredBinding } from './build-stored-binding';
import { buildValueFile } from './secret-files';
import type { SecretFiles } from './secret-files';
import { SECRET_KINDS } from './secret-kinds';

interface SecretStore {
  readonly addSecret: (input: Readonly<SecretAdd>, guard?: LiveGuard) => Promise<SecretAdded>;

  // `canSee` says by ID which granted imps the caller may see; a secret names no other imp
  readonly listSecrets: (canSee: (impId: string) => boolean) => Promise<Secret[]>;

  readonly refreshSecret: (name: string, guard?: LiveGuard) => Promise<Secret>;
  readonly removeSecret: (name: string, guard?: LiveGuard) => Promise<void>;
}

interface NamedImp {
  readonly id: string;
  readonly name: string;
}

interface SecretStoreDeps {
  readonly db: SecretTableSource;

  // by name, the order in which a secret names its imps
  readonly listImps: () => Promise<readonly NamedImp[]>;
  readonly files: SecretFiles;
  readonly refresher: OAuthRefresher;
  readonly tokens: InstallationTokenCache;

  readonly applyGrants: () => Promise<void>;
  readonly isIdentityOn: boolean;
  readonly now: () => number;
}

export function createSecretStore(deps: SecretStoreDeps): SecretStore {
  const db = deps.db;
  const files = deps.files;
  const refresher = deps.refresher;
  const now = deps.now;

  const listHolders = async (): Promise<{ readonly secret: string; readonly imp: NamedImp }[]> => {
    const live = await listLiveGrants(db, null);
    const imps = await deps.listImps();

    return imps.flatMap((imp) =>
      live
        .filter((entry) => entry.grant.impID === imp.id)
        .map((entry) => ({ secret: entry.secret.name, imp })),
    );
  };

  const readApiSecret = async (secret: SecretRecord): Promise<Secret> => {
    const holders = await listHolders();

    return buildSecretView(
      secret,
      holders.filter((entry) => entry.secret === secret.name).map((entry) => entry.imp.name),
    );
  };

  const buildSecretView = (secret: SecretRecord, imps: readonly string[]): Secret => {
    const shown: Secret = {
      name: secret.name,
      kind: secret.kind,
      rules: secret.rules,
      env: secret.env,
      imps,
      createdAt: secret.createdAt,
      generation: secret.generation,
    };

    const text = secret.kind === 'static' ? null : files.read(secret.valueFile);

    if (secret.githubApp !== null) {
      const file = text === null ? null : parseGithubAppFile(text);

      return {
        ...shown,
        githubApp: {
          ...secret.githubApp,
          status: file?.status ?? 'failed',
          lastMintAt: toDate(file?.lastMintAt),
          error: file === null ? 'value file missing or unreadable' : file.error,
        },
      };
    }

    if (secret.oauth === null) {
      return shown;
    }

    const stored = text === null ? null : parseOAuthState(text);

    return {
      ...shown,
      oauth: {
        ...secret.oauth,
        status: stored?.status ?? 'needs_login',
        expiresAt: toDate(stored?.expiresAt),
        refreshedAt: toDate(stored?.refreshedAt),
        error: stored === null ? 'value file missing or unreadable' : stored.error,
        idClaims: findIdClaims(stored?.idToken ?? null),
      },
    };
  };

  const writeSecretRow = async (
    secret: Readonly<NewSecret>,
    input: Readonly<SecretAdd>,
    check: LiveCheck,
  ): Promise<{
    readonly secret: SecretRecord;
    readonly oldValueFile: string | null;
    readonly droppedGrants: number;
  }> => {
    try {
      if (input.replace !== true) {
        const made = await createSecret(db, secret, check);

        if (made === null) {
          throw buildConflictError('secret', secret.name);
        }

        return { secret: made, oldValueFile: null, droppedGrants: 0 };
      }

      const outcome = await upsertSecret(db, secret, input.rebind === true, check);

      if (outcome.kind === 'binding-changed') {
        throw buildBindingChangedError(secret.name);
      }

      return outcome;
    } catch (error) {
      files.remove(secret.valueFile);
      throw error;
    }
  };

  // GitHub has accepted a github-app secret's App key and client ID by the time its file is written
  const buildValueText = (input: Readonly<SecretAdd>, binding: Readonly<StoredBinding>): string =>
    binding.githubApp === undefined
      ? SECRET_KINDS[binding.kind].formatValueFile(input.value)
      : formatGithubAppFile({
          // oxlint-disable-next-line id-length -- `v` is the state file's version field
          v: 1,
          privateKey: input.value,
          status: 'ready',
          lastMintAt: now(),
          error: null,
        });

  const removeDisplacedFile = async (file: string): Promise<void> => {
    try {
      files.remove(file);

      await removeFileRemoval(db, file);
    } catch (error) {
      getImpdLogger('broker').warning('could not remove an old secret value file: {error}', {
        error: getErrorMessage(error),
      });
    }
  };

  return {
    addSecret: async (input, guard) => {
      const binding = buildStoredBinding(input);

      if (!deps.isIdentityOn && binding.rules.some((rule) => rule.identity === true)) {
        throw new ImpdError('PRECONDITION_FAILED', {
          message:
            'identity is off on this impd; set IMP_IDENTITY_ISSUER and restart it before a secret asks for it',
        });
      }

      if (binding.githubApp !== undefined) {
        const minted = await deps.tokens.test(binding.githubApp, input.value);

        if (minted.kind === 'failed') {
          throw buildMintFailedError(minted);
        }
      }

      const kind = SECRET_KINDS[binding.kind];

      const saved = await refresher.withLock(input.name, async () => {
        const valueFile = buildValueFile(input.name);
        const valueText = buildValueText(input, binding);

        // decides the caller's grants again, on the row as the write's own transaction reads it,
        // then writes the value file, so nothing reaches the disk for a caller it refuses; a later
        // failure removes the file again
        const check: LiveCheck = async (trx) => {
          const live = await guard?.(trx);

          requireAllowed(live, 'manage', { on: 'host' });

          files.write(valueFile, valueText);
        };

        const written = await writeSecretRow(
          { name: input.name, ...binding, valueFile },
          input,
          check,
        );

        if (written.oldValueFile !== null) {
          await removeDisplacedFile(written.oldValueFile);

          deps.tokens.dropSecret(input.name);
        }

        return written;
      });

      // outside the lock: the drain waits on requests whose mint records its outcome under it
      if (saved.oldValueFile !== null) {
        await deps.applyGrants();
      }

      if (kind.isRefreshed) {
        await refresher.refresh(input.name, true);
      }

      const latest = await readSecret(db, input.name);
      const shown = await readApiSecret(latest ?? saved.secret);

      return { ...shown, droppedGrants: saved.droppedGrants };
    },

    listSecrets: async (canSee) => {
      const secrets = await listSecrets(db);
      const holders = await listHolders();

      return secrets.map((secret) =>
        buildSecretView(
          secret,
          holders
            .filter((entry) => entry.secret === secret.name && canSee(entry.imp.id))
            .map((entry) => entry.imp.name),
        ),
      );
    },

    refreshSecret: async (name, guard) => {
      const secret = await readSecret(db, name);

      if (secret === undefined) {
        throw buildNotFoundError('secret', name);
      }

      const app = secret.githubApp;

      if (!SECRET_KINDS[secret.kind].isRefreshed && app === null) {
        throw new ImpdError('BAD_REQUEST', {
          message: `secret ${name} is not an oauth or github-app secret`,
        });
      }

      const checkLive =
        guard === undefined
          ? undefined
          : async () => {
              const fresh = await guard();

              requireAllowed(fresh, 'manage', { on: 'host' });
            };

      if (app === null) {
        await refresher.refresh(name, true, checkLive);
      } else {
        await checkLive?.();

        const text = files.read(secret.valueFile);
        const file = text === null ? null : parseGithubAppFile(text);

        if (file !== null) {
          const outcome = await deps.tokens.test(app, file.privateKey);

          await deps.tokens.record(
            {
              name: secret.name,
              generation: secret.generation,
              valueFile: secret.valueFile,
              githubApp: app,
            },
            outcome,
          );
        }
      }

      const current = await readSecret(db, name);

      if (current === undefined) {
        throw buildNotFoundError('secret', name);
      }

      return readApiSecret(current);
    },

    removeSecret: async (name, guard) => {
      await refresher.withLock(name, async () => {
        const valueFile = await removeSecret(db, name, guard);

        if (valueFile === null) {
          throw buildNotFoundError('secret', name);
        }

        await removeDisplacedFile(valueFile);

        deps.tokens.dropSecret(name);
      });

      // outside the lock: the drain waits on requests whose mint records its outcome under it
      await deps.applyGrants();
    },
  };
}

function toDate(durationMs: number | null | undefined): Date | null {
  return durationMs === null || durationMs === undefined ? null : new Date(durationMs);
}

function buildBindingChangedError(name: string) {
  return new ImpdError('CONFLICT', {
    message: `secret ${name} would get other hosts, headers or permissions; a rebind (--rebind) drops its grants`,
    data: { kind: 'secret', name, reason: 'binding_changed' },
  });
}

function buildMintFailedError(failure: Readonly<MintFailure>) {
  return new ImpdError('MINT_FAILED', {
    message: `GitHub refused this secret's App key or client ID: ${failure.error}: ${failure.message}`,
    data: {
      status: failure.status !== null && failure.status >= 500 ? null : failure.status,
      message: failure.message,
    },
  });
}
