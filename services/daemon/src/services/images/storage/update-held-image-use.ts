import type { ImpQueries } from '../../../platform/db/open-database';

// An imp that holds an image uses it, so a pass records each as just used.
export async function updateHeldImageUse(db: ImpQueries, at: number): Promise<void> {
  await db
    .updateTable('artifacts')
    .set({ last_used_at: at })
    .where('kind', 'in', ['image', 'template'])
    .where('last_used_at', '<', at)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('artifact_holders')
          .select('artifact_holders.artifact_id')
          .whereRef('artifact_holders.artifact_id', '=', 'artifacts.id')
          .where('artifact_holders.holder', 'like', 'imp:%'),
      ),
    )
    .execute();
}
