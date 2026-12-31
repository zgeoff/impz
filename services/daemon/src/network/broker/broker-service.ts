import type { Socket } from 'node:net';
import { join } from 'node:path';
import type {
  AuditEntry,
  EgressMode,
  EgressPolicy,
  IdentityTrustDocument,
  RefusedRequest,
} from '@impz/api';
import { match } from 'ts-pattern';
import type { GuestAttribution } from '../../host-net/attribution/types';
import type { GuestNetwork, SlotLease } from '../../host-net/leases/types';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { ReachPolicy } from '../../host-net/net/reach-policy';
import { listImps } from '../../platform/db/list-imps';
import type { AuditedImpRef } from '../../platform/db/list-visible-rows';
import type { ImpDatabase } from '../../platform/db/open-database';
import { listAuditEntries, listRefusedRequests } from '../../platform/db/write-audit-entry';
import { ImpdError } from '../../platform/errors/impd-error';
import type { SendWithCA } from '../../platform/http/send-with-ca';
import type { TickerTimer } from '../../platform/process/ticker';
import type { SecretsAndGrants } from '../../services/secrets-and-grants/types';
import type { ReadBrokerExecEnv } from '../../vm/guest-channels/broker-exec-env';
import type { NetworkConfig } from '../network-config';
import {
  buildBrokerEnv,
  buildInstallInput,
  createGuestTrust,
  runBundleInstall,
} from './guest/guest-trust';
import type { InstallBundle } from './guest/guest-trust';
import type { Identity } from './identity/load-or-create-identity';
import { loadOrCreateIdentity } from './identity/load-or-create-identity';
import { createBrokerProxy } from './proxy/create-broker-proxy';
import { loadOrCreateBrokerCa } from './tls/broker-ca';
import type { ResolveUpstream, UpstreamFetch } from './tls/create-forwarder';

export interface BrokerService {
  readonly listAudit: (
    impId: string | null,
    limit: number,
    isVisible: ((imp: AuditedImpRef) => boolean) | null,
  ) => Promise<AuditEntry[]>;

  readonly listRefused: (
    impId: string | null,
    limit: number,
    isVisible: ((imp: AuditedImpRef) => boolean) | null,
  ) => Promise<RefusedRequest[]>;

  readonly readExecEnv: ReadBrokerExecEnv;

  // Forgets the imp's trust and drops the proxy state of the lease, whatever its grants say, so a
  // slot's next lease starts with none of it; idempotent.
  readonly forgetLease: (lease: Pick<SlotLease, 'leaseId' | 'impId'>) => Promise<void>;

  // whether the lease has refused requests counted against its budget this second
  readonly hasRefusalCount: (leaseId: string) => boolean;

  // Closes the connections from a guest's address, and returns once those that waited to be
  // accepted have been; none when the broker is not listening.
  readonly drainSource: (address: string) => Promise<void>;

  readonly closeTunnels: (impId: string, keep: (host: string) => boolean) => void;

  // null: the feature is off
  readonly readIdentityIssuer: () => string | null;

  // These two refuse while the feature is off.
  readonly readIdentityDocument: () => IdentityTrustDocument;
  readonly stageIdentityKey: (at: Date) => IdentityTrustDocument;

  readonly listen: (port: number) => Promise<number>;
  readonly stop: () => Promise<void>;
}

export interface BrokerDeps {
  readonly config: NetworkConfig;
  readonly db: ImpDatabase;

  // the owner of every secret, which answers each request with a finished credential
  readonly secrets: Pick<
    SecretsAndGrants,
    | 'followGrants'
    | 'isGranted'
    | 'listGrantedHosts'
    | 'listVariables'
    | 'readCredential'
    | 'refreshAfterRejection'
  >;

  // what an imp may reach now, which a plain tunnel through the broker keeps to
  readonly readPolicy: (impID: string) => Promise<EgressPolicy>;

  readonly installBundle?: InstallBundle;
  readonly sendWithCA: SendWithCA;
  readonly fetch?: UpstreamFetch;
  readonly now: () => number;
  readonly timer?: TickerTimer | undefined;

  readonly resolveTunnelTarget?: (host: string, mode: EgressMode) => Promise<string>;
  readonly dialTunnel?: (address: string, port: number) => Socket;

  readonly reach: ReachPolicy;
  readonly readRouteDevice: (address: string) => Promise<string>;
  readonly resolveUpstream: ResolveUpstream;

  // the broker front refuses a guest with no open lease, and reads its lease again after each
  // CONNECT head
  readonly attribution: Pick<GuestAttribution, 'attributeConnection'>;

  // The gateway address that a slot's guest knows comes from the slot's lease; with namespaces on
  // it is the inside link's, which the namespace maps to the broker.
  readonly findLease: GuestNetwork['findLease'];
}

