import { ColdBootCauseSchema } from '@impz/api';
import type { Imp } from '../../core/write-imp/imp';
import type { ExplainDeps, Explained } from './types';

// Why an imp is as it is. Every answer comes from the imp's own row, its files or memory, so none
// needs the event log, which drops its old events.
export async function readExplanation(deps: ExplainDeps, imp: Imp): Promise<Explained> {
  const awake = await deps.explainAwake(imp);
  const nextBootIsCold = await deps.readColdReasons(imp);

  const refusal = imp.claim?.refusal;

  return {
    awake,
    claimed: refusal === undefined ? null : { code: refusal.code, message: refusal.message },
    parked: deps.findParked(imp.id),
    lastColdBoots: imp.coldBoots.toReversed().map((boot) => ({
      bootId: boot.bootID,
      cause: ColdBootCauseSchema.safeParse(boot.cause).data ?? 'unknown',
      at: new Date(boot.atMs).toISOString(),
    })),
    nextBootIsCold,
  };
}
