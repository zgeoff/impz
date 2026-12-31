import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { EgressPolicy } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { Check } from '../../core/write-imp/ask';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { KeyedMutex } from '../../platform/process/keyed-mutex';
import { buildAllowRules, isNameAllowed } from './build-allow-rules';
import type { AllowRules } from './build-allow-rules';
import { buildGoneRefusal } from './build-gone-refusal';
import type { EgressSets } from './egress-sets';
import type { OwedFlushes } from './storage/create-owed-flushes';
import type { PolicyTables } from './storage/open-policy-tables';
import { parseStoredPolicy } from './storage/parse-stored-policy';
import { toStoredPolicy } from './storage/to-stored-policy';
import type { OwedFlush, PolicyAnswer, PolicyGuests, PolicyImps, StoredPolicy } from './types';

interface SetPolicyDeps {
  readonly storage: PolicyTables;
  readonly guests: Pick<PolicyGuests, 'readGuest'>;
  readonly imps: Pick<PolicyImps, 'writeImp'>;
  readonly owed: OwedFlushes;
  readonly mutex: KeyedMutex;
  readonly sets: EgressSets;

  // answers why the policy isn't in force, or null when it is
  readonly tryApply: (policy: EgressPolicy | null) => Promise<string | null>;

  readonly closeTunnels: (impID: string, policy: EgressPolicy) => Promise<void>;

  readonly restrictAnswers: (slot: number, rules: AllowRules) => () => void;
  readonly resolveExactNames: (slot: number) => Promise<void>;
}

export type SetPolicy = (
  id: ImpID,
  by: Check,
  policy: EgressPolicy,
) => Promise<PolicyAnswer | Refused>;

export function makeSetPolicy(deps: SetPolicyDeps): SetPolicy {
  return (id, by, policy) =>
    deps.mutex.runExclusive('policy', async () => {
      const guest = await deps.guests.readGuest(id);

      if (guest === undefined) {
        return buildGoneRefusal();
      }

      const change = await writePolicy(deps, { id, by }, policy);

      if (isRefused(change)) {
        return change;
      }

      const rules = buildAllowRules(policy.allow);

      // The old policy stays in force until the new table is in place, and an answer that it
      // admits by then would put an address in the set that the prune just took out.
      const releaseAnswers = deps.restrictAnswers(guest.slot, rules);
      const restoreAnswers = deps.sets.copySlot(guest.slot);

      if (EGRESS_MODE_TRAITS[policy.mode].hasAllowList) {
        deps.sets.prune(guest.slot, (allowed) => isNameAllowed(rules, allowed));
      } else {
        deps.sets.clear(guest.slot);
      }

      try {
        const why = await deps.tryApply(policy);

        if (why !== null) {
          return await undoPolicy(deps, {
            id,
            name: guest.name,
            policy,
            change,
            restoreAnswers,
            why,
          });
        }
      } finally {
        releaseAnswers();
      }

      await deps.closeTunnels(id, policy);

      const stillOpen = await deps.owed.runOwed(change.owed);

      ignoreRejection(deps.resolveExactNames(guest.slot), 'resolveExactNames logs each failure');

      return { policy, stillOpen };
    });
}

type WriteDeps = Pick<SetPolicyDeps, 'storage' | 'imps' | 'owed'>;

interface PolicyAsk {
  readonly id: ImpID;
  readonly by: Check;
}

interface StoredChange {
  readonly before: StoredPolicy | undefined;
  readonly owed: readonly OwedFlush[];
}

function writePolicy(
  deps: WriteDeps,
  ask: PolicyAsk,
  policy: EgressPolicy,
): Promise<StoredChange | Refused> {
  const tables = deps.storage.tables;

  return deps.storage.transact(async (trx) => {
    const imp = await deps.imps.writeImp(trx, ask, {});

    if (isRefused(imp)) {
      return imp;
    }

    const [before] = await tables
      .select(trx)
      .from('egress_policies')
      .where('impID', '=', ask.id)
      .list();

    await tables.putFor(trx, imp, 'egress_policies', toStoredPolicy(policy));

    const owed = EGRESS_MODE_TRAITS[policy.mode].needsRuleset
      ? await deps.owed.addForImp(trx, ask.id)
      : [];

    return { before, owed };
  });
}

interface FailedPolicy {
  readonly id: ImpID;
  readonly name: string;
  readonly policy: EgressPolicy;
  readonly change: StoredChange;

  // puts back the addresses that the old policy had learned
  readonly restoreAnswers: () => void;
  readonly why: string;
}

async function undoPolicy(deps: SetPolicyDeps, failed: FailedPolicy): Promise<Refused> {
  const kept = await tryRestorePolicy(deps, failed);

  const stored = kept === null ? parseStoredPolicy(failed.change.before) : failed.policy;

  if (kept?.code === 'NOT_FOUND') {
    await deps.tryApply(null);

    return kept;
  }

  if (kept === null) {
    failed.restoreAnswers();
  }

  // An open policy passes on a host with no firewall, but the table of an earlier impd may still be
  // in the kernel there, so its restore counts only once a table is in place.
  const needed = EGRESS_MODE_TRAITS[stored.mode].needsRuleset ? stored : null;

  const again = await deps.tryApply(needed);

  const owner = kept === null ? 'old' : 'new';

  if (again !== null) {
    return buildRefused(
      'POLICY_NOT_IN_FORCE',
      `the ${owner} policy is stored, and tried again every 30 s: ${again}`,
    );
  }

  if (kept === null) {
    return buildRefused('FIREWALL_REFUSED', `the old policy stays: ${failed.why}`);
  }

  await deps.closeTunnels(failed.id, failed.policy);
  await deps.owed.runOwed(failed.change.owed);

  return buildRefused(
    'POLICY_NOT_IN_FORCE',
    `the new policy is stored, and a second try applied it: ${failed.why}`,
  );
}

// an imp with no row may reach nothing
const NOTHING: EgressPolicy = { mode: 'none', allow: [] };

// Puts back the row as it was, one that impd can't read too. Answers why the new policy stays, or
// null when it doesn't.
async function tryRestorePolicy(deps: WriteDeps, failed: FailedPolicy): Promise<Refused | null> {
  const before = failed.change.before ?? toStoredPolicy(NOTHING);

  const restored = await toSettledResult(
    deps.storage.transact(async (trx) => {
      const imp = await deps.imps.writeImp(trx, { id: failed.id, by: 'impd' }, {});

      if (isRefused(imp)) {
        return imp;
      }

      await deps.storage.tables.putFor(trx, imp, 'egress_policies', {
        mode: before.mode,
        allow: before.allow,
      });

      await deps.owed.removeOwed(trx, failed.change.owed);

      return null;
    }),
  );

  const kept =
    restored.status === 'rejected'
      ? buildRefused('INTERNAL_SERVER_ERROR', getErrorMessage(restored.reason))
      : restored.value;

  if (kept !== null) {
    getImpdLogger('egress').warning('could not restore the previous policy of {imp}: {error}', {
      imp: failed.name,
      error: kept.message,
    });
  }

  return kept;
}
