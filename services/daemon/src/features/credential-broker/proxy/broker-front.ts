import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { pipeline } from 'node:stream';
import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { AuditRefusal, EgressMode, EgressPolicy } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import type { GuestAttribution } from '../../../host-net/attribution/types';
import type { GuestNetwork, SlotLease } from '../../../host-net/leases/types';
import { TunnelRefusedError } from '../../../host-net/net/resolve-tunnel-target';
import type { AuditedImpFields } from '../../../platform/db/list-visible-rows';
import type { BrokerPeer } from '../../../platform/db/read-broker-peer';
import { createCountedLimit } from '../../../platform/process/counted-limit';
import type { CountedLimit } from '../../../platform/process/counted-limit';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { isTunnelAllowed } from '../../../services/network-policy/build-allow-rules';
import type { NewAuditEntry } from '../audit/types';
import type { TerminatorKey } from '../tls/terminators';
import { parseConnectHead } from './connect-head';
import { createAcceptFence } from './create-accept-fence';
import { readConnectHead } from './read-connect-head';

const MAX_CONNECTIONS_PER_LEASE = 256;

// the lease an audit row is for, with its imp as last read for the request; null for an imp that was
// gone by then
export interface AuditedLease {
  readonly leaseId: string;
  readonly imp: AuditedImpFields | null;
}

// the imp behind a connection, with what it may reach now
interface TunnelPeer extends BrokerPeer {
  readonly egress: EgressPolicy;
}

export interface BrokerFrontDeps {
  readonly attribution: Pick<GuestAttribution, 'attributeConnection'>;

  // 'open' leases only
  readonly findLease: GuestNetwork['findLease'];

  readonly readPeer: (impId: string) => Promise<TunnelPeer | undefined>;
  readonly isGranted: (leaseId: string, host: string) => Promise<boolean>;
  readonly openTerminator: (key: TerminatorKey) => Promise<string>;

  readonly resolveTunnelTarget: (host: string, mode: EgressMode) => Promise<string>;

  readonly recordAudit: (entry: NewAuditEntry, lease: AuditedLease) => void;
  readonly now: () => number;

  readonly dialTunnel?: (address: string, port: number) => Socket;

  readonly maxConnectionsPerLease?: number;

  readonly startDeadline?: (durationMs: number) => AbortSignal;
}

export interface BrokerFront {
  readonly server: Server;

  readonly port: number;

  // plain tunnels are relays in impd, which a conntrack flush never reaches,
  // so a tighter policy ends them here, for each lease of the imp
  readonly closeTunnels: (impId: string, policy: EgressPolicy) => Promise<void>;

  // Closes every connection that the imp's guest has open, in this call.
  readonly closeGuest: (impId: string) => void;

  // Closes every connection from the address, and returns once every connection that waited to be
  // accepted has been, and refused or closed with the rest.
  readonly drainSource: (address: string) => Promise<void>;
  readonly stop: () => Promise<void>;
}

const DRAIN_TIMEOUT_MS = 5000;

export function startBrokerFront(port: number, deps: BrokerFrontDeps): Promise<BrokerFront> {
  const open = createCountedLimit(deps.maxConnectionsPerLease ?? MAX_CONNECTIONS_PER_LEASE);
  const tunnels = createTunnelRegistry(deps.resolveTunnelTarget);

  // each open connection, with the imp whose guest opened it
  const sockets = new Map<Socket, string>();

  const fence = createAcceptFence();

  const server = createServer((socket) => {
    fence.noteAccepted(socket.remoteAddress, socket.remotePort);
    socket.on('error', () => {});

    const lease = deps.attribution.attributeConnection(socket);

    if (lease === null) {
      socket.destroy();

      return;
    }

    // two pipelines and the bookkeeping here pass Node's default of 10
    // close listeners, which would only warn
    socket.setMaxListeners(32);
    sockets.set(socket, lease.impId);

    socket.once('close', () => {
      sockets.delete(socket);
    });

    ignoreRejection(
      handleConnection({ socket, lease }, deps, open, tunnels),
      'handleConnection logs the failure and closes the socket',
    );
  });

  const ready = Promise.withResolvers<BrokerFront>();

  server.once('error', ready.reject);

  server.listen(port, '0.0.0.0', () => {
    const address = server.address();
    const boundPort = typeof address === 'object' && address !== null ? address.port : port;

    ready.resolve({
      server,
      port: boundPort,
      closeTunnels: tunnels.closeDenied,
      closeGuest: (impID) => {
        for (const [socket, owner] of sockets) {
          if (owner === impID) {
            socket.destroy();
          }
        }
      },
      drainSource: async (sourceAddress) => {
        for (const socket of sockets.keys()) {
          if (socket.remoteAddress === sourceAddress) {
            socket.destroy();
          }
        }

        const startDeadline =
          deps.startDeadline ?? ((durationMs: number) => AbortSignal.timeout(durationMs));

        await fence.flush(boundPort, startDeadline(DRAIN_TIMEOUT_MS));
      },
      stop: async () => {
        const closed = Promise.withResolvers<void>();

        server.close(() => {
          closed.resolve();
        });

        for (const socket of sockets.keys()) {
          socket.destroy();
        }

        await closed.promise;
      },
    });
  });

  return ready.promise;
}

