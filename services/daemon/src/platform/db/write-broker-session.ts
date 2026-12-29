import type { ImpDatabase } from './open-database';

export async function probeBrokerSession(
  db: ImpDatabase,
  impId: string,
  generation: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('broker_sessions')
    .select('generation')
    .where('imp_id', '=', impId)
    .where('generation', '=', generation)
    .executeTakeFirst();

  return row !== undefined;
}

interface BrokerSessionWrite {
  readonly generation: string;
  readonly listed: readonly string[];
  readonly signal?: AbortSignal | undefined;
}

export async function writeBrokerSession(
  db: ImpDatabase,
  impId: string,
  write: BrokerSessionWrite,
): Promise<void> {
  const kept = [write.generation, ...write.listed];

  write.signal?.throwIfAborted();

  await db.transaction().execute(async (trx) => {
    write.signal?.throwIfAborted();

    await trx
      .insertInto('broker_sessions')
      .values({ imp_id: impId, generation: write.generation, at: db.log.now() })
      .onConflict((conflict) => conflict.columns(['imp_id', 'generation']).doNothing())
      .execute();

    write.signal?.throwIfAborted();

    await trx
      .deleteFrom('broker_sessions')
      .where('imp_id', '=', impId)
      .where('generation', 'not in', kept)
      .execute();

    write.signal?.throwIfAborted();
  });
}
