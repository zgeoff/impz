import type { SeedDeps } from './types';

// A claimed imp, as a newer impd leaves it: no code in this impd writes the claim columns.
export async function seedImpClaim(
  deps: SeedDeps,
  impId: string,
  feature = 'moves',
): Promise<void> {
  await deps.db
    .updateTable('imps')
    .set({
      claim_feature: feature,
      claim_key: 'leaving/t1',
      claim_owner_may: 'keep',
      claim_hidden: 0,
      claim_refusal: '{"kind":"refused","code":"MOVING","message":"the imp is moving"}',
    })
    .where('id', '=', impId)
    .execute();
}
