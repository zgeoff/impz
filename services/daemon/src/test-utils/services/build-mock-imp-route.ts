import { formatHostLabel } from '@impz/api';
import type { ImpRoute } from '../../services/wake-proxy/types';

type Overrides = Partial<ImpRoute> & Pick<ImpRoute, 'id' | 'label'>;

// A tailnet visitor's route to an imp's own port, for as long as the imp holds the label.
export function buildMockImpRoute(overrides: Overrides): ImpRoute {
  return {
    kind: 'imp',
    service: null,
    isStill: (imp) => formatHostLabel(imp) === overrides.label,
    visitor: 'tailnet',
    dropsAuthorization: false,
    keepsForwardedHost: false,
    ...overrides,
  };
}
