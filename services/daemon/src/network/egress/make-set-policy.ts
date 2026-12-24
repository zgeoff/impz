import { EGRESS_MODE_TRAITS, formatImpRef } from '@impz/api';
import type { EgressPolicy } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readEgressPolicy, writeEgressPolicy } from '../../platform/db/read-egress-policy';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireUnclaimed } from '../../platform/db/read-imp-claim';
import { requireLiveCaller } from '../../platform/db/require-live-caller';
import { buildMovingError, buildNotFoundError } from '../../platform/errors/build-not-found-error';
import type { KeyedMutex } from '../../platform/process/keyed-mutex';
import { buildAllowRules, isNameAllowed, isTunnelAllowed } from './build-allow-rules';
import type { AllowRules } from './build-allow-rules';
import type { EgressSets } from './egress-sets';

interface SetPolicyDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly mutex: KeyedMutex;
  readonly sets: EgressSets;
  readonly requireFirewall: (policy: EgressPolicy) => void;
  readonly requirePolicy: (policy: EgressPolicy) => void;
  readonly applyTable: () => Promise<void>;
  readonly tryApplyTable: () => Promise<void>;
  readonly closeTunnels: (impId: string, keep: (host: string) => boolean) => void;
  readonly flushConnections: (guestIp: string) => Promise<void>;
  readonly findGuestIp6: (guestIp: string) => string | null;

  // Refuses each answer that the rules don't allow, on top of the policy in force, until the
  // release it returns is called.
  readonly restrictAnswers: (slot: number, rules: AllowRules) => () => void;
  readonly resolveExactNames: (slot: number) => Promise<void>;
}

export function makeSetPolicy(
  deps: SetPolicyDeps,
): (target: ImpTarget, policy: EgressPolicy) => Promise<EgressPolicy> {
  return (target, policy) =>
    deps.mutex.runExclusive('policy', async () => {
      deps.requireFirewall(policy);

      const imp = await readImpByTarget(deps.db, target);

      const previous = imp === undefined ? undefined : await readEgressPolicy(deps.db, imp.id);

      if (imp === undefined || previous === undefined) {
        throw buildNotFoundError('imp', formatImpTarget(target));
      }

      if (imp.moveState !== null) {
        throw buildMovingError(formatImpRef(imp));
      }

      await requireUnclaimed(deps.db, imp.id);

      await writeEgressPolicy(deps.db, imp.id, policy, (trx) =>
        requireLiveCaller(trx, target.caller, deps.now()),
      );

      const rules = buildAllowRules(policy.allow);

      // The old policy stays in force until the new table is in place, and an answer that it
      // admits by then would put an address in the set that the prune just took out.
      const releaseAnswers = deps.restrictAnswers(imp.slot, rules);

      if (EGRESS_MODE_TRAITS[policy.mode].hasAllowList) {
        deps.sets.prune(imp.slot, (allowed) => isNameAllowed(rules, allowed));
      } else {
        deps.sets.clear(imp.slot);
      }

      try {
        await deps.applyTable();

        deps.requirePolicy(policy);
      } catch (error) {
        await writeEgressPolicy(deps.db, imp.id, previous);

        await deps.tryApplyTable();

        throw error;
      } finally {
        releaseAnswers();
      }

      const isNewlyPublic =
        EGRESS_MODE_TRAITS[policy.mode].isPublic && !EGRESS_MODE_TRAITS[previous.mode].isPublic;

      deps.closeTunnels(imp.id, (host) => !isNewlyPublic && isTunnelAllowed(policy, host));

      if (EGRESS_MODE_TRAITS[policy.mode].needsRuleset) {
        const guestIp6 = deps.findGuestIp6(imp.ip);
        const guestIps = guestIp6 === null ? [imp.ip] : [imp.ip, guestIp6];

        const flushes = await Promise.allSettled(
          guestIps.map((guestIp) => deps.flushConnections(guestIp)),
        );

        const failed = flushes.find((flush) => flush.status === 'rejected');

        if (failed !== undefined) {
          throw failed.reason;
        }
      }

      ignoreRejection(deps.resolveExactNames(imp.slot), 'resolveExactNames logs each failure');

      return policy;
    });
}
