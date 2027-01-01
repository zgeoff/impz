import invariant from 'tiny-invariant';
import type { ListenOnPort, ListenOnSocket } from '../../services/wake-proxy/types';

export function buildStubProxyListen() {
  const events: string[] = [];
  const routes: string[] = [];

  return {
    events,
    routes,
    findLabel: () => Promise.resolve(null),
    buildErrorPage: (status: number, detail: string) => new Response(detail, { status }),
    listen: (options: ListenOnPort | ListenOnSocket) => {
      invariant('port' in options, 'the stub serves no Unix socket');

      const hostname = options.hostname ?? '';

      const handleRequest = async (request: Request) => {
        const route = await options.route(request);

        routes.push(route.kind);

        return new Response(`served on ${hostname}`, { headers: { 'x-route': route.kind } });
      };

      const server = Bun.serve({
        port: options.port,
        ...(options.hostname !== undefined && { hostname: options.hostname }),
        ...(options.tls !== undefined && { tls: options.tls }),
        ...(options.reusePort === true && { reusePort: true }),
        idleTimeout: 0,
        fetch: handleRequest,
      });

      events.push(`start ${hostname}`);

      return {
        port: server.port ?? null,
        close: async (how: 'now' | 'after-requests') => {
          events.push(`stop ${hostname}`);

          await server.stop(how === 'now');
        },
      };
    },
  };
}
