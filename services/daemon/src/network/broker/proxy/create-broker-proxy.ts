import type { Socket } from 'node:net';
import { join } from 'node:path';
import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { EgressMode } from '@impz/api';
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
import type { InstallationTokenCache } from '../../../services/secrets-and-grants/github-app/create-installation-tokens';
import { renderCredential } from '../../../services/secrets-and-grants/secrets/render-credential';
import type { SecretFiles } from '../../../services/secrets-and-grants/secrets/secret-files';
import { SECRET_KINDS } from '../../../services/secrets-and-grants/secrets/secret-kinds';
import type { GrantedRule } from '../../../services/secrets-and-grants/storage/types';
import type { NetworkConfig } from '../../network-config';
import type { Identity } from '../identity/load-or-create-identity';
import type { Credential, CredentialRequest, MintRefusal } from '../tls/admit-request';
import type { BrokerCa } from '../tls/broker-ca';
import { createForwarder } from '../tls/create-forwarder';
import type { ForwardDeps, ResolveUpstream, UpstreamFetch } from '../tls/create-forwarder';
import { isRequestInFilter } from '../tls/is-request-in-filter';
import { isWebSocketUpgrade } from '../tls/is-websocket-upgrade';
import { relayWebSocket } from '../tls/relay-websocket';
import { createTerminators } from '../tls/terminators';
import type { TerminatorKey } from '../tls/terminators';
import { startBrokerFront } from './broker-front';
import type { AuditedLease, BrokerFront } from './broker-front';
import { isSameGrant } from './is-same-grant';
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
  readonly listGrantedRules: (impID: string) => Promise<readonly GrantedRule[]>;
  readonly files: Pick<SecretFiles, 'read'>;
  readonly now: () => number;
  readonly ca: BrokerCa;
  readonly resolveUpstream: ResolveUpstream;
  readonly fetch: UpstreamFetch;
  readonly resolveTunnelTarget?: ((host: string, mode: EgressMode) => Promise<string>) | undefined;
  readonly dialTunnel?: ((address: string, port: number) => Socket) | undefined;
  readonly reach: ReachPolicy;
  readonly readRouteDevice: (address: string) => Promise<string>;
  readonly identity: Identity | null;

  readonly refreshAfterRejection?: ForwardDeps['refreshAfterRejection'] | undefined;

  // mints and keeps the installation tokens of github-app grants
  readonly tokens: InstallationTokenCache;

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
      await requireUplinkRoute(host, address, hostReach.uplinks, deps.readRouteDevice);
    }

    return address;
  };

  // a lease that is no longer open holds no grant, so a slot's next lease never reads the last one's
  const readRule = async (leaseId: string, host: string): Promise<GrantedRule | undefined> => {
    const lease = deps.findLease({ leaseId });

    if (lease === null) {
      return undefined;
    }

    const rules = await deps.listGrantedRules(lease.impId);

    return rules.find((granted) => granted.rule.host === host);
  };

  const makeGrantProbe =
    (
      source: Readonly<{ leaseId: string; host: string }>,
      granted: Readonly<GrantedRule>,
      request: Readonly<CredentialRequest>,
    ) =>
    async (): Promise<boolean> => {
      const current = await readRule(source.leaseId, source.host);

      return (
        current !== undefined &&
        isSameGrant(granted, current) &&
        (current.filter === null || isRequestInFilter(current.filter, request.method, request.path))
      );
    };

  const readCredential = async (
    leaseId: string,
    host: string,
    request: Readonly<CredentialRequest>,
  ): Promise<Credential | MintRefusal | null> => {
    const granted = await readRule(leaseId, host);

    if (granted === undefined) {
      return null;
    }

    if (granted.githubApp !== null) {
      return readInstallationCredential({ leaseId, host }, granted, request);
    }

    const stored = files.read(granted.valueFile);
    const credential = stored === null ? null : SECRET_KINDS[granted.kind].findCredential(stored);

    if (credential === null) {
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
      installation: null,
      probeCurrent: makeGrantProbe({ leaseId, host }, granted, request),
    };
  };

  const readInstallationCredential = async (
    source: Readonly<{ leaseId: string; host: string }>,
    granted: Readonly<GrantedRule>,
    request: Readonly<CredentialRequest>,
  ): Promise<Credential | MintRefusal | null> => {
    const impId = deps.findLease({ leaseId: source.leaseId })?.impId;

    if (impId === undefined || granted.githubApp === null) {
      return null;
    }

    // a grant from before scopes named their owner lost its scope at the upgrade
    if (granted.scope === null) {
      return {
        mintFailed: {
          status: null,
          message: `the grant of ${granted.secretName} names no GitHub owner; grant it again with a scope that names the owner`,
        },
      };
    }

    const secret = {
      name: granted.secretName,
      generation: granted.generation,
      valueFile: granted.valueFile,
      githubApp: granted.githubApp,
    };

    const scope = granted.scope;

    const base = {
      secretName: granted.secretName,
      header: granted.rule.header,
      upstream: granted.rule.upstream ?? null,
      identity: granted.rule.identity === true,
      filter: granted.filter,
      oauth: null,
      probeCurrent: makeGrantProbe(source, granted, request),
    };

    // the filter refuses this request, so no token is minted for it
    if (
      granted.filter !== null &&
      !isRequestInFilter(granted.filter, request.method, request.path)
    ) {
      return { ...base, value: '', installation: null };
    }

    const minted = await deps.tokens.read(impId, secret, scope);

    if (minted.kind === 'failed') {
      return { mintFailed: { status: minted.status, message: minted.message } };
    }

    // the grant may have changed while the mint ran
    const isCurrent = await base.probeCurrent();

    if (!isCurrent) {
      return null;
    }

    return {
      ...base,
      value: renderCredential(granted.rule, minted.value),
      installation: {
        token: minted.value,
        reject: (canRetry) =>
          deps.tokens.reject(impId, secret, scope, { token: minted.value, canRetry }),
      },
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
      ignoreRejection(writeAudit(entry, lease.impProject), 'writeAudit logs the failure');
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
        request: Readonly<CredentialRequest>,
      ): Promise<Credential | MintRefusal | null> => readCredential(key.leaseId, host, request);

      return async (request, server) => {
        // read for each request, because the imp can change project while its server stays open; an
        // imp that is gone gets no project, so its last requests reach no other project's grant
        const peer = await readBrokerPeer(db, key.impId);

        const impProject = peer?.project ?? null;

        const requestDeps = {
          mintIdentityToken,
          impId: key.impId,
          impName: key.impName,
          host: key.host,
          findCredential: readLeaseCredential,
          resolveUpstream: deps.resolveUpstream,
          recordAudit: (entry: NewAuditEntry) => {
            writeBudgetedAudit(entry, { leaseId: key.leaseId, impProject });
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
          ...(deps.refreshAfterRejection !== undefined && {
            refreshAfterRejection: deps.refreshAfterRejection,
          }),
        });

        return forward(request);
      };
    },
  });

  const state: { front: BrokerFront | null; port: number } = {
    front: null,
    port: config.brokerPort,
  };

  const probeLeaseGranted = async (leaseId: string, host: string): Promise<boolean> =>
    (await readRule(leaseId, host)) !== undefined;

  const probeGranted = async (impId: string, host: string): Promise<boolean> => {
    const rules = await deps.listGrantedRules(impId);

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
