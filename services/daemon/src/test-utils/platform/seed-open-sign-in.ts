import { seedOAuthUser } from './seed-oauth-user';
import type { SeedDeps } from './types';

// The row of a sign-in that is open, which holds its token
export async function seedOpenSignIn(deps: SeedDeps, token: string): Promise<void> {
  const at = '2026-10-01T00:00:00.000Z';

  // a copy keeps the row of the user, so nothing in it may hold the token
  await seedOAuthUser(deps, 'user-1');

  await deps.db
    .insertInto('session')
    .values({ id: 's-1', token, userId: 'user-1', expiresAt: at, createdAt: at, updatedAt: at })
    .execute();
}
