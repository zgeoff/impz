import invariant from 'tiny-invariant';
import { listClaimedImpIds } from '../../platform/db/read-imp-claim';
import { runFeatureMigrations } from '../../platform/db/run-migrations';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ClaimsSpec, Core, Feature } from '../types';
import { createCopies } from './create-copies';
import { createFiles } from './create-files';
import type { FilesDeps } from './create-files';
import { createImps } from './create-imps';
import type { CoreImpsDeps } from './create-imps';
import { createOpenTables } from './create-open-tables';
import { createTransactions } from './create-transactions';
import { readCoreImp } from './read-core-imp';
import { toClaimToken } from './to-claim-token';
import { toHolder } from './to-holder';
import type { PickLegacyHolder } from './to-holder';

interface CoreDeps {
  readonly files: Omit<FilesDeps, 'db'>;
  readonly imps: Omit<CoreImpsDeps, 'db'>;
  readonly db: CoreImpsDeps['db'];

  // the holder that impd wrote for a feature before holders had features, or null
  readonly pickLegacyHolder: PickLegacyHolder;
}

// The core that features stand on, as a front over impd's services and the database.
export function createCore(deps: Readonly<CoreDeps>): Core {
  const db = deps.db;
  const transactions = createTransactions(db);
  const started: { features: readonly Feature[] } = { features: [] };

  const claimants = new Map<string, ClaimsSpec['recover']>();

  const collectParts = () =>
    started.features.flatMap((feature) => (feature.part === undefined ? [] : [feature.part]));

  const files = createFiles({ ...deps.files, db }, transactions);

  const recoverClaims = async (): Promise<void> => {
    const claimed = await listClaimedImpIds(db);

    for (const id of claimed) {
      const found = await readCoreImp(db, id);

      const claim = found?.claim ?? null;

      if (found === null || claim === null) {
        continue;
      }

      const recover = claimants.get(claim.feature);

      if (recover === undefined) {
        getImpdLogger('imps').warning('{imp} stays claimed: this impd has no {feature}', {
          imp: found.imp.name,
          feature: claim.feature,
        });

        continue;
      }

      await recover(found.imp, claim.key);
    }
  };

  return {
    files,
    imps: createImps(
      { ...deps.imps, db },
      { transactions, files, copies: createCopies(collectParts), collectParts },
    ),
    transact: transactions.transact,
    openTables: createOpenTables(db, transactions),
    openClaims: (spec) => {
      invariant(!claimants.has(spec.feature), `${spec.feature} opened its claims already`);

      claimants.set(spec.feature, spec.recover);

      return { buildToken: (key) => toClaimToken(spec.feature, key) };
    },
    openHolds: (feature) => ({
      buildHolder: (key) => toHolder(deps.pickLegacyHolder, feature, key),
    }),
    start: async (features) => {
      started.features = features;

      await runFeatureMigrations(db, features);
      await recoverClaims();

      for (const feature of features) {
        await feature.afterImps?.();
      }
    },
  };
}