interface TunnelTarget {
  readonly address: string;

  // the mode that the address was resolved and judged under
  readonly mode: EgressMode;
}

interface TunnelRegistry {
  readonly add: (lease: Pick<SlotLease, 'leaseId' | 'impId'>, socket: Socket) => void;
  readonly setHost: (leaseId: string, socket: Socket, host: string) => void;

  readonly drop: (leaseId: string, socket: Socket) => void;

  // sets the target of a tunnel that is about to dial, and says whether it may
  readonly tryDial: (leaseId: string, socket: Socket, target: TunnelTarget) => boolean;

  // A tunnel stays under a public policy only when a new tunnel to its address could open.
  readonly closeDenied: BrokerFront['closeTunnels'];
}

interface TunnelEntry {
  readonly impId: string;
  host: string | null;
  address: string | null;
  isPublicTarget: boolean;

  // the last policy set since the connection began, or null for none
  policy: EgressPolicy | null;
}

// Keyed by lease, so a slot's next lease starts with none of the tunnels of the last.
function createTunnelRegistry(resolveTarget: BrokerFrontDeps['resolveTunnelTarget']) {
  const tunnels = new Map<string, Map<Socket, TunnelEntry>>();

  const registry: TunnelRegistry = {
    add: (lease, socket) => {
      const own = tunnels.get(lease.leaseId) ?? new Map<Socket, TunnelEntry>();

      tunnels.set(lease.leaseId, own);

      own.set(socket, {
        impId: lease.impId,
        host: null,
        address: null,
        isPublicTarget: false,
        policy: null,
      });

      socket.once('close', () => {
        own.delete(socket);

        if (own.size === 0 && tunnels.get(lease.leaseId) === own) {
          tunnels.delete(lease.leaseId);
        }
      });
    },
    setHost: (leaseId, socket, host) => {
      const entry = tunnels.get(leaseId)?.get(socket);

      if (entry !== undefined) {
        entry.host = host;
      }
    },
    drop: (leaseId, socket) => {
      tunnels.get(leaseId)?.delete(socket);
    },
    tryDial: (leaseId, socket, target) => {
      const entry = tunnels.get(leaseId)?.get(socket);

      if (socket.destroyed || entry === undefined || entry.host === null) {
        return false;
      }

      entry.address = target.address;
      entry.isPublicTarget = EGRESS_MODE_TRAITS[target.mode].isPublic;

      return (
        entry.policy === null ||
        (isTunnelAllowed(entry.policy, entry.host) &&
          (entry.isPublicTarget || !EGRESS_MODE_TRAITS[entry.policy.mode].isPublic))
      );
    },
    closeDenied: async (impId, policy) => {
      const own = new Map<Socket, TunnelEntry>();

      for (const byLease of tunnels.values()) {
        for (const [socket, entry] of byLease) {
          if (entry.impId !== impId) {
            continue;
          }

          own.set(socket, entry);

          entry.policy = policy;

          // the host's routes may change before the imp is public again
          entry.isPublicTarget &&= EGRESS_MODE_TRAITS[policy.mode].isPublic;

          if (entry.host !== null && !isTunnelAllowed(policy, entry.host)) {
            socket.destroy();
          }
        }
      }

      if (!EGRESS_MODE_TRAITS[policy.mode].isPublic) {
        return;
      }

      for (const [socket, entry] of own) {
        if (!socket.destroyed && !entry.isPublicTarget && entry.address !== null) {
          // the check that a new tunnel passes, with the address as its host
          const checked = await toSettledResult(resolveTarget(entry.address, policy.mode));

          entry.isPublicTarget = checked.status === 'fulfilled';

          if (!entry.isPublicTarget) {
            socket.destroy();
          }
        }
      }
    },
  };

  return registry;
}

