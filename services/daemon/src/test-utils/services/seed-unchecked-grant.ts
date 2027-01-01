import invariant from 'tiny-invariant';
import { isRefused } from '../../core/tables/refused';
import { readSecret } from '../../services/secrets-and-grants/storage/read-secret';
import { writeGrant } from '../../services/secrets-and-grants/storage/write-grant';
import type { SeedDeps } from '../platform/types';
import { createTestSecretCore } from './create-test-secret-core';
import { requireTestImpID } from './require-test-imp-id';

// A grant as an older impd or a mint left it, which no call to the service writes: one of a
// github-app secret with no scope, or one that already holds repository IDs.
export async function seedUncheckedGrant(
  deps: SeedDeps,
  reference: string,
  secretName: string,
  columns: Omit<Parameters<typeof writeGrant>[3], 'secret'>,
): Promise<void> {
  const core = await createTestSecretCore(deps.db);
  const id = await requireTestImpID(deps.db, reference);

  const answer = await core.transact(async (trx) => {
    const imp = await core.imps.writeImp(trx, { id, by: 'impd' }, {});
    const secret = await readSecret(core.secretTables, secretName, trx);

    invariant(secret, `Expected a secret named ${secretName}.`);

    if (isRefused(imp)) {
      return imp;
    }

    await writeGrant(core.secretTables, trx, imp, { ...columns, secret });

    return null;
  });

  invariant(answer === null, 'Expected an imp that takes a grant.');
}
