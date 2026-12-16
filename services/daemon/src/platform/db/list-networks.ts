import type { ImpDatabase } from './open-database';
import type { LiveCheck } from './types';

export interface NetworkRecord {
  readonly id: string;
  readonly name: string;
  readonly createdAt: Date;

  readonly imps: readonly string[];
}

export interface NetworkMember {
  readonly network: string;
  readonly impId: string;
  readonly name: string;
  readonly project: string | null;
  readonly slot: number;
  readonly guestIp: string;
}

export async function writeNetwork(
  db: ImpDatabase,
  name: string,
  check?: LiveCheck,
): Promise<NetworkRecord | null> {
  const row = await db.transaction().execute(async (trx) => {
    await check?.(trx);

    return trx
      .insertInto('networks')
      .values({ id: Bun.randomUUIDv7(), name, created_at: db.log.now() })
      .onConflict((conflict) => conflict.column('name').doNothing())
      .returningAll()
      .executeTakeFirst();
  });

  return row === undefined
    ? null
    : { id: row.id, name: row.name, createdAt: new Date(row.created_at), imps: [] };
}

export async function readNetworkByName(
  db: ImpDatabase,
  name: string,
): Promise<NetworkRecord | undefined> {
  const networks = await listNetworks(db);

  return networks.find((network) => network.name === name);
}

export async function listNetworks(db: ImpDatabase): Promise<NetworkRecord[]> {
  const rows = await db.selectFrom('networks').selectAll().orderBy('name').execute();

  const members = await db
    .selectFrom('network_members')
    .innerJoin('imps', 'imps.id', 'network_members.imp_id')
    .select(['network_members.network_id', 'imps.name'])
    .orderBy('imps.name')
    .execute();

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: new Date(row.created_at),
    imps: members.filter((member) => member.network_id === row.id).map((member) => member.name),
  }));
}

export async function removeNetwork(db: ImpDatabase, id: string, check?: LiveCheck): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await check?.(trx);

    await trx.deleteFrom('networks').where('id', '=', id).execute();
  });
}

export async function writeNetworkWithMembers(
  db: ImpDatabase,
  network: Readonly<NetworkRecord>,
  impIds: readonly string[],
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto('networks')
      .values({ id: network.id, name: network.name, created_at: network.createdAt.getTime() })
      .execute();

    if (impIds.length > 0) {
      await trx
        .insertInto('network_members')
        .values(impIds.map((impId) => ({ network_id: network.id, imp_id: impId })))
        .execute();
    }
  });
}

export async function writeMember(
  db: ImpDatabase,
  networkId: string,
  impId: string,
  check?: LiveCheck,
): Promise<boolean> {
  const result = await db.transaction().execute(async (trx) => {
    await check?.(trx);

    return trx
      .insertInto('network_members')
      .values({ network_id: networkId, imp_id: impId })
      .onConflict((conflict) => conflict.doNothing())
      .executeTakeFirst();
  });

  return result.numInsertedOrUpdatedRows === 1n;
}

export async function removeMember(
  db: ImpDatabase,
  networkId: string,
  impId: string,
  check?: LiveCheck,
): Promise<boolean> {
  const result = await db.transaction().execute(async (trx) => {
    await check?.(trx);

    return trx
      .deleteFrom('network_members')
      .where('network_id', '=', networkId)
      .where('imp_id', '=', impId)
      .executeTakeFirst();
  });

  return result.numDeletedRows === 1n;
}

export async function listNetworkNames(db: ImpDatabase): Promise<string[]> {
  const rows = await db.selectFrom('networks').select('name').orderBy('name').execute();

  return rows.map((row) => row.name);
}

export async function listNetworkMembers(db: ImpDatabase): Promise<NetworkMember[]> {
  const rows = await db
    .selectFrom('network_members')
    .innerJoin('networks', 'networks.id', 'network_members.network_id')
    .innerJoin('imps', 'imps.id', 'network_members.imp_id')
    .select([
      'networks.name as network',
      'imps.id',
      'imps.name',
      'imps.project',
      'imps.slot',
      'imps.ip',
    ])
    .orderBy('networks.name')
    .orderBy('imps.name')
    .execute();

  return rows.map((row) => ({
    network: row.network,
    impId: row.id,
    name: row.name,
    project: row.project,
    slot: row.slot,
    guestIp: row.ip,
  }));
}
