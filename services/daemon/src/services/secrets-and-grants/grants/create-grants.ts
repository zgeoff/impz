import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { ImpID, Trx } from '../../../core/tables/types';
import type { Imp } from '../../../core/write-imp/imp';
import type { ImpWriter } from '../../../core/write-imp/imp-writer';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { requireOutsideSecretQueue } from '../secrets/require-outside-secret-queue';
import { listLiveGrants } from '../storage/list-live-grants';
import { parseFilter, parseScope } from '../storage/parse-secret-columns';
import { readSecret } from '../storage/read-secret';
import type { SecretTables } from '../storage/types';
import { buildGrantRefusal } from './build-grant-refusal';
import { canKeepGrants } from './can-keep-grants';
import { checkRepoPins } from './check-repo-pins';
import { copyGrants } from './copy-grants';
import { dropGrants } from './drop-grants';
import { grantsCopyPart } from './grants-copy-part';
import { readCopiedGrants } from './read-copied-grants';
import type { DroppedGrant, GrantRef, Grants, NewGrant, WrittenGrant } from './types';
import { writeCheckedGrant } from './write-checked-grant';
import { writeCopiedGrants } from './write-copied-grants';

export interface GrantDeps {
  readonly storage: SecretTables;
  readonly imps: Pick<ImpWriter, 'writeImp'> & {
    readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
  };

  // Runs after a grant's write and before its commit, so nothing reads the grant before it returns;
  // null for a grant that is gone.
  readonly onWritten: (
    impID: ImpID,
    secretName: string,
    written: Readonly<WrittenGrant> | null,
  ) => void;

  // runs after the followers, which end the requests that a grant no longer covers
  readonly onApplied: () => Promise<void>;
}

export function createGrants(deps: GrantDeps): Grants {
  const storage = deps.storage;

  const followers = new Set<() => Promise<void>>();

  const applyGrants = async (): Promise<void> => {
    requireOutsideSecretQueue();

    for (const follow of [...followers, deps.onApplied]) {
      try {
        await follow();
      } catch (error) {
        getImpdLogger('broker').warning('could not apply grants: {error}', {
          error: getErrorMessage(error),
        });
      }
    }
  };

  const takeGrants = async (
    trx: Trx,
    imps: readonly ImpID[],
    secrets: readonly string[] | null,
  ): Promise<DroppedGrant[]> => {
    const dropped = await dropGrants(storage, trx, imps, secrets);

    for (const grant of dropped) {
      deps.onWritten(grant.impID, grant.secret, null);
    }

    return dropped;
  };

  const withApply = async (
    write: (trx: Trx) => Promise<Refused | null>,
  ): Promise<Refused | null> => {
    const refusal = await storage.transact(write);

    if (refusal === null) {
      await applyGrants();
    }

    return refusal;
  };

  return {
    addGrant: (grant) => withApply((trx) => addGrant(deps, trx, grant)),
    removeGrant: (grant) =>
      withApply(async (trx) => {
        const refusal = await checkRemoval(deps, trx, grant);

        if (refusal === null) {
          await takeGrants(trx, [grant.impID], [grant.secret]);
        }

        return refusal;
      }),
    listGrants: async (id, trx) => {
      const live = await listLiveGrants(storage, id, trx);

      return live.map((entry) => ({
        secret: entry.secret.name,
        filter: parseFilter(entry.grant.filter),
        scope: parseScope(entry.grant.scope),
      }));
    },
    listGrantNames: async (id) => {
      const live = await listLiveGrants(storage, id);

      return live.map((entry) => entry.secret.name);
    },
    copyGrants: (trx, from, to, mayGrant) => copyGrants(storage, trx, { from, to, mayGrant }),
    dropGrants: takeGrants,
    readCopied: async (path, id, trx) => {
      const live = await readCopiedGrants(storage, id, trx);

      return grantsCopyPart.pick(path, live).value;
    },
    writeCopied: async (trx, imp, copied) => {
      const answer = await writeCopiedGrants(storage, trx, imp, copied);

      for (const entry of answer.written) {
        deps.onWritten(imp.id, entry.secret, entry.grant);
      }

      return answer.skipped;
    },
    probeCopied: async (trx, id, copied) => {
      const live = await readCopiedGrants(storage, id, trx);

      return canKeepGrants(copied, live);
    },
    checkRepoPins: (grant, seen) => checkRepoPins(deps, grant, seen),
    applyGrants,
    followGrants: (listener) => {
      followers.add(listener);

      return () => {
        followers.delete(listener);
      };
    },
  };
}

async function addGrant(
  deps: GrantDeps,
  trx: Trx,
  grant: Readonly<NewGrant>,
): Promise<Refused | null> {
  const imp = await deps.imps.writeImp(trx, { id: grant.impID, by: grant.by.imp }, {});

  if (isRefused(imp)) {
    return imp;
  }

  const name = formatImpRef(imp);

  const secret = await readSecret(deps.storage, grant.secret, trx);

  // before the caller's right to the secret, so a caller that read an older binding hears so
  if (grant.generation !== undefined && grant.generation !== secret?.generation) {
    return buildGrantRefusal(name, grant.secret, { kind: 'generation-changed' });
  }

  if (secret === undefined) {
    return buildGrantRefusal(name, grant.secret, { kind: 'no-secret' });
  }

  const denied = await grant.by.secret({ name: secret.name, generation: secret.generation })(
    trx,
    imp,
  );

  if (denied !== null) {
    return denied;
  }

  const written = await writeCheckedGrant(deps.storage, trx, imp, {
    secret,
    filter: grant.filter,
    scope: grant.scope,
  });

  if (isRefused(written)) {
    return written;
  }

  deps.onWritten(imp.id, secret.name, written);

  return null;
}

// A claim keeps no grant on its imp, so this reads the imp and asks for no write proof.
async function checkRemoval(
  deps: GrantDeps,
  trx: Trx,
  grant: Readonly<GrantRef>,
): Promise<Refused | null> {
  const imp = await deps.imps.readImp(grant.impID, trx);

  if (imp === null) {
    return buildRefused('NOT_FOUND', 'The imp no longer exists.');
  }

  const denied = await grant.by.imp(trx, imp);

  if (denied !== null) {
    return denied;
  }

  const [row] = await deps.storage.tables
    .select(trx)
    .from('grants')
    .where('impID', '=', grant.impID)
    .where('secret_name', '=', grant.secret)
    .list();

  if (row === undefined) {
    return buildGrantRefusal(formatImpRef(imp), grant.secret, { kind: 'no-grant' });
  }

  return grant.by.secret({ name: grant.secret, generation: row.secret_generation })(trx, imp);
}
