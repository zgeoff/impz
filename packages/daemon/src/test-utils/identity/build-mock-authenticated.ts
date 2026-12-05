import type { Authenticated } from '../../platform/principal/authenticated';
import type { Caller } from '../../platform/principal/caller';
import { toPrincipal } from '../../platform/principal/to-principal';
import { buildMockCaller } from './build-mock-caller';

// A caller and the principal it stands for, as a way in builds them together.
export function buildMockAuthenticated(
  overrides: Partial<Caller> = {},
  hostId = 'test',
): Authenticated {
  const caller = buildMockCaller(overrides);

  return { caller, principal: toPrincipal(caller, hostId) };
}
