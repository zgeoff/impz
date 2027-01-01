import { ColdBootCauseSchema } from '@impz/api';
import type { ColdBoot, ColdBootCause } from '@impz/api';
import { captureImpBefore, commitImpWrites } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

const KEPT_BOOTS = 4;

interface BootRecord {
  readonly bootId: string;
  readonly cause: ColdBootCause;
  readonly at: Date;
}

export async function writeColdBootRow(
  trx: ImpTransaction,
  impId: string,
  boot: Readonly<BootRecord>,
): Promise<void> {
  const row = await trx
    .selectFrom('imps')
    .select('next_boot_cause')
    .where('id', '=', impId)
    .executeTakeFirst();

  const pending = row?.next_boot_cause ?? null;

  await writeBootRow(trx, impId, {
    ...boot,
    cause: boot.cause === 'start' && pending !== null ? pending : boot.cause,
  });
}

export async function writeUnknownBoot(
  db: ImpDatabase,
  impId: string,
  bootId: string,
  at: Date,
): Promise<void> {
  await commitImpWrites(db, async (trx) => {
    await writeUnknownBootRow(trx, impId, bootId, at);
  });
}

// The same write inside a transaction that the caller commits, as a durable step's write does.
export async function writeUnknownBootRow(
  trx: ImpTransaction,
  impId: string,
  bootId: string,
  at: Date,
): Promise<void> {
  await writeBootRow(trx, impId, { bootId, cause: 'unknown', at });
}

// The boots of an imp that came from another host, oldest first. That host's clock may run ahead.
export async function writeMovedBootRows(
  trx: Transaction<DB>,
  impId: string,
  boots: readonly Readonly<{ bootID: string; cause: string; atMs: number }>[],
  nowMs: number,
): Promise<void> {
  for (const boot of boots) {
    await writeBootRow(trx, impId, {
      bootId: boot.bootID,
      cause: ColdBootCauseSchema.catch('unknown').parse(boot.cause),
      at: new Date(Math.min(boot.atMs, nowMs)),
    });
  }
}

/* @internal */
export async function writeNextBootCause(
  db: ImpDatabase,
  impId: string,
  cause: Extract<ColdBootCause, 'recovery' | 'restore'>,
): Promise<void> {
  await db.updateTable('imps').set({ next_boot_cause: cause }).where('id', '=', impId).execute();
}

/* @internal */
export async function readNextBootCause(
  db: ImpDatabase,
  impId: string,
): Promise<ColdBootCause | null> {
  const row = await db
    .selectFrom('imps')
    .select('next_boot_cause')
    .where('id', '=', impId)
    .executeTakeFirst();

  return row?.next_boot_cause ?? null;
}

export async function listColdBoots(db: ImpQueries, impId: string): Promise<ColdBoot[]> {
  const rows = await db
    .selectFrom('imp_cold_boots')
    .selectAll()
    .where('imp_id', '=', impId)
    .orderBy('seq', 'desc')
    .limit(KEPT_BOOTS)
    .execute();

  return rows.map((row) => ({
    bootId: row.boot_id,
    cause: row.cause,
    at: new Date(row.at).toISOString(),
  }));
}

async function writeBootRow(
  trx: ImpTransaction,
  impId: string,
  boot: Readonly<BootRecord>,
): Promise<void> {
  await captureImpBefore(trx, impId);

  await trx
    .insertInto('imp_cold_boots')
    .values({ imp_id: impId, boot_id: boot.bootId, cause: boot.cause, at: boot.at.getTime() })
    .onConflict((conflict) => conflict.columns(['imp_id', 'boot_id']).doNothing())
    .execute();

  const kept = trx
    .selectFrom('imp_cold_boots')
    .select('boot_id')
    .where('imp_id', '=', impId)
    .orderBy('seq', 'desc')
    .limit(KEPT_BOOTS);

  await trx
    .deleteFrom('imp_cold_boots')
    .where('imp_id', '=', impId)
    .where('boot_id', 'not in', kept)
    .execute();
}
