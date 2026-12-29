import type { ImpQueries } from '../../../platform/db/open-database';

export async function readPendingArtifactRemovals(db: ImpQueries): Promise<string[]> {
  const records = await db
    .selectFrom('artifacts')
    .select(['id', 'parent_id', 'state'])
    .orderBy('id')
    .execute();

  const holds = await db
    .selectFrom('file_holds')
    .select(['artifact_id', 'holder', 'label'])
    .execute();

  const rows = new Map(records.map((row) => [row.id, row]));
  const children = new Map<string, number>();
  const heldBy = new Map<string, Set<string>>();

  for (const row of records) {
    if (row.parent_id !== null) {
      children.set(row.parent_id, (children.get(row.parent_id) ?? 0) + 1);
    }
  }

  for (const hold of holds) {
    const holders = heldBy.get(hold.artifact_id) ?? new Set<string>();

    holders.add(JSON.stringify([hold.holder, hold.label]));
    heldBy.set(hold.artifact_id, holders);
  }

  const canRemove = (id: string) =>
    (children.get(id) ?? 0) === 0 &&
    (rows.get(id)?.state === 'removing' || (heldBy.get(id)?.size ?? 0) === 0);

  const removal = records.filter((row) => canRemove(row.id)).map((row) => row.id);

  for (const id of removal) {
    const parent = rows.get(id)?.parent_id;

    if (parent === null || parent === undefined || !rows.has(parent)) {
      continue;
    }

    children.set(parent, (children.get(parent) ?? 1) - 1);
    heldBy.get(parent)?.delete(JSON.stringify([`artifact:${id}`, null]));

    if (canRemove(parent)) {
      removal.push(parent);
    }
  }

  return removal;
}
