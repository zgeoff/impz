import type { startTestImpd } from '@impz/testing/stand-in/start-test-impd';

type SeedDeps = Pick<Awaited<ReturnType<typeof startTestImpd>>, 'db'>;

// The text that stands in the key column of a host trusted already, such as one that no key can be
// read from, which no call can store.
export async function seedTrustedKeys(deps: SeedDeps, name: string, keys: string): Promise<void> {
  await deps.db.updateTable('trusted_issuers').set({ keys }).where('name', '=', name).execute();
}
