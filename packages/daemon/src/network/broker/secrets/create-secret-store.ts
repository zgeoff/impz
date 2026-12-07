import type { Secret, SecretAdd, SecretAdded } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import {
  createSecret,
  listSecrets,
  readSecret,
  removeFileRemoval,
  removeSecret,
  upsertSecret,
} from '../../../platform/db/create-checked-grant';
import type { NewSecret, SecretRecord } from '../../../platform/db/create-checked-grant';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { LiveCheck, LiveGuard } from '../../../platform/db/types';
import {
  buildConflictError,
  buildNotFoundError,
} from '../../../platform/errors/build-not-found-error';
import { ImpdError } from '../../../platform/errors/impd-error';
import { requireAllowed } from '../../../platform/principal/require-allowed';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildStoredBinding } from './build-stored-binding';
import type { StoredBinding } from './build-stored-binding';
import { isRefreshedSecret } from './is-refreshed-secret';
import type { OAuthRefresher } from './oauth-refresher';
import {
  buildPendingState,
  findIdClaims,
  formatOAuthState,
  parseOAuthState,
} from './parse-oauth-state';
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

interface SecretStoreDeps {
  readonly db: ImpDatabase;
  readonly files: SecretFiles;
  readonly refresher: OAuthRefresher;

  readonly applyGrants: () => Promise<void>;
  readonly isIdentityOn: boolean;
  readonly now: () => number;
}

export function createSecretStore(deps: SecretStoreDeps): SecretStore {
  const db = deps.db;
  const files = deps.files;
  const refresher = deps.refresher;
  const now = deps.now;

  const readApiSecret = async (secret: SecretRecord): Promise<Secret> => {
    const listed = await listSecrets(db);

    const imps = listed.find((entry) => entry.secret.name === secret.name)?.imps ?? [];

    return buildSecretView(
      secret,
      imps.map((imp) => imp.name),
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

    if (!isRefreshedSecret(secret)) {
      return shown;
    }

    const text = files.read(secret.valueFile);
    const stored = text === null ? null : parseOAuthState(text);

    if (secret.githubApp !== null) {
      const isLive = stored?.expiresAt === null || (stored?.expiresAt ?? 0) > now();

      return {
        ...shown,
        githubApp: {
          ...secret.githubApp,
          status: stored?.status === 'ready' && isLive ? 'ready' : 'pending',
          expiresAt: toDate(stored?.expiresAt),
          refreshedAt: toDate(stored?.refreshedAt),
          error: stored === null ? 'value file missing or unreadable' : stored.error,
        },
      };
    }

    if (secret.oauth === null) {
      return shown;
    }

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
        const made = await db.transaction().execute(async (trx) => {
          await check(trx);

          return createSecret(trx, secret);
        });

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

  // A new key for the same App and installation keeps the token that still works, so a mint that
  // fails on the new key leaves every grant its access until the token expires.
  const readValueText = async (
    input: Readonly<SecretAdd>,
    binding: Readonly<StoredBinding>,
  ): Promise<string> => {
    const fresh = SECRET_KINDS[binding.kind].formatValueFile(input.value);

    if (input.replace !== true || binding.githubApp === undefined) {
      return fresh;
    }

    const old = await readSecret(db, input.name);

    const oldApp = old?.githubApp;

    if (
      old === undefined ||
      oldApp === null ||
      oldApp === undefined ||
      oldApp.clientId !== binding.githubApp.clientId ||
      oldApp.installationId !== binding.githubApp.installationId
    ) {
      return fresh;
    }

    const text = files.read(old.valueFile);
    const stored = text === null ? null : parseOAuthState(text);

    if (stored === null || stored.accessToken === null || (stored.expiresAt ?? 0) <= now()) {
      return fresh;
    }

    return formatOAuthState({
      ...buildPendingState(input.value),
      accessToken: stored.accessToken,
      expiresAt: stored.expiresAt,
      refreshedAt: stored.refreshedAt,
      status: 'ready',
    });
  };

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

      const kind = SECRET_KINDS[binding.kind];

      const saved = await refresher.withLock(input.name, async () => {
        const valueFile = buildValueFile(input.name);

        const valueText = await readValueText(input, binding);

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

          await deps.applyGrants();
        }

        return written;
      });

      if (kind.isRefreshed) {
        await refresher.refresh(input.name, true);
      }

      const latest = await readSecret(db, input.name);
      const shown = await readApiSecret(latest ?? saved.secret);

      return { ...shown, droppedGrants: saved.droppedGrants };
    },

    listSecrets: async (canSee) => {
      const listed = await listSecrets(db);

      return listed.map((entry) =>
        buildSecretView(
          entry.secret,
          entry.imps.filter((imp) => canSee(imp.id)).map((imp) => imp.name),
        ),
      );
    },

    refreshSecret: async (name, guard) => {
      const secret = await readSecret(db, name);

      if (secret === undefined) {
        throw buildNotFoundError('secret', name);
      }

      if (!SECRET_KINDS[secret.kind].isRefreshed) {
        throw new ImpdError('BAD_REQUEST', { message: `secret ${name} is not an oauth secret` });
      }

      const checkLive =
        guard === undefined
          ? undefined
          : async () => {
              const fresh = await guard();

              requireAllowed(fresh, 'manage', { on: 'host' });
            };

      await refresher.refresh(name, true, checkLive);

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

        await deps.applyGrants();
      });
    },
  };
}

function toDate(durationMs: number | null | undefined): Date | null {
  return durationMs === null || durationMs === undefined ? null : new Date(durationMs);
}

function buildBindingChangedError(name: string) {
  return new ImpdError('CONFLICT', {
    message: `secret ${name} would get other hosts or headers; a rebind (--rebind) drops its grants`,
    data: { kind: 'secret', name, reason: 'binding_changed' },
  });
}
