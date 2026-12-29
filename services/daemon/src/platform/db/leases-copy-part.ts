import { defineCopyPart } from '../../core/definition/define-copy-part';
import type { ImpDatabase } from './open-database';

export const leasesCopyPart = defineCopyPart('leases', {
  twin: 'silent',
  same: 'drop',
  kept: 'silent',
});

export async function countLiveCopyLeases(db: ImpDatabase, impId: string): Promise<number> {
  const atMs = db.log.now();

  const row = await db
    .selectFrom('imp_leases')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('imp_id', '=', impId)
    .where((eb) => eb.or([eb('until', 'is', null), eb('until', '>', atMs)]))
    .executeTakeFirstOrThrow();

  return row.count;
}