interface GuestConnection {
  readonly socket: Socket;

  // the open lease of the socket's source when impd accepted it
  readonly lease: SlotLease;
}

async function handleConnection(
  connection: GuestConnection,
  deps: BrokerFrontDeps,
  open: CountedLimit,
  tunnels: TunnelRegistry,
): Promise<void> {
  try {
    await runConnection(connection, deps, open, tunnels);
  } catch (error) {
    getImpdLogger('broker').warning('{error}', { error: getErrorMessage(error) });

    connection.socket.destroy();
  }
}

interface FrontRefusal {
  readonly status: number;
  readonly message: string;
  readonly reason: AuditRefusal;
  readonly method: string | null;
  readonly host: string | null;
}

const HEAD_TIMEOUT_MS = 10_000;
const REFUSED_TIMEOUT_MS = 5000;
const KEEPALIVE_MS = 60_000;
const MAX_AUDIT_HOST = 253;

async function runConnection(
  connection: GuestConnection,
  deps: BrokerFrontDeps,
  open: CountedLimit,
  tunnels: TunnelRegistry,
): Promise<void> {
  const socket = connection.socket;
  const lease = connection.lease;
  const started = performance.now();

  const peer = await deps.readPeer(lease.impId);

  // While the row was read, the lease may have gone to retiring, or the guest may have left. The close
  // of a guest that left has passed, so its place under the cap would never be released.
  if (
    peer === undefined ||
    deps.findLease({ leaseId: lease.leaseId }) === null ||
    socket.destroyed
  ) {
    socket.destroy();

    return;
  }

  const startDeadline =
    deps.startDeadline ?? ((durationMs: number) => AbortSignal.timeout(durationMs));

  const sendRefusal = (imp: TunnelPeer, refusal: Readonly<FrontRefusal>): void => {
    // the lease may have retired since the last check, and its drain has run by now
    if (deps.findLease({ leaseId: lease.leaseId }) === null) {
      socket.destroy();

      return;
    }

    sendReply(socket, refusal.status, refusal.message, startDeadline(REFUSED_TIMEOUT_MS));

    deps.recordAudit(
      {
        impId: imp.id,
        impName: imp.name,
        secretName: null,
        at: new Date(deps.now()),
        method: refusal.method,
        host: refusal.host?.slice(0, MAX_AUDIT_HOST) ?? null,
        path: null,
        status: refusal.status,
        requestBytes: 0,
        responseBytes: 0,
        durationMs: Math.round(performance.now() - started),
        reason: refusal.reason,
      },
      { leaseId: lease.leaseId, imp },
    );
  };

  const release = open.tryClaim(lease.leaseId);

  if (release === null) {
    sendRefusal(peer, {
      status: 503,
      message: 'too many broker connections from this imp',
      reason: 'connection-limit',
      method: null,
      host: null,
    });

    return;
  }

  socket.once('close', release);
  socket.setKeepAlive(true, KEEPALIVE_MS);
  tunnels.add(lease, socket);

  const deadline = startDeadline(HEAD_TIMEOUT_MS);

  const read = await readConnectHead(socket, deadline);

  if (read === null) {
    socket.destroy();

    return;
  }

  const head = parseConnectHead(read.head);

  if (head.kind === 'refused') {
    // the imp may have a new name or project since the connection opened
    const named = await deps.readPeer(lease.impId);

    sendRefusal(named ?? peer, {
      status: head.status,
      message: head.reason,
      reason: head.refusal,
      method: head.method,
      host: null,
    });

    return;
  }

  const granted = head.port === 443 ? await deps.isGranted(lease.leaseId, head.host) : false;

  if (granted) {
    tunnels.drop(lease.leaseId, socket);

    // the lease may have retired while the head arrived, and its drain has run by now
    if (deps.findLease({ leaseId: lease.leaseId }) === null) {
      socket.destroy();

      return;
    }

    const path = await deps.openTerminator({
      leaseId: lease.leaseId,
      impId: peer.id,
      host: head.host,
    });

    // the terminator opened after the lease's drain would outlive it, and a guest that has left closes
    // no dial that starts now
    if (deps.findLease({ leaseId: lease.leaseId }) === null || socket.destroyed) {
      socket.destroy();

      return;
    }

    startRelay(socket, createConnection({ path }), read.rest, startDeadline);

    return;
  }

  tunnels.setHost(lease.leaseId, socket, head.host);

  const current = await deps.readPeer(lease.impId);

  if (current?.id !== peer.id || deps.findLease({ leaseId: lease.leaseId }) === null) {
    socket.destroy();

    return;
  }

  const egressRefusal: FrontRefusal = {
    status: 403,
    message: `egress to ${head.host} is not allowed by the imp's egress policy`,
    reason: 'egress-policy',
    method: 'CONNECT',
    host: head.host,
  };

  if (!isTunnelAllowed(current.egress, head.host)) {
    sendRefusal(current, egressRefusal);

    return;
  }

  const [resolved] = await Promise.allSettled([
    deps.resolveTunnelTarget(head.host, current.egress.mode),
  ]);

  // the lease may have retired while the target resolved, and its drain has run by now
  if (deps.findLease({ leaseId: lease.leaseId }) === null) {
    socket.destroy();

    return;
  }

  if (resolved?.status !== 'fulfilled') {
    const error: unknown = resolved?.reason;

    if (error instanceof TunnelRefusedError) {
      sendRefusal(current, {
        status: 403,
        message: getErrorMessage(error),
        reason: 'address-refused',
        method: 'CONNECT',
        host: head.host,
      });
    } else {
      sendReply(socket, 502, getErrorMessage(error), startDeadline(REFUSED_TIMEOUT_MS));
    }

    return;
  }

  const address = resolved.value;
  const target = { address, mode: current.egress.mode };

  if (!tunnels.tryDial(lease.leaseId, socket, target)) {
    if (!socket.destroyed) {
      sendRefusal(current, egressRefusal);
    }

    return;
  }

  const dialTunnel = deps.dialTunnel ?? ((host, port) => createConnection({ host, port }));

  startRelay(socket, dialTunnel(address, head.port), read.rest, startDeadline);
}

