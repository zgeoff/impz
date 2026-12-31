import type { Socket } from 'node:net';
import { join } from 'node:path';
import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { EgressMode, EgressPolicy } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { GuestAttribution } from '../../../host-net/attribution/types';
import type { GuestNetwork } from '../../../host-net/leases/types';
import type { ReachPolicy } from '../../../host-net/net/reach-policy';
import {
  requireUplinkRoute,
  resolveTunnelTarget,
} from '../../../host-net/net/resolve-tunnel-target';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { readBrokerPeer } from '../../../platform/db/read-broker-peer';
import { writeAuditEntry } from '../../../platform/db/write-audit-entry';
import type { NewAuditEntry } from '../../../platform/db/write-audit-entry';
import { openUpstreamSocket } from '../../../platform/http/open-upstream-socket';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type {
  FoundCredential,
  OutgoingRequest,
} from '../../../services/secrets-and-grants/credentials/types';
import type { SecretsAndGrants } from '../../../services/secrets-and-grants/types';
import type { NetworkConfig } from '../../network-config';
import type { Identity } from '../identity/load-or-create-identity';
import type { BrokerCa } from '../tls/broker-ca';
import { createForwarder } from '../tls/create-forwarder';
import type { ResolveUpstream, UpstreamFetch } from '../tls/create-forwarder';
import { isWebSocketUpgrade } from '../tls/is-websocket-upgrade';
import { relayWebSocket } from '../tls/relay-websocket';
import { createTerminators } from '../tls/terminators';
import type { TerminatorKey } from '../tls/terminators';
import { startBrokerFront } from './broker-front';
import type { AuditedLease, BrokerFront } from './broker-front';
import { createRefusalBudget } from './refusal-budget';

interface BrokerProxy {
  // once the dropped terminators have stopped, also drops the refusal count of each lease that is
  // no longer open
  readonly prune: (keep: (key: TerminatorKey) => boolean) => Promise<void>;

  readonly hasRefusalCount: (leaseId: string) => boolean;

  readonly closeTunnels: (impId: string, keep: (host: string) => boolean) => void;

  // see BrokerFront.drainSource; none when the front is not listening
  readonly drainSource: (address: string) => Promise<void>;

  readonly listen: (port: number) => Promise<number>;

  readonly getPort: () => number;
  readonly stop: () => Promise<void>;
}

interface BrokerProxyDeps {
  readonly config: NetworkConfig;
  readonly db: ImpDatabase;
  readonly secrets: Pick<
    SecretsAndGrants,
    'isGranted' | 'readCredential' | 'refreshAfterRejection'
  >;
  readonly readPolicy: (impID: string) => Promise<EgressPolicy>;
  readonly now: () => number;
  readonly ca: BrokerCa;
  readonly resolveUpstream: ResolveUpstream;
  readonly fetch: UpstreamFetch;
  readonly resolveTunnelTarget?: ((host: string, mode: EgressMode) => Promise<string>) | undefined;
  readonly dialTunnel?: ((address: string, port: number) => Socket) | undefined;
  readonly reach: ReachPolicy;
  readonly readRouteDevice: (address: string) => Promise<string>;
  readonly identity: Identity | null;

  // each connection and each audit row belongs to the open lease of its source
  readonly attribution: Pick<GuestAttribution, 'attributeConnection'>;
  readonly findLease: GuestNetwork['findLease'];
}

const REFUSED_AUDITS_PER_SECOND = 20;

