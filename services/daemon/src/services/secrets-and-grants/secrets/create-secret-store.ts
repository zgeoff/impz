import type { ImpAttributes, Secret, SecretAdd } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Log, Trx } from '../../../core/tables/types';
import type { InstallationTokenCache } from '../github-app/create-installation-tokens';
import { formatGithubAppFile, parseGithubAppFile } from '../github-app/github-app-file';
import type { MintFailure } from '../github-app/installation-tokens';
import type { OAuthRefresher } from '../oauth/oauth-refresher';
import { findIdClaims, parseOAuthState } from '../oauth/parse-oauth-state';
import { removeFileRemoval } from '../storage/list-file-removals';
import { listLiveGrants } from '../storage/list-live-grants';
import { listSecrets } from '../storage/list-secrets';
import { readSecret } from '../storage/read-secret';
import type { NewSecret, SecretRecord, SecretTables } from '../storage/types';
import { createSecret, removeSecret, upsertSecret } from '../storage/upsert-secret';
import type { SecretStore } from '../types';
import { buildStoredBinding } from './build-stored-binding';
import type { StoredBinding } from './build-stored-binding';
import { buildValueFile } from './secret-files';
import type { SecretFiles } from './secret-files';
import { SECRET_KINDS } from './secret-kinds';

interface SavedSecret {
  readonly secret: SecretRecord;
  readonly oldValueFile: string | null;
  readonly droppedGrants: number;
}

export interface SecretStoreDeps {
  readonly storage: SecretTables;

  // by name, the order in which a secret names its imps
  readonly listImps: () => Promise<readonly ImpAttributes[]>;
  readonly files: SecretFiles;
  readonly refresher: OAuthRefresher;
  readonly tokens: InstallationTokenCache;

  readonly applyGrants: () => Promise<void>;
  readonly isIdentityOn: boolean;
  readonly now: () => number;
  readonly log: Log;
}

