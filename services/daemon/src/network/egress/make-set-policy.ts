import { EGRESS_MODE_TRAITS, formatImpRef } from '@impz/api';
import type { EgressPolicy } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readEgressPolicy, writeEgressPolicy } from '../../platform/db/read-egress-policy';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireLiveCaller } from '../../platform/db/require-live-caller';
import { buildMovingError, buildNotFoundError } from '../../platform/errors/build-not-found-error';
import type { KeyedMutex } from '../../platform/process/keyed-mutex';
import { buildAllowRules, isNameAllowed, isTunnelAllowed } from './build-allow-rules';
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

      await writeEgressPolicy(deps.db, imp.id, policy, (trx) =>
        requireLiveCaller(trx, target.caller, deps.now()),
      );

      const rules = buildAllowRules(policy.allow);
      const isKept = (name: string): boolean => isNameAllowed(rules, name);

      if (EGRESS_MODE_TRAITS[policy.mode].hasAllowList) {
        deps.sets.prune(imp.slot, isKept);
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
      }

      // The old policy admitted answers until the new table was in place, so a name it no longer
      // allows can have an address in the set. The table is then built again without it.
      if (deps.sets.prune(imp.slot, isKept).length > 0) {
        await deps.applyTable();
      }

      const isNewlyPublic =
        EGRESS_MODE_TRAITS[policy.mode].isPublic && !EGRESS_MODE_TRAITS[previous.mode].isPublic;

      deps.closeTunnels(imp.id, (host) => !isNewlyPublic && isTunnelAllowed(policy, host));

      if (EGRESS_MODE_TRAITS[policy.mode].needsRuleset) {
        await deps.flushConnections(imp.ip);

        const guestIp6 = deps.findGuestIp6(imp.ip);

        if (guestIp6 !== null) {
          await deps.flushConnections(guestIp6);
        }
      }

      ignoreRejection(deps.resolveExactNames(imp.slot), 'resolveExactNames logs each failure');

      return policy;
    });
}
