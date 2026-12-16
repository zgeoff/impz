import { readFeatures } from '@impz/client';
import type { ImpClient } from '@impz/client';
import { callImpd } from './call-impd';

// An impd from before 9.0.0 drops `scope` on a grant and `permissions` on a secret unread, and
// grants the whole installation, so the provider refuses to send either to one.
export async function requireGrantScopes(client: ImpClient, outcome: string): Promise<void> {
  const features = await callImpd('system.features', () => readFeatures(client));

  if (features.grantScopes !== true) {
    throw new Error(
      `this impd is older than 9.0.0 and would ${outcome}; nothing was changed. Upgrade impd to the release of this provider`,
    );
  }
}
