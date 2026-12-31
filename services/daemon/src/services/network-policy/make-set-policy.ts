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
import { buildAllowRules, isNameAllowed, isTunnelAllowed } from './build-allow-rules';
import type { AllowRules } from './build-allow-rules';
import { buildGoneRefusal } from './build-gone-refusal';
import type { EgressSets } from './egress-sets';
import type { PolicyTables } from './storage/open-policy-tables';
import { parseStoredPolicy } from './storage/parse-stored-policy';
import { toStoredPolicy } from './storage/to-stored-policy';
import type { PolicyGuests, PolicyImps, StoredPolicy } from './types';

interface SetPolicyDeps {
  readonly storage: PolicyTables;
  readonly guests: Pick<PolicyGuests, 'readGuest'>;
  readonly imps: Pick<PolicyImps, 'writeImp'>;
  readonly mutex: KeyedMutex;
  readonly sets: EgressSets;
  readonly requireFirewall: (policy: EgressPolicy) => void;
  readonly requirePolicy: (policy: EgressPolicy) => void;
  readonly applyTable: () => Promise<void>;
  readonly closeTunnels: (impId: string, keep: (host: string) => boolean) => void;
  readonly flushConnections: (guestIp: string) => Promise<void>;
  readonly findGuestIp6: (guestIp: string) => string | null;

  readonly restrictAnswers: (slot: number, rules: AllowRules) => () => void;
  readonly resolveExactNames: (slot: number) => Promise<void>;
}

export type SetPolicy = (
  id: ImpID,
  by: Check,
  policy: EgressPolicy,
) => Promise<EgressPolicy | Refused>;

export function makeSetPolicy(deps: SetPolicyDeps): SetPolicy {
  const applyPolicy = async (policy: EgressPolicy | undefined): Promise<void> => {
    await deps.applyTable();

    if (policy !== undefined) {
      deps.requirePolicy(policy);
    }
  };

  return (id, by, policy) =>
    deps.mutex.runExclusive('policy', async () => {
      deps.requireFirewall(policy);

      const guest = await deps.guests.readGuest(id);

      if (guest === undefined) {
        return buildGoneRefusal();
      }

      const stored = await writePolicy(deps, { id, by }, toStoredPolicy(policy));

      if (isRefused(stored)) {
        return stored;
      }

      const previous = parseStoredPolicy(stored.before);
      const rules = buildAllowRules(policy.allow);

      // The old policy stays in force until the new table is in place, and an answer that it
      // admits by then would put an address in the set that the prune just took out.
      const releaseAnswers = deps.restrictAnswers(guest.slot, rules);

      if (EGRESS_MODE_TRAITS[policy.mode].hasAllowList) {
        deps.sets.prune(guest.slot, (allowed) => isNameAllowed(rules, allowed));
      } else {
        deps.sets.clear(guest.slot);
      }

      try {
        await applyPolicy(policy);
      } catch (error) {
        const kept = await tryRestorePolicy(deps, { id, name: guest.name }, stored.before);

        const inForce = kept === null ? previous : undefined;

        const rebuilt = await toSettledResult(applyPolicy(inForce));

        if (rebuilt.status === 'rejected') {
          getImpdLogger('egress').warning('rebuilding the table: {error}', {
            error: getErrorMessage(rebuilt.reason),
          });
        }

        if (kept?.code === 'NOT_FOUND') {
          return kept;
        }

        if (kept !== null) {
          return buildRefused(
            'POLICY_NOT_IN_FORCE',
            `the new policy is stored and could not be rolled back: ${getErrorMessage(error)}`,
          );
        }

        if (rebuilt.status === 'rejected') {
          return buildRefused(
            'POLICY_NOT_IN_FORCE',
            `the old policy is stored but its enforcement could not be confirmed: ${getErrorMessage(rebuilt.reason)}`,
          );
        }

        throw error;
      } finally {
        releaseAnswers();
      }

      const isNewlyPublic =
        EGRESS_MODE_TRAITS[policy.mode].isPublic && !EGRESS_MODE_TRAITS[previous.mode].isPublic;

      deps.closeTunnels(id, (host) => !isNewlyPublic && isTunnelAllowed(policy, host));

      if (EGRESS_MODE_TRAITS[policy.mode].needsRuleset) {
        const guestIp6 = deps.findGuestIp6(guest.guestIp);
        const guestIps = guestIp6 === null ? [guest.guestIp] : [guest.guestIp, guestIp6];

        const flushes = await Promise.allSettled(
          guestIps.map((guestIp) => deps.flushConnections(guestIp)),
        );

        const failed = flushes.find((flush) => flush.status === 'rejected');

        if (failed !== undefined) {
          throw failed.reason;
        }
      }

      ignoreRejection(deps.resolveExactNames(guest.slot), 'resolveExactNames logs each failure');

      return policy;
    });
}

type WriteDeps = Pick<SetPolicyDeps, 'storage' | 'imps'>;

interface PolicyAsk {
  readonly id: ImpID;
  readonly by: Check | 'impd';
}

function writePolicy(
  deps: WriteDeps,
  ask: PolicyAsk,
  policy: StoredPolicy,
): Promise<{ readonly before: StoredPolicy | undefined } | Refused> {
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

    await tables.putFor(trx, imp, 'egress_policies', { mode: policy.mode, allow: policy.allow });

    return { before };
  });
}

interface NamedImp {
  readonly id: ImpID;
  readonly name: string;
}

// an imp with no row may reach nothing
const NOTHING: EgressPolicy = { mode: 'none', allow: [] };

// Puts back the row as it was, one that impd can't read too. Answers why the new policy stays, or
// null when it doesn't.
async function tryRestorePolicy(
  deps: WriteDeps,
  imp: NamedImp,
  before: StoredPolicy | undefined,
): Promise<Refused | null> {
  const restored = await toSettledResult(
    writePolicy(deps, { id: imp.id, by: 'impd' }, before ?? toStoredPolicy(NOTHING)),
  );

  const kept =
    restored.status === 'rejected'
      ? buildRefused('INTERNAL_SERVER_ERROR', getErrorMessage(restored.reason))
      : restored.value;

  if (!isRefused(kept)) {
    return null;
  }

  getImpdLogger('egress').warning('could not restore the previous policy of {imp}: {error}', {
    imp: imp.name,
    error: kept.message,
  });

  return kept;
}
