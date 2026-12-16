import type { SeedDeps } from './types';

// The user row behind an OAuth grant, which a caller's oauth principal names as its credential.
export async function seedOAuthUser(deps: SeedDeps, id: string): Promise<void> {
  await deps.db
    .insertInto('user')
    .values({
      id,
      name: `client/${id}`,
      email: `${id}@imp.test`,
      emailVerified: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    })
    .execute();
}
