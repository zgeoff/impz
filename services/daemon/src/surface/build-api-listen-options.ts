// Bun refuses a larger body before any route sees it, so the slack leaves the
// build route room to answer 413 itself.
const BODY_SLACK_BYTES = 1024 ** 2;

// what every other route may take, however small the limit of a build context is
const ROUTE_BODY_BYTES = 5 * 1024 ** 2;

// Elysia's own default: Bun ends a request idle this long unless its route
// lifts the limit with `server.timeout(request, 0)`.
const API_IDLE_TIMEOUT_S = 30;

interface ApiListenConfig {
  readonly apiPort: number;
  readonly buildContextMaxBytes: number;
}

export function buildApiListenOptions(config: ApiListenConfig, hostname?: string) {
  return {
    port: config.apiPort,
    maxRequestBodySize: Math.max(config.buildContextMaxBytes + BODY_SLACK_BYTES, ROUTE_BODY_BYTES),
    idleTimeout: API_IDLE_TIMEOUT_S,
    ...(hostname !== undefined && { hostname }),
  };
}
