import type { Socket } from 'node:net';
import { join } from 'node:path';
import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { EgressMode } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { GuestAttribution } from '../../../host-net/attribution/types';
import type { GuestNetwork } from '../../../host-net/leases/types';
import type { ReachPolicy } from '../../../host-net/net/reach-policy';
import { readRouteDevice } from '../../../host-net/net/read-uplinks';
import {
  requireUplinkRoute,
  resolveTunnelTarget,
} from '../../../host-net/net/resolve-tunnel-target';
import { listGrantedRules } from '../../../platform/db/create-checked-grant';
import type { GrantedRule } from '../../../platform/db/create-checked-grant';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { readBrokerPeer } from '../../../platform/db/read-broker-peer';
import { writeAuditEntry } from '../../../platform/db/write-audit-entry';
import type { NewAuditEntry } from '../../../platform/db/write-audit-entry';
import { openUpstreamSocket } from '../../../platform/http/open-upstream-socket';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { NetworkConfig } from '../../network-config';
import type { Identity } from '../identity/load-or-create-identity';
import { renderCredential } from '../secrets/render-credential';
import type { SecretFiles } from '../secrets/secret-files';
import { SECRET_KINDS } from '../secrets/secret-kinds';
import type { Credential } from '../tls/admit-request';
import type { BrokerCa } from '../tls/broker-ca';
import { createForwarder } from '../tls/create-forwarder';
import type { ForwardDeps, ResolveUpstream, UpstreamFetch } from '../tls/create-forwarder';
import { isWebSocketUpgrade } from '../tls/is-websocket-upgrade';
import { relayWebSocket } from '../tls/relay-websocket';
import { createTerminators } from '../tls/terminators';
import type { TerminatorKey } from '../tls/terminators';
import { startBrokerFront } from './broker-front';
import type { AuditedLease, BrokerFront } from './broker-front';
import { createRefusalBudget } from './refusal-budget';

interface BrokerProxy {
  readonly isGranted: (impId: string, host: string) => Promise<boolean>;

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
  readonly files: Pick<SecretFiles, 'read'>;
  readonly now: () => number;
  readonly ca: BrokerCa;
  readonly resolveUpstream: ResolveUpstream;
  readonly fetch?: UpstreamFetch | undefined;
  readonly resolveTunnelTarget?: ((host: string, mode: EgressMode) => Promise<string>) | undefined;
  readonly dialTunnel?: ((address: string, port: number) => Socket) | undefined;
  readonly reach: ReachPolicy;
  readonly identity: Identity | null;

  readonly refreshAfterRejection?: ForwardDeps['refreshAfterRejection'] | undefined;

  // each connection and each audit row belongs to the open lease of its source
  readonly attribution: Pick<GuestAttribution, 'attributeConnection'>;
  readonly findLease: GuestNetwork['findLease'];
}

const REFUSED_AUDITS_PER_SECOND = 20;

export function createBrokerProxy(deps: BrokerProxyDeps): BrokerProxy {
  const config = deps.config;
  const db = deps.db;
  const files = deps.files;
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
      await requireUplinkRoute(host, address, hostReach.uplinks, readRouteDevice);
    }

    return address;
  };

  // a lease that is no longer open holds no grant, so a slot's next lease never reads the last one's
  const readRule = async (leaseId: string, host: string): Promise<GrantedRule | undefined> => {
    const lease = deps.findLease({ leaseId });

    if (lease === null) {
      return undefined;
    }

    const rules = await listGrantedRules(db, lease.impId);

    return rules.find((granted) => granted.rule.host === host);
  };

  const readCredential = async (leaseId: string, host: string): Promise<Credential | null> => {
    const granted = await readRule(leaseId, host);

    const stored = granted === undefined ? null : files.read(granted.valueFile);

    const credential =
      granted === undefined || stored === null
        ? null
        : SECRET_KINDS[granted.kind].findCredential(stored, now());

    if (granted === undefined || credential === null) {
      return null;
    }

    return {
      secretName: granted.secretName,
      header: granted.rule.header,
      value: renderCredential(granted.rule, credential.value),
      upstream: granted.rule.upstream ?? null,
      identity: granted.rule.identity === true,
      filter: granted.filter,
      oauth: credential.oauth,
    };
  };

  const writeAudit = async (
    entry: Readonly<NewAuditEntry>,
    impProject: string | null,
  ): Promise<void> => {
    try {
      await writeAuditEntry(db, entry, impProject);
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
      void writeAudit(entry, lease.impProject);
    }
  };

  const terminators = createTerminators({
    socketDir: join(config.dataDir, 'broker', 'run'),
    issueLeaf: ca.issueLeaf,
    isLeafDue: (leaf) => ca.isDue(leaf, now()),
    createHandler: (key, connections) => {
      const mintIdentityToken = (audience: string): string | null =>
        deps.identity?.mintToken({ id: key.impId, name: key.impName }, audience) ?? null;

      const readLeaseCredential = (_impId: string, host: string): Promise<Credential | null> =>
        readCredential(key.leaseId, host);

      const forward = createForwarder({
        mintIdentityToken,
        impId: key.impId,
        impName: key.impName,
        host: key.host,
        findCredential: readLeaseCredential,
        resolveUpstream: deps.resolveUpstream,
        recordAudit: (entry) => {
          writeBudgetedAudit(entry, { leaseId: key.leaseId, impProject: key.impProject });
        },
        ...(deps.fetch !== undefined && { fetch: deps.fetch }),
        ...(deps.refreshAfterRejection !== undefined && {
          refreshAfterRejection: deps.refreshAfterRejection,
        }),
      });

      return (request, server) =>
        isWebSocketUpgrade(request.headers)
          ? relayWebSocket(
              {
                impId: key.impId,
                impName: key.impName,
                host: key.host,
                findCredential: readLeaseCredential,
                resolveUpstream: deps.resolveUpstream,
                mintIdentityToken,
                recordAudit: (entry) => {
                  writeBudgetedAudit(entry, { leaseId: key.leaseId, impProject: key.impProject });
                },
                connections,
                openUpstreamSocket,
              },
              request,
              server,
            )
          : forward(request);
    },
  });

  const state: { front: BrokerFront | null; port: number } = {
    front: null,
    port: config.brokerPort,
  };

  const probeLeaseGranted = async (leaseId: string, host: string): Promise<boolean> =>
    (await readRule(leaseId, host)) !== undefined;

  const probeGranted = async (impId: string, host: string): Promise<boolean> => {
    const rules = await listGrantedRules(db, impId);

    return rules.some((granted) => granted.rule.host === host);
  };

  return {
    isGranted: probeGranted,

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
        readPeer: (impId) => readBrokerPeer(db, impId),
        isGranted: probeLeaseGranted,
        openTerminator: terminators.open,
        resolveTunnelTarget: deps.resolveTunnelTarget ?? resolveTarget,
        ...(deps.dialTunnel !== undefined && { dialTunnel: deps.dialTunnel }),
        recordAudit: writeBudgetedAudit,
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