export function createBrokerProxy(deps: BrokerProxyDeps): BrokerProxy {
  const config = deps.config;
  const db = deps.db;
  const now = deps.now;
  const ca = deps.ca;
  const reach = deps.reach;

  const resolveTarget = async (host: string, mode: EgressMode): Promise<string> => {
    const isPublic = EGRESS_MODE_TRAITS[mode].isPublic;

    const hostReach = await reach.readCached(isPublic);

    const address = await resolveTunnelTarget(host, {
      isRefused: (target) => hostReach.isRefused(target, isPublic),
      hasIPv6: reach.hasIPv6,
    });

    if (isPublic) {
      await requireUplinkRoute(host, address, hostReach.uplinks, deps.readRouteDevice);
    }

    return address;
  };

  // a lease that is no longer open holds no grant, so a slot's next lease never reads the last one's
  const readCredential = async (
    leaseId: string,
    request: Readonly<OutgoingRequest>,
  ): Promise<FoundCredential> => {
    const lease = deps.findLease({ leaseId });

    if (lease === null) {
      return null;
    }

    const isLeaseOpen = (): boolean => deps.findLease({ leaseId }) !== null;

    const found = await deps.secrets.readCredential(lease.impId, request);

    // the lease may have closed while a token was minted
    if (found === null || !isLeaseOpen()) {
      return null;
    }

    if ('mintFailed' in found || 'outsideFilter' in found) {
      return found;
    }

    return {
      ...found,
      probeCurrent: async () => {
        const isCurrent = await found.probeCurrent();

        return isCurrent && isLeaseOpen();
      },
    };
  };

  const writeAudit = async (
    entry: Readonly<NewAuditEntry>,
    imp: AuditedLease['imp'],
  ): Promise<void> => {
    try {
      await writeAuditEntry(db, entry, imp);
    } catch (error) {
      getImpdLogger('broker').warning('audit write failed: {error}', {
        error: getErrorMessage(error),
      });
    }
  };

  const refusals = createRefusalBudget({ perSecond: REFUSED_AUDITS_PER_SECOND, now });

  // A lease that is no longer open has no budget, so a refusal that ends during its drain writes
  // no row and leaves no count behind, as the front does for a lease that retired.
  const writeBudgetedAudit = (entry: NewAuditEntry, lease: AuditedLease): void => {
    if (
      entry.reason === null ||
      (deps.findLease({ leaseId: lease.leaseId }) !== null && refusals.tryClaim(lease.leaseId))
    ) {
      ignoreRejection(writeAudit(entry, lease.imp), 'writeAudit logs the failure');
    }
  };

  const terminators = createTerminators({
    socketDir: join(config.dataDir, 'broker', 'run'),
    issueLeaf: ca.issueLeaf,
    isLeafDue: (leaf) => ca.isDue(leaf, now()),
    createHandler: (key, connections) => {
      const mintIdentityToken = (audience: string): string | null =>
        deps.identity?.mintToken({ id: key.impId, name: key.impName }, audience) ?? null;

      const readLeaseCredential = (
        _impId: string,
        host: string,
        request: Readonly<Omit<OutgoingRequest, 'host'>>,
      ): Promise<FoundCredential> => readCredential(key.leaseId, { ...request, host });

      return async (request, server) => {
        // read for each request, because the imp can change project or labels while its server stays
        // open; an imp that is gone gets none, so its last requests reach no other project's grant
        const peer = await readBrokerPeer(db, key.impId);

        const requestDeps = {
          mintIdentityToken,
          impId: key.impId,
          impName: key.impName,
          host: key.host,
          findCredential: readLeaseCredential,
          resolveUpstream: deps.resolveUpstream,
          recordAudit: (entry: NewAuditEntry) => {
            writeBudgetedAudit(entry, { leaseId: key.leaseId, imp: peer ?? null });
          },
          now,
        };

        if (isWebSocketUpgrade(request.headers)) {
          return relayWebSocket(
            { ...requestDeps, connections, openUpstreamSocket },
            request,
            server,
          );
        }

        const forward = createForwarder({
          ...requestDeps,
          fetch: deps.fetch,
          refreshAfterRejection: deps.secrets.refreshAfterRejection,
        });

        return forward(request);
      };
    },
  });

  const state: { front: BrokerFront | null; port: number } = {
    front: null,
    port: config.brokerPort,
  };

  const probeLeaseGranted = (leaseId: string, host: string): Promise<boolean> => {
    const lease = deps.findLease({ leaseId });

    return lease === null ? Promise.resolve(false) : deps.secrets.isGranted(lease.impId, host);
  };

  return {
    prune: async (keep) => {
      await terminators.prune(keep);

      refusals.forgetExcept((leaseId) => deps.findLease({ leaseId }) !== null);
    },

    hasRefusalCount: refusals.hasCount,

    closeTunnels: (impId, keep) => {
      state.front?.closeTunnels(impId, keep);
    },

    drainSource: async (address) => {
      await state.front?.drainSource(address);
    },

    listen: async (port) => {
      const front = await startBrokerFront(port, {
        attribution: deps.attribution,
        findLease: deps.findLease,
        readPeer: async (impId) => {
          const peer = await readBrokerPeer(db, impId);

          return peer === undefined ? undefined : { ...peer, egress: await deps.readPolicy(impId) };
        },
        isGranted: probeLeaseGranted,
        openTerminator: terminators.open,
        resolveTunnelTarget: deps.resolveTunnelTarget ?? resolveTarget,
        ...(deps.dialTunnel !== undefined && { dialTunnel: deps.dialTunnel }),
        recordAudit: writeBudgetedAudit,
        now,
      });

      const address = front.server.address();

      state.front = front;
      state.port = typeof address === 'object' && address !== null ? address.port : port;

      return state.port;
    },

    getPort: () => state.port,

    stop: async () => {
      await state.front?.stop();
      await terminators.stop();
    },
  };
}
