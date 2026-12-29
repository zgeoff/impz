import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { EgressPolicy } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpRightsWriter } from '../../platform/db/imp-rights-writer';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readEgressPolicy, writeEgressPolicy } from '../../platform/db/read-egress-policy';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireLiveCaller } from '../../platform/db/require-live-caller';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { KeyedMutex } from '../../platform/process/keyed-mutex';
import { buildAllowRules, isNameAllowed, isTunnelAllowed } from './build-allow-rules';
import type { AllowRules } from './build-allow-rules';
import type { EgressSets } from './egress-sets';

interface SetPolicyDeps {
  readonly db: ImpDatabase;
  readonly writeImpRights: ImpRightsWriter;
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

  readonly restrictions: Map<number, AllowRules>;
  readonly resolveExactNames: (slot: number) => Promise<void>;
}

export function makeSetPolicy(
  deps: SetPolicyDeps,
): (target: ImpTarget, policy: EgressPolicy) => Promise<EgressPolicy> {
  return (target, policy) =>
    deps.mutex.runExclusive('policy', async () => {
      deps.requireFirewall(policy);

      const imp = await readImpByTarget(deps.db, target);

      if (imp === undefined) {
        throw buildNotFoundError('imp', formatImpTarget(target));
      }

      const previous = await deps.writeImpRights(
        imp,
        async (trx, id) => {
          const old = await readEgressPolicy(trx, id);

          invariant(old, 'Expected the imp whose policy is changing.');

          await writeEgressPolicy(trx, id, policy);

          return old;
        },
        { check: (trx) => requireLiveCaller(trx, target.caller, deps.now()) },
      );

      const rules = buildAllowRules(policy.allow);

      // The old policy stays in force until the new table is in place, and an answer that it
      // admits by then would put an address in the set that the prune just took out.
      deps.restrictions.set(imp.slot, rules);

      if (EGRESS_MODE_TRAITS[policy.mode].hasAllowList) {
        deps.sets.prune(imp.slot, (allowed) => isNameAllowed(rules, allowed));
      } else {
        deps.sets.clear(imp.slot);
      }

      try {
        await deps.applyTable();

        deps.requirePolicy(policy);
      } catch (error) {
        const rollback = await toSettledResult(
          deps.writeImpRights(imp, (trx, id) => writeEgressPolicy(trx, id, previous)),
        );

        if (rollback.status === 'rejected') {
          getImpdLogger('egress').warning(
            'could not restore the previous policy of {imp}: {error}',
            {
              imp: imp.name,
              error: getErrorMessage(rollback.reason),
            },
          );
        }

        await deps.tryApplyTable();

        throw error;
      } finally {
        deps.restrictions.delete(imp.slot);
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
