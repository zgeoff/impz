import type { Core } from '../core/types';
import { createLeaseRoutes } from './leases/create-lease-routes';
import { createLeases } from './leases/create-leases';

export { runHold } from './leases/create-lease-routes';

export type Features = ReturnType<typeof createFeatures>;

// The feature list.
export function createFeatures(core: Core) {
  return { leases: createLeases(core) };
}

// The routers of the features, each by its group in the API contract.
export function createFeatureRoutes(features: Features) {
  return { leases: createLeaseRoutes(features.leases) };
}
