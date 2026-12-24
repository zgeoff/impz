import * as z from 'zod';
import { ImpClaimedError } from '../errors/imp-claimed-error';
import type { ImpQueries } from './open-database';

export const RefusalSchema = z.object({
  code: z.string(),
  message: z.string(),
  data: z.json().optional(),
});

export interface ImpClaimRecord {
  readonly feature: string;
  readonly key: string;
  readonly refusal: z.infer<typeof RefusalSchema>;
  readonly ownerMay: 'run' | 'keep' | 'remove';
  readonly isHidden: boolean;
}

export async function readImpClaim(db: ImpQueries, impId: string): Promise<ImpClaimRecord | null> {
  const row = await db
    .selectFrom('imp_claims')
    .selectAll()
    .where('imp_id', '=', impId)
    .executeTakeFirst();

  return row === undefined
    ? null
    : {
        feature: row.feature,
        key: row.key,
        refusal: RefusalSchema.parse(JSON.parse(row.refusal)),
        ownerMay: row.owner_may,
        isHidden: row.is_hidden === 1,
      };
}

export async function requireUnclaimed(db: ImpQueries, impId: string): Promise<void> {
  const claim = await readImpClaim(db, impId);

  if (claim !== null) {
    throw new ImpClaimedError(claim.refusal.code, {
      message: claim.refusal.message,
      data: claim.refusal.data,
    });
  }
}

// null ends the claim
export async function writeImpClaim(
  db: ImpQueries,
  impId: string,
  claim: ImpClaimRecord | null,
): Promise<void> {
  await db.deleteFrom('imp_claims').where('imp_id', '=', impId).execute();

  if (claim !== null) {
    await db
      .insertInto('imp_claims')
      .values({
        imp_id: impId,
        feature: claim.feature,
        key: claim.key,
        refusal: JSON.stringify(claim.refusal),
        owner_may: claim.ownerMay,
        is_hidden: claim.isHidden ? 1 : 0,
      })
      .execute();
  }
}

export async function listClaimedImpIds(db: ImpQueries): Promise<string[]> {
  const rows = await db.selectFrom('imp_claims').select('imp_id').execute();

  return rows.map((row) => row.imp_id);
}

export async function listHiddenImpIds(db: ImpQueries): Promise<ReadonlySet<string>> {
  const rows = await db
    .selectFrom('imp_claims')
    .select('imp_id')
    .where('is_hidden', '=', 1)
    .execute();

  return new Set(rows.map((row) => row.imp_id));
}
