import { TUNNEL_CLOSE_RESTARTING, TUNNEL_PATH, parseImpRef } from '@impz/api';
import { Elysia, status } from 'elysia';
import { websocket } from 'elysia/websocket';
import type { TunnelAccess } from '../api/types';
import type { ImpService } from '../imps/imps/imp-service';
import type { ApiAudit } from '../platform/audit/api-audit';
import { withAuditedImpOpen } from '../platform/audit/with-audited-imp-open';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { buildForbiddenError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { findTokenID } from '../platform/principal/find-token-id';
import { formatPrincipal } from '../platform/principal/format-principal';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { Principal } from '../platform/principal/types';
import type { ListenSpec } from '../vm/agent-client/open-listener';
import type { TunnelSession } from '../vm/guest-channels/tunnel-session';
import { tunnelTools } from '../vm/guest-channels/tunnel-tools';
import { createSocketRegistry } from './create-socket-registry';
import { getRawSocket } from './get-raw-socket';
import { buildNamedAttributes } from './require-call-access';

// WebSocket's close code for a policy violation.
const CLOSE_REVOKED = 1008;

interface PeerServer {
  readonly requestIP: (request: Request) => { readonly address: string } | null;
}

interface LegacySocketDeps extends TunnelSocketDeps {
  readonly readCaller: (request: Request, server: PeerServer | null) => Promise<Principal | null>;
  readonly closeOnRevocation: (
    principal: Readonly<Principal> | undefined,
    close: () => void,
  ) => () => void;
}

interface TunnelSocketDeps {
  readonly imps: Pick<
    ImpService,
    'readImp' | 'readImpRecord' | 'openDial' | 'openListener' | 'openAccept'
  >;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly now: () => number;
}

// The legacy imp service and caller checks supply the feature until openGuest and access take over.
export function createTunnelSocketRoute(deps: TunnelSocketDeps): TunnelAccess {
  const auditDeps = { audit: deps.audit, readImp: deps.imps.readImpRecord, now: deps.now };

  return (caller, signal) => {
    const principal = caller.principal;

    return {
      readImpId: async (name) => {
        const record = await deps.imps.readImpRecord(name);

        const isAllowed = isImpVisible(
          principal,
          buildNamedAttributes(name, parseImpRef(name), record),
          'exec',
          deps.now(),
        );

        if (!isAllowed) {
          throw buildForbiddenError(
            `${formatPrincipal(principal)} may not open a tunnel into imp ${name}`,
          );
        }

        if (record === undefined) {
          throw buildNotFoundError('imp', name);
        }

        const imp = await deps.imps.readImp({ kind: 'resolved', imp: record });

        return imp.id;
      },
      openDial: (impId, target) => {
        const port = target.address.split(':').at(-1) ?? '';

        const call = {
          procedure: `tunnel:${port}`,
          actor: principal,
          name: impId,
          caller: principal,
        };

        return withAuditedImpOpen(auditDeps, call, (imp) =>
          deps.imps.openDial(impId, target, 'tunnel', { ...imp, signal }),
        );
      },
      openListener: (impId, spec) => {
        const where = 'port' in spec ? String(spec.port) : readListenPath(spec);

        const call = {
          procedure: `reverse:${where}`,
          actor: principal,
          name: impId,
          caller: principal,
        };

        return withAuditedImpOpen(auditDeps, call, (imp) =>
          deps.imps.openListener(impId, spec, null, { ...imp, signal }),
        );
      },
      openAccept: async (impId, listener, connection) => {
        const imp = await readAcceptTarget(deps.imps, impId);

        return deps.imps.openAccept({ ...imp, signal }, listener, connection, 'tunnel');
      },
      owner: `${principal.kind}:${principal.display}:${findTokenID(principal) ?? ''}`,
    };
  };
}

function readListenPath(spec: ListenSpec): string {
  return spec.network === 'unix' ? (spec.path ?? 'auto') : spec.network;
}

// The imp a listener's client connects from, read again by its ID; an ID of no imp opens none.
async function readAcceptTarget(
  imps: Pick<ImpService, 'readImpRecord'>,
  impId: string,
): Promise<ImpTarget> {
  const record = await imps.readImpRecord(impId);

  return record === undefined ? { kind: 'none', name: impId } : { kind: 'resolved', imp: record };
}

export function createLegacyTunnelSocketRoute(deps: LegacySocketDeps) {
  const tunnels = createSocketRegistry<TunnelSession>();
  const tunnelLimits = tunnelTools.createTunnelLimits();
  const reverseForwards = tunnelTools.createReverseForwards();

  // Elysia runs a WebSocket route's beforeHandle again on each message, and a
  // derive only at the upgrade.
  const authorized = new Elysia().use(websocket()).derive(async (context) => {
    const principal = await deps.readCaller(context.request, context.server);

    if (principal === null) {
      return status(401, { error: 'unauthorized' });
    }

    return { principal };
  });

  const route = authorized.ws(TUNNEL_PATH, {
    open: (ws) => {
      const principal = ws.principal;
      const raw = getRawSocket(ws);

      const lifetime = new AbortController();

      const close = (code: number, reason: string): void => {
        raw.close(code, reason);
      };

      const access = createTunnelSocketRoute(deps);

      const session = tunnelTools.createTunnelSession(
        {
          sendText: (text) => {
            raw.send(text);
          },
          sendBinary: (data) => {
            raw.send(data);
          },
          close,
        },
        access({ principal, ended: lifetime.signal }, lifetime.signal),
        tunnelLimits,
        reverseForwards,
      );

      const forget = deps.closeOnRevocation(principal, () => {
        close(CLOSE_REVOKED, 'the token was removed');
      });

      tunnels.add(ws.id, {
        session,
        close,
        forget: () => {
          lifetime.abort();

          forget();
        },
      });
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
