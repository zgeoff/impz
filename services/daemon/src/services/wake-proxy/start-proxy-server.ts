import type { WebSocketHandler } from 'bun';
import type { ListenOnPort, ListenOnSocket } from '../../platform/http/proxy/types';
import type { ProxyServer, SocketData } from './types';

export function startProxyServer(
  at: Omit<ListenOnPort, 'route'> | Omit<ListenOnSocket, 'route'>,
  answer: (request: Request, server: ProxyServer) => Promise<Response | undefined>,
  websocket: WebSocketHandler<SocketData>,
): ProxyServer {
  // a silent answer has no limit: the client's own deadline ends it
  const common = { idleTimeout: 0, fetch: answer, websocket } as const;

  if ('unix' in at) {
    return Bun.serve<SocketData>({ ...common, unix: at.unix });
  }

  return Bun.serve<SocketData>({
    ...common,
    port: at.port,
    ...(at.hostname !== undefined && { hostname: at.hostname }),
    ...(at.tls !== undefined && { tls: at.tls }),
    ...(at.reusePort === true && { reusePort: true }),
  });
}