export function createSecretStore(deps: SecretStoreDeps): SecretStore {
  const storage = deps.storage;
  const files = deps.files;
  const refresher = deps.refresher;
  const now = deps.now;

  const listHolders = async (): Promise<
    { readonly secret: string; readonly imp: ImpAttributes }[]
  > => {
    const live = await listLiveGrants(storage, null);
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
    check: (trx: Trx) => Promise<Refused | null>,
  ): Promise<SavedSecret | Refused> => {
    if (input.replace !== true) {
      const made = await createSecret(storage, secret, check);

      if (made === null) {
        return buildRefused('CONFLICT', `secret ${secret.name} already exists`, {
          kind: 'secret',
          name: secret.name,
        });
      }

      return isRefused(made) ? made : { secret: made, oldValueFile: null, droppedGrants: 0 };
    }

    const outcome = await upsertSecret(storage, secret, input.rebind === true, check);

    return outcome.kind === 'binding-changed' ? buildBindingRefusal(secret.name) : outcome;
  };

  // leaves no value file behind when the row isn't written
  const writeRowOrRemoveFile: typeof writeSecretRow = async (secret, input, check) => {
    try {
      const written = await writeSecretRow(secret, input, check);

      if (isRefused(written)) {
        files.remove(secret.valueFile);
      }

      return written;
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

      await removeFileRemoval(storage, file);
    } catch (error) {
      deps.log.warn('could not remove an old secret value file: {error}', {
        error: getErrorMessage(error),
      });
    }
  };

  return {
    addSecret: async (input, by) => {
      const binding = buildStoredBinding(input);

      if (!deps.isIdentityOn && binding.rules.some((rule) => rule.identity === true)) {
        return buildRefused(
          'PRECONDITION_FAILED',
          'identity is off on this impd; set IMP_IDENTITY_ISSUER and restart it before a secret asks for it',
        );
      }

      if (binding.githubApp !== undefined) {
        const minted = await deps.tokens.test(binding.githubApp, input.value);

        if (minted.kind === 'failed') {
          return buildMintRefusal(minted);
        }
      }

      const kind = SECRET_KINDS[binding.kind];

      const saved = await refresher.withLock(input.name, async () => {
        const valueFile = buildValueFile(input.name);
        const valueText = buildValueText(input, binding);

        // decides the caller's grants again, on the row as the write's own transaction reads it,
        // then writes the value file, so nothing reaches the disk for a caller it refuses; a later
        // refusal or failure removes the file again
        const check = async (trx: Trx): Promise<Refused | null> => {
          const refused = await by?.(trx);

          if (isRefused(refused)) {
            return refused;
          }

          files.write(valueFile, valueText);

          return null;
        };

        const written = await writeRowOrRemoveFile(
          { name: input.name, ...binding, valueFile },
          input,
          check,
        );

        if (isRefused(written)) {
          return written;
        }

        if (written.oldValueFile !== null) {
          await removeDisplacedFile(written.oldValueFile);

          deps.tokens.dropSecret(input.name);
        }

        return written;
      });

      if (isRefused(saved)) {
        return saved;
      }

      // outside the lock: the drain waits on requests whose mint records its outcome under it
      if (saved.oldValueFile !== null) {
        await deps.applyGrants();
      }

      if (kind.isRefreshed) {
        await refresher.refresh(input.name, true);
      }

      const latest = await readSecret(storage, input.name);
      const shown = await readApiSecret(latest ?? saved.secret);

      return { ...shown, droppedGrants: saved.droppedGrants };
    },

    listSecrets: async (canSee) => {
      const secrets = await listSecrets(storage);
      const holders = await listHolders();

      return secrets.map((secret) =>
        buildSecretView(
          secret,
          holders
            .filter((entry) => entry.secret === secret.name && canSee(entry.imp))
            .map((entry) => entry.imp.name),
        ),
      );
    },

    refreshSecret: async (name, by) => {
      const secret = await readSecret(storage, name);

      if (secret === undefined) {
        return buildNoSecretRefusal(name);
      }

      const app = secret.githubApp;

      if (!SECRET_KINDS[secret.kind].isRefreshed && app === null) {
        return buildRefused('BAD_REQUEST', `secret ${name} is not an oauth or github-app secret`);
      }

      const checkLive = by === undefined ? undefined : () => storage.transact(by);

      if (app === null) {
        const outcome = await refresher.refresh(name, true, checkLive);

        if (isRefused(outcome)) {
          return outcome;
        }
      } else {
        const refused = await checkLive?.();

        if (isRefused(refused)) {
          return refused;
        }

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

      const current = await readSecret(storage, name);

      return current === undefined ? buildNoSecretRefusal(name) : readApiSecret(current);
    },

    removeSecret: async (name, by) => {
      const refused = await refresher.withLock(name, async () => {
        const valueFile = await removeSecret(storage, name, by);

        if (valueFile === null) {
          return buildNoSecretRefusal(name);
        }

        if (isRefused(valueFile)) {
          return valueFile;
        }

        await removeDisplacedFile(valueFile);

        deps.tokens.dropSecret(name);

        return null;
      });

      // outside the lock: the drain waits on requests whose mint records its outcome under it
      if (refused === null) {
        await deps.applyGrants();
      }

      return refused;
    },
  };
}

function toDate(durationMs: number | null | undefined): Date | null {
  return durationMs === null || durationMs === undefined ? null : new Date(durationMs);
}

function buildBindingRefusal(name: string): Refused {
  return buildRefused(
    'CONFLICT',
    `secret ${name} would get other hosts, headers or permissions; a rebind (--rebind) drops its grants`,
    { kind: 'secret', name, reason: 'binding_changed' },
  );
}

function buildMintRefusal(failure: Readonly<MintFailure>): Refused {
  return buildRefused(
    'MINT_FAILED',
    `GitHub refused this secret's App key or client ID: ${failure.error}: ${failure.message}`,
    {
      status: failure.status !== null && failure.status >= 500 ? null : failure.status,
      message: failure.message,
    },
  );
}

function buildNoSecretRefusal(name: string): Refused {
  return buildRefused('NOT_FOUND', `secret ${name} not found`, { kind: 'secret', name });
}
