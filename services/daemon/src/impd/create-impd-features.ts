import { createCore } from '../core/front/create-core';
import { createFeatureLink } from '../core/front/create-feature-link';
import { createFeatures } from '../features/create-features';
import type { Features } from '../features/create-features';
import type { FeaturePoints } from '../imps/imps/feature-points';
import type { Imps } from '../imps/imps/imp-service';
import type { ImpDatabase } from '../platform/db/open-database';
import { runFeatureMigrations } from '../platform/db/run-migrations';

export interface ConnectedFeatures {
  readonly list: Features;
  readonly runMigrations: () => Promise<void>;
}

export interface ImpdFeatures {
  // the imp service takes these before the features exist
  readonly points: FeaturePoints;

  // builds the features on the imp service, once
  readonly connect: (imps: Pick<Imps, 'lockImp' | 'requireRunningImp'>) => ConnectedFeatures;
}

export function createImpdFeatures(db: ImpDatabase, now: () => number): ImpdFeatures {
  const link = createFeatureLink(db);

  return {
    points: link.points,
    connect: (imps) => {
      const core = createCore({ db, imps, now });
      const list = createFeatures(core);
      const features = Object.values(list);

      link.attach({ core, features });

      return { list, runMigrations: () => runFeatureMigrations(db, features) };
    },
  };
}
