import type { Selectable } from 'kysely';
import * as z from 'zod';
import type { DB } from './db';

type ClaimRow = Pick<
  Selectable<DB['imps']>,
  'id' | 'claim_feature' | 'claim_key' | 'claim_owner_may' | 'claim_hidden' | 'claim_refusal'
>;

const RefusalSchema = z
  .strictObject({
    kind: z.literal('refused'),
    code: z.string(),
    message: z.string(),
    data: z.json().exactOptional(),
  })
  .readonly();

interface StoredClaim {
  readonly feature: string;
  readonly key: string;
  readonly ownerMay: 'run' | 'keep' | 'remove';
  readonly isHidden: boolean;
  readonly refusal: z.infer<typeof RefusalSchema>;
}

// SQLite's trim() removes spaces alone, so this accepts each name that the table does
const NameSchema = z.string().regex(/[^ ]/v);

const ClaimColumnsSchema = z.object({
  claim_feature: NameSchema,
  claim_key: NameSchema,
  claim_owner_may: z.enum(['run', 'keep', 'remove']),
  claim_hidden: z.literal([0, 1]),
  claim_refusal: z.string(),
});

// The claim an imp's row holds, or null for a free imp. A row with only part of a claim throws: read
// as free, it would let anyone change an imp that somebody holds.
export function parseClaimColumns(row: Readonly<ClaimRow>): StoredClaim | null {
  const stored = [
    row.claim_feature,
    row.claim_key,
    row.claim_owner_may,
    row.claim_hidden,
    row.claim_refusal,
  ];

  if (stored.every((value) => value === null)) {
    return null;
  }

  try {
    const columns = ClaimColumnsSchema.parse(row);

    return {
      feature: columns.claim_feature,
      key: columns.claim_key,
      ownerMay: columns.claim_owner_may,
      isHidden: columns.claim_hidden === 1,
      refusal: RefusalSchema.parse(JSON.parse(columns.claim_refusal)),
    };
  } catch (error) {
    throw new Error(`imp ${row.id} has a stored claim that impd cannot read`, { cause: error });
  }
}
