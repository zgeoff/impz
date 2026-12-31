import type { Socket } from 'node:net';
import { join } from 'node:path';
import type { EgressMode, EgressPolicy } from '@impz/api';
import type { AgentDial } from '../../core/drivers/vm/types';
import type { Imp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { GuestAttribution } from '../../host-net/attribution/types';
import type { GuestNetwork, SlotLease } from '../../host-net/leases/types';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { ReachPolicy } from '../../host-net/net/reach-policy';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { SendWithCA } from '../../platform/http/send-with-ca';
import type { TickerTimer } from '../../platform/process/ticker';
import type { ReadBrokerExecEnv } from '../../services/programs/broker-exec-env';
import type { SecretsAndGrants } from '../../services/secrets-and-grants/types';
import type { BrokerTables } from './audit/types';
import type { BrokerConfig } from './broker-config';
import { createCertificateRows } from './guest/create-certificate-rows';
import {
  buildBrokerEnv,
  buildInstallInput,
  createGuestTrust,
  runBundleInstall,
} from './guest/guest-trust';
import type { InstallBundle, TrustedImp } from './guest/guest-trust';
import type { Identity } from './identity/load-or-create-identity';
import { loadOrCreateIdentity } from './identity/load-or-create-identity';
import { createBrokerProxy } from './proxy/create-broker-proxy';
import { loadOrCreateBrokerCa } from './tls/broker-ca';
import type { ResolveUpstream, UpstreamFetch } from './tls/create-forwarder';

export interface BrokerService {
  readonly readExecEnv: ReadBrokerExecEnv;

  // Puts this host's certificate in a guest that just started, for programs that already run in it.
  // An imp with no grant needs none. A failure is an event, and never fails the start.
  readonly setUpGuest: (guest: TrustedImp, dial: AgentDial) => Promise<void>;

  // Closes every connection that the imp's guest has open, in this call.
  readonly closeGuest: (impID: string) => void;

  // Ends what the broker keeps for a lease, before its slot goes to another imp: the connections from
  // its address, the ones that wait to be accepted too, its servers, and its imp's trust; idempotent.
  readonly endLease: (lease: Pick<SlotLease, 'leaseId' | 'impId' | 'outsideIp'>) => Promise<void>;

  // whether the lease has refused requests counted against its budget this second
  readonly hasRefusalCount: (leaseId: string) => boolean;

  readonly closeTunnels: ReturnType<typeof createBrokerProxy>['closeTunnels'];

  // null while impd has no issuer
  readonly identity: Identity | null;

  readonly listen: (port: number) => Promise<number>;
  readonly stop: () => Promise<void>;
}

interface ImpNews {
  readonly before: Imp | null;
  readonly after: Imp | null;
}

export interface BrokerDeps {
  readonly config: BrokerConfig;
  readonly db: ImpDatabase;
  readonly storage: BrokerTables;

  readonly imps: {
    readonly followImps: (which: 'all', listener: (news: ImpNews) => void) => () => void;
    readonly writeImp: ImpWriter['writeImp'];
  };

  // the owner of every secret, which answers each request with a finished credential
  readonly secrets: Pick<
    SecretsAndGrants,
    | 'followGrants'
    | 'isGranted'
    | 'listGrantedHosts'
    | 'listVariables'
    | 'readCredential'
    | 'rejectCredential'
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

  const certificateRows = createCertificateRows({
    storage: deps.storage,
    imps: deps.imps,
    certificate: ca.certPem,
  });

  const trust = createGuestTrust({
    input: buildInstallInput(ca.certPem),
    install: deps.installBundle ?? ((dial, input) => runBundleInstall(dial, input)),
    rows: certificateRows,
  });

  const unwatch = db.log.subscribe((event) => {
    if (event.ev === 'ImpAdded' || event.ev === 'ImpChanged') {
      trust.observe(event.imp);
    }
  });

  const proxy = createBrokerProxy({
    config,
    db,
    storage: deps.storage,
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

  // A VM that has gone closes none of its connections, so a relay would keep its upstream open.
  const unfollowImps = deps.imps.followImps('all', (news) => {
    const before = news.before;

    if (before !== null && before.vmID !== null && news.after?.vmID !== before.vmID) {
      proxy.closeGuest(before.id);
    }
  });

  const unfollowGrants = secrets.followGrants(async () => {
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
  const endLease: BrokerService['endLease'] = async (lease) => {
    await proxy.drainSource(lease.outsideIp);

    trust.forget(lease.impId);

    await proxy.prune((key) => key.leaseId !== lease.leaseId);
  };

  return {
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

    setUpGuest: async (guest, dial) => {
      const isCurrent = await certificateRows.probe(guest.id);

      if (isCurrent) {
        return;
      }

      const variables = await secrets.listVariables(guest.id);

      if (variables === null) {
        return;
      }

      const outcome = await trust.ensure(guest, dial);

      if (!outcome.installed) {
        await db.log.write(
          {
            ev: 'broker.setup-failed',
            impId: guest.id,
            name: guest.name,
            reason: outcome.detail,
          },
          now(),
        );
      }
    },

    closeGuest: proxy.closeGuest,
    endLease,
    hasRefusalCount: proxy.hasRefusalCount,

    identity,

    closeTunnels: proxy.closeTunnels,

    listen: proxy.listen,

    stop: async () => {
      unwatch();
      unfollowImps();
      unfollowGrants();
      identity?.stop();

      await proxy.stop();
    },
  };
}
