import { getErrorMessage } from '@impz/shared';
import { NO_HOST_ROUTES } from '../../host-net/net/reach-policy';
import type { HostRoutes, ReachPolicy, ReachRanges } from '../../host-net/net/reach-policy';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

export interface HostRanges {
  readonly ranges: ReachRanges;
  readonly uplinks: HostRoutes['uplinks'];

  // why a public policy can't be held to these ranges, or null when it can
  readonly error: string | null;
}

export function makeReadHostRanges(
  reach: Pick<ReachPolicy, 'read' | 'buildRanges'>,
): (hasPublic: boolean) => Promise<HostRanges> {
  // each pass of the timer meets the same fault, so it is logged once until it changes
  const state: { logged: string | null } = { logged: null };

  return async (hasPublic) => {
    try {
      const host = await reach.read(hasPublic);

      state.logged = null;

      return { ranges: host.ranges, uplinks: host.uplinks, error: null };
    } catch (error) {
      const message = getErrorMessage(error);

      if (message !== state.logged) {
        getImpdLogger('egress').warning("reading the host container's routes: {message}", {
          message,
        });
      }

      state.logged = message;

      return {
        ranges: reach.buildRanges(NO_HOST_ROUTES),
        uplinks: NO_HOST_ROUTES.uplinks,
        error: hasPublic ? message : null,
      };
    }
  };
}
