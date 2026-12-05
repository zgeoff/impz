import { TUNNEL_CLOSE_RESTARTING, TUNNEL_PATH } from '@impz/api';
import { Elysia, status } from 'elysia';
import { websocket } from 'elysia/websocket';
import type { ImpService } from '../imps/imps/imp-service';
import { withAuditedOpen } from '../platform/audit/api-audit';
import type { ApiAudit } from '../platform/audit/api-audit';
import { buildForbiddenError } from '../platform/errors/build-not-found-error';
import type { Authenticated } from '../platform/principal/authenticated';
import { formatCaller } from '../platform/principal/caller';
import type { ListenSpec } from '../vm/agent-client/open-listener';
import { createReverseForwards } from '../vm/guest-channels/reverse-forwards';
import { createTunnelLimits, createTunnelSession } from '../vm/guest-channels/tunnel-session';
import type { TunnelSession } from '../vm/guest-channels/tunnel-session';
import { createSocketRegistry } from './create-socket-registry';
import { getRawSocket } from './get-raw-socket';
import { readImpAllowed } from './read-imp-allowed';

// WebSocket's close code for a policy violation.
const CLOSE_REVOKED = 1008;

interface PeerServer {
  readonly requestIP: (request: Request) => { readonly address: string } | null;
}

interface TunnelSocketDeps {
  readonly imps: Pick<
    ImpService,
    'readImp' | 'readImpRecord' | 'openDial' | 'openListener' | 'openAccept'
  >;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly now: () => number;
  readonly readCaller: (
    request: Request,
    server: PeerServer | null,
  ) => Promise<Authenticated | null>;
  readonly closeOnRevocation: (
    authenticated: Readonly<Authenticated> | undefined,
    close: () => void,
  ) => () => void;
}

export function createTunnelSocketRoute(deps: TunnelSocketDeps) {
  const tunnels = createSocketRegistry<TunnelSession>();
  const tunnelLimits = createTunnelLimits();
  const reverseForwards = createReverseForwards();

  // Elysia runs a WebSocket route's beforeHandle again on each message, and a
  // derive only at the upgrade.
  const authorized = new Elysia().use(websocket()).derive(async (context) => {
    const authenticated = await deps.readCaller(context.request, context.server);

    if (authenticated === null) {
      return status(401, { error: 'unauthorized' });
    }

    return { authenticated };
  });

  const route = authorized.ws(TUNNEL_PATH, {
    open: (ws) => {
      const authenticated = ws.authenticated;
      const caller = authenticated.caller;
      const principal = authenticated.principal;
      const raw = getRawSocket(ws);

      const close = (code: number, reason: string): void => {
        raw.close(code, reason);
      };

      const session = createTunnelSession(
        {
          sendText: (text) => {
            raw.send(text);
          },
          sendBinary: (data) => {
            raw.send(data);
          },
          close,
        },
        {
          readImpId: async (name) => {
            const isAllowed = await readImpAllowed(deps.imps, {
              principal,
              name,
              scope: 'exec',
              nowMs: deps.now(),
            });

            if (!isAllowed) {
              throw buildForbiddenError(
                `${formatCaller(caller)} may not open a tunnel into imp ${name}`,
              );
            }

            const imp = await deps.imps.readImp(name);

            return imp.id;
          },
          openDial: (name, target) => {
            const port = target.address.split(':').at(-1) ?? '';

            return withAuditedOpen(
              deps.audit,
              {
                procedure: `tunnel:${port}`,
                actor: caller,
                impName: name,
                startedAt: deps.now(),
              },
              () => deps.imps.openDial(name, target, 'tunnel'),
            );
          },
          openListener: (name, spec) => {
            const where = 'port' in spec ? String(spec.port) : readListenPath(spec);

            return withAuditedOpen(
              deps.audit,
              {
                procedure: `reverse:${where}`,
                actor: caller,
                impName: name,
                startedAt: deps.now(),
              },
              () => deps.imps.openListener(name, spec, null),
            );
          },
          openAccept: (name, listener, connection) =>
            deps.imps.openAccept(name, listener, connection, 'tunnel'),
          owner: `${caller.kind}:${caller.name}:${caller.tokenId ?? ''}`,
        },
        tunnelLimits,
        reverseForwards,
      );

      const forget = deps.closeOnRevocation(authenticated, () => {
        close(CLOSE_REVOKED, 'the token was removed');
      });

      tunnels.add(ws.id, { session, close, forget });
    },
    message: (ws, message) => {
      tunnels.findSession(ws.id)?.handleMessage(message);
    },
    close: (ws) => {
      tunnels.remove(ws.id)?.session.handleClose();
    },
  });

  return {
    route,
    closeTunnels: () => {
      tunnels.closeAll(TUNNEL_CLOSE_RESTARTING, 'impd is restarting');
    },
  };
}

function readListenPath(spec: ListenSpec): string {
  return spec.network === 'unix' ? (spec.path ?? 'auto') : spec.network;
}
