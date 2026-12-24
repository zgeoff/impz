import type { DurableQueries } from '../durable-tables';
import type { JsonValue } from '../json-value';
import { toCanonicalJson } from '../to-canonical-json';
import { pickRetryOutcome } from './pick-retry-outcome';
import type { RetryOutcome } from './pick-retry-outcome';

interface RetryLookup {
  readonly retryKey: string;
  readonly kind: string;
  readonly params: JsonValue;
  readonly principal: string;
  readonly now: number;

  // left out by a caller whose operation makes its target, which a retry can't name
  readonly targetId?: string | null;
}

interface RetryAnswer {
  readonly kind: RetryOutcome;
  readonly operationId: string;
}

// What a retry key already names: null for a key no operation holds, or the holder and whether the
// request is the one that queued it.
export async function readRetryOutcome(
  db: DurableQueries,
  lookup: Readonly<RetryLookup>,
): Promise<RetryAnswer | null> {
  const holder = await db
    .selectFrom('operations')
    .select(['id', 'kind', 'params', 'target_id', 'principal', 'ended_at'])
    .where('retry_key', '=', lookup.retryKey)
    .executeTakeFirst();

  if (holder === undefined) {
    return null;
  }

  const kind = pickRetryOutcome(
    {
      kind: holder.kind,
      params: holder.params,
      targetId: holder.target_id,
      principal: holder.principal,
      endedAt: holder.ended_at,
    },
    {
      kind: lookup.kind,
      params: toCanonicalJson(lookup.params),
      targetId: lookup.targetId === undefined ? holder.target_id : lookup.targetId,
      principal: lookup.principal,
      now: lookup.now,
    },
  );

  return { kind, operationId: holder.id };
}