// what a guest's program finds in the variable of a secret, because the value stays on the host
const PLACEHOLDER = 'imp-broker-placeholder';

export async function createBroker(deps: BrokerDeps): Promise<BrokerService> {
  const config = deps.config;
  const db = deps.db;
  const now = deps.now;
  const secrets = deps.secrets;

  const ca = await loadOrCreateBrokerCa(join(config.dataDir, 'broker', 'ca'), now);

  const identity =
    config.identityIssuer === null
      ? null
      : loadOrCreateIdentity({
          directory: join(config.dataDir, 'broker', 'identity'),
          issuer: config.identityIssuer,
          now,
          timer: deps.timer,
        });

  const trust = createGuestTrust(
    buildInstallInput(ca.certPem),
    deps.installBundle ?? ((dial, input) => runBundleInstall(dial, input)),
  );

  const unwatch = db.log.subscribe((event) => {
    if (event.ev === 'ImpAdded' || event.ev === 'ImpChanged') {
      trust.observe(event.imp);
    }
  });

  const proxy = createBrokerProxy({
    config,
    db,
    secrets,
    readPolicy: deps.readPolicy,
    now,
    ca,
    resolveUpstream: deps.resolveUpstream,
    fetch: deps.fetch ?? deps.sendWithCA,
    resolveTunnelTarget: deps.resolveTunnelTarget,
    dialTunnel: deps.dialTunnel,
    reach: deps.reach,
    readRouteDevice: deps.readRouteDevice,
    identity,
    attribution: deps.attribution,
    findLease: deps.findLease,
  });

  const unfollow = secrets.followGrants(async () => {
    const [granted, imps] = await Promise.all([secrets.listGrantedHosts(), listImps(db)]);

    const live = new Set(granted.map((entry) => `${entry.impID}\n${entry.host}`));

    await proxy.prune(
      (key) =>
        live.has(`${key.impId}\n${key.host}`) && deps.findLease({ leaseId: key.leaseId }) !== null,
    );

    trust.forgetExcept(new Set(imps.map((imp) => imp.id)));
  });

  // Resolves once the proxy has closed the lease's connections and its servers take no more, so a
  // lease's release waits for that; a request that an upstream still holds open ends on its own.
  const forgetLease = async (lease: Pick<SlotLease, 'leaseId' | 'impId'>): Promise<void> => {
    trust.forget(lease.impId);

    await proxy.prune((key) => key.leaseId !== lease.leaseId);
  };

  return {
    listAudit: (impId, limit, isVisible) =>
      listAuditEntries(db, impId, Math.min(limit, 1000), isVisible),

    listRefused: (impId, limit, isVisible) =>
      listRefusedRequests(db, impId, Math.min(limit, 1000), isVisible),

    readExecEnv: async (imp, dial, signal) => {
      const variables = await secrets.listVariables(imp.id);

      signal?.throwIfAborted();

      if (variables === null) {
        return { kind: 'ungranted' };
      }

      const outcome = await trust.ensure({ id: imp.id, name: imp.name, vmId: imp.vmId }, dial);

      if (!outcome.installed) {
        return { kind: 'untrusted', detail: outcome.detail };
      }

      const gateway =
        deps.findLease({ slot: imp.slot })?.link.gateway ??
        deriveSlotAddress(imp.slot, { subnet: config.subnet, portBase: config.portBase }).hostIp;

      const env = buildBrokerEnv({
        proxyUrl: `http://${gateway}:${String(proxy.getPort())}`,
        placeholders: variables,
        placeholder: PLACEHOLDER,
      });

      return { kind: 'ready', env };
    },

    forgetLease,
    hasRefusalCount: proxy.hasRefusalCount,
    drainSource: proxy.drainSource,

    readIdentityIssuer: () => identity?.issuer ?? null,

    readIdentityDocument: () => requireIdentity(identity).readDocument(),

    stageIdentityKey: (at) => {
      const live = requireIdentity(identity);
      const outcome = live.stageKey(Math.floor(at.getTime() / 1000));

      if (outcome.kind === 'staged') {
        return live.readDocument();
      }

      throw match(outcome)
        .with(
          { kind: 'already-staged' },
          () =>
            new ImpdError('CONFLICT', {
              message:
                'a key change is already staged; it has no cancel, and the next stage waits for its switch time',
            }),
        )
        .with(
          { kind: 'not-in-future' },
          () => new ImpdError('BAD_REQUEST', { message: 'the switch time must be in the future' }),
        )
        .exhaustive();
    },

    closeTunnels: proxy.closeTunnels,

    listen: proxy.listen,

    stop: async () => {
      unwatch();
      unfollow();
      identity?.stop();

      await proxy.stop();
    },
  };
}

function requireIdentity(identity: Identity | null): Identity {
  if (identity === null) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: 'identity is off on this impd; set IMP_IDENTITY_ISSUER and restart it',
    });
  }

  return identity;
}
