import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';

export interface ArtifactHold {
  readonly holder: string;
  readonly label?: string;
}

type HoldResult = 'held' | 'missing' | 'removing' | 'label-taken';

export async function writeArtifactHold(
  trx: ImpTransaction,
  id: string,
  hold: ArtifactHold,
): Promise<HoldResult> {
  const label = hold.label ?? null;

  const inserted = await trx
    .insertInto('file_holds')
    .columns(['artifact_id', 'holder', 'label'])
    .expression((eb) =>
      eb
        .selectFrom('artifacts')
        .select(['id', eb.val(hold.holder).as('holder'), eb.val(label).as('label')])
        .where('id', '=', id)
        .where('state', '=', 'ready'),
    )
    .onConflict((conflict) => conflict.doNothing())
    .returning('artifact_id')
    .executeTakeFirst();

  if (inserted !== undefined) {
    return 'held';
  }

  const artifact = await trx
    .selectFrom('artifacts')
    .select('state')
    .where('id', '=', id)
    .executeTakeFirst();

  if (artifact === undefined) {
    return 'missing';
  }

  if (artifact.state === 'removing') {
    return 'removing';
  }

  // The insert acquires the SQLite writer before checking the file or its label.
  const named = await trx
    .selectFrom('file_holds')
    .select('artifact_id')
    .where('holder', '=', hold.holder)
    .where('label', 'is', label)
    .where('artifact_id', '=', id)
    .executeTakeFirst();

  return named === undefined ? 'label-taken' : 'held';
}
