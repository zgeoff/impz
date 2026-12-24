import type { ImpQueries } from './open-database';

interface CreateKeyRef {
  readonly caller: string;
  readonly key: string;
}

export interface ImpCreateKeyRecord extends CreateKeyRef {
  // JSON, as it was asked and as it is given back
  readonly request: string;
  readonly impId: string;
  readonly left: string;
  readonly isEnded: boolean;
}

export async function readImpCreateKey(
  db: ImpQueries,
  ref: Readonly<CreateKeyRef>,
): Promise<ImpCreateKeyRecord | null> {
  const row = await db
    .selectFrom('imp_create_keys')
    .selectAll()
    .where('caller', '=', ref.caller)
    .where('key', '=', ref.key)
    .executeTakeFirst();

  return row === undefined
    ? null
    : {
        caller: row.caller,
        key: row.key,
        request: row.request,
        impId: row.imp_id,
        left: row.left_behind,
        isEnded: row.ended_at !== null,
      };
}

export async function writeImpCreateKey(
  db: ImpQueries,
  record: Readonly<Omit<ImpCreateKeyRecord, 'isEnded'>>,
): Promise<void> {
  await db
    .insertInto('imp_create_keys')
    .values({
      caller: record.caller,
      key: record.key,
      request: record.request,
      imp_id: record.impId,
      left_behind: record.left,
      ended_at: null,
    })
    .execute();
}

export async function writeImpCreateEnd(
  db: ImpQueries,
  ref: Readonly<CreateKeyRef>,
  endedAtMs: number,
): Promise<void> {
  await db
    .updateTable('imp_create_keys')
    .set({ ended_at: endedAtMs })
    .where('caller', '=', ref.caller)
    .where('key', '=', ref.key)
    .execute();
}

export async function removeImpCreateKey(
  db: ImpQueries,
  ref: Readonly<CreateKeyRef>,
): Promise<void> {
  await db
    .deleteFrom('imp_create_keys')
    .where('caller', '=', ref.caller)
    .where('key', '=', ref.key)
    .execute();
}
