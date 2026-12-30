import type { Selectable } from 'kysely';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { DB } from './db';

const FeatureSchema = z.string().refine((feature) => feature.trim() !== '');

export const ClaimViewSchema = z.object({
  ownerMay: z.enum(['run', 'keep', 'remove']),
  isHidden: z.boolean(),
  refusal: z
    .strictObject({
      kind: z.literal('refused'),
      code: z.string(),
      message: z.string(),
      data: z.json().optional(),
    })
    .transform((value) => {
      const { data, ...refusal } = value;

      return { ...refusal, ...(data !== undefined && { data }) };
    }),
});

export type ClaimView = z.output<typeof ClaimViewSchema>;

export type ImpClaimColumns = Pick<
  Selectable<DB['imps']>,
  'claim_feature' | 'claim_key' | 'claim_owner_may' | 'claim_hidden' | 'claim_refusal'
>;

const keys = new WeakMap<object, { readonly feature: string; readonly key: string }>();

export function toImpClaim(row: Readonly<Selectable<DB['imps']>>): ClaimView | undefined {
  if (
    row.claim_feature === null &&
    row.claim_key === null &&
    row.claim_owner_may === null &&
    row.claim_hidden === null &&
    row.claim_refusal === null
  ) {
    return undefined;
  }

  invariant(
    typeof row.claim_key === 'string' &&
      (row.claim_hidden === 0 || row.claim_hidden === 1) &&
      typeof row.claim_refusal === 'string',
    `Invalid claim for imp ${row.id}.`,
  );

  const refusal: unknown = JSON.parse(row.claim_refusal);

  const claim = ClaimViewSchema.parse({
    ownerMay: row.claim_owner_may,
    isHidden: row.claim_hidden === 1,
    refusal,
  });

  keys.set(claim, { feature: FeatureSchema.parse(row.claim_feature), key: row.claim_key });

  return claim;
}

export function toClaimKey(claim: object | null | undefined) {
  return claim === null || claim === undefined ? null : (keys.get(claim) ?? null);
}

export function isInventoryBuilder(
  imp: Readonly<{ id: string; claim?: object | null | undefined }>,
) {
  const owner = toClaimKey(imp.claim);

  return owner?.feature === 'images' && owner.key === `builder/${imp.id}`;
}

export function copyClaimKey(
  source: object | null | undefined,
  target: object | null | undefined,
): void {
  const key = toClaimKey(source);

  if (key !== null && target !== null && target !== undefined) {
    keys.set(target, key);
  }
}