const REASONS: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  403: 'Forbidden',
  405: 'Method Not Allowed',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

function sendReply(socket: Socket, status: number, message: string, deadline: AbortSignal): void {
  const body = `${message}\n`;

  socket.end(
    `HTTP/1.1 ${String(status)} ${REASONS[status] ?? 'Error'}\r\n` +
      `content-type: text/plain\r\ncontent-length: ${String(Buffer.byteLength(body))}\r\n` +
      `connection: close\r\n\r\n${body}`,
  );

  // after its last write, a socket closes on its own only once its input is read to the end, and a
  // refused guest's input has no other reader
  socket.resume();

  const onDeadline = (): void => {
    socket.destroy();
  };

  if (deadline.aborted) {
    onDeadline();

    return;
  }

  deadline.addEventListener('abort', onDeadline, { once: true });

  socket.once('close', () => {
    deadline.removeEventListener('abort', onDeadline);
  });
}

function startRelay(
  client: Socket,
  upstream: Socket,
  rest: Uint8Array,
  startDeadline: (durationMs: number) => AbortSignal,
): void {
  const state = { connected: false };

  upstream.once('connect', () => {
    state.connected = true;

    // the guest can leave before its close event says so. Bun throws when a stream is piped into a
    // closed socket, and lets a throw in a connect handler end the process
    if (!client.writable) {
      client.destroy();
      upstream.destroy();

      return;
    }

    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');

    if (rest.length > 0) {
      upstream.write(rest);
    }

    // pipeline carries backpressure and tears both sockets down on an error
    pipeline(client, upstream, () => {
      upstream.destroy();
    });

    pipeline(upstream, client, () => {
      client.destroy();
    });
  });

  client.once('close', () => {
    if (!state.connected) {
      upstream.destroy();
    }
  });

  upstream.once('error', () => {
    if (!state.connected) {
      sendReply(client, 502, 'could not connect', startDeadline(REFUSED_TIMEOUT_MS));
    }

    upstream.destroy();
  });
}
