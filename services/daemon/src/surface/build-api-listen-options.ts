import { MAX_PEER_BODY_BYTES } from './moves/read-bounded-body';
import type { SurfaceConfig } from './surface-config';

// Bun refuses a larger body before any route sees it, so the slack leaves the
// build route room to answer 413 itself.
const BODY_SLACK_BYTES = 1024 ** 2;

// Elysia's own default: Bun ends a request idle this long unless its route
// lifts the limit with `server.timeout(request, 0)`.
const API_IDLE_TIMEOUT_S = 30;

export function buildApiListenOptions(
  config: Readonly<Pick<SurfaceConfig, 'apiPort' | 'buildContextMaxBytes'>>,
  idleTimeout: number = API_IDLE_TIMEOUT_S,
  hostname?: string,
) {
  return {
    port: config.apiPort,
    maxRequestBodySize: Math.max(
      config.buildContextMaxBytes + BODY_SLACK_BYTES,
      MAX_PEER_BODY_BYTES,
    ),
    idleTimeout,
    ...(hostname !== undefined && { hostname }),
  };
}
