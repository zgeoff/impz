import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseIpv4 } from '@impz/shared/addresses/parse-ipv4';
import { runChecked } from '@impz/shared/commands/run-checked';
import type { Config } from '../config';
import { deriveGuestIp6 } from '../core/drivers/network/derive-guest-ip6';
import type { Ipv6Plan } from '../core/drivers/network/types';
import type { GuestNetwork } from '../core/life/leases/types';
import { createNftRunner } from '../drivers/enforcement/create-nft-writer';
import { createNftablesDriver } from '../drivers/enforcement/create-nftables-driver';
import {
  runConntrackFlush,
  runForwardRulesList,
  runPairFlush,
} from '../drivers/enforcement/run-forward-rules-list';
import {
  checkHostRules6,
  readOrCreateUlaPrefix,
  resolveIpv6Plan,
} from '../drivers/network/resolve-ipv6-plan';
import type { BrokerTables } from '../features/credential-broker/audit/types';
import type { BrokerDeps, BrokerService } from '../features/credential-broker/broker-service';
import { createUpstreamResolver } from '../features/credential-broker/create-upstream-resolver';
import { resolvePublicUpstream } from '../features/credential-broker/tls/resolve-public-upstream';
import { listImps } from '../platform/db/list-imps';
import { createSendWithCA } from '../platform/http/send-with-ca';
import { startInterval } from '../platform/process/start-interval';
import { startRealTimer } from '../platform/process/start-real-timer';
import { resolveTestRegistry } from '../resolve-test-registry';
import type { BuilderTestRegistry } from '../services/images/types';
import type { NetworkPolicyCalls } from '../services/network-policy/create-network-policy-part';
import { createReachPolicy } from '../services/network-policy/create-reach-policy';
import { createEgressService } from '../services/network-policy/egress-service';
import type { EgressService } from '../services/network-policy/egress-service';
import { makeWriteNewImpPolicy } from '../services/network-policy/make-write-new-imp-policy';
import { createNetworkService } from '../services/network-policy/network-service';
import type { NetworkService } from '../services/network-policy/network-service';
import {
  readConnectedPrefixes,
  readIpv6DefaultRoute,
  readRouteDevice,
  readUplinks,
} from '../services/network-policy/read-uplinks';
import { createPolicyStore } from '../services/network-policy/storage/create-policy-store';
import type { PolicyTables } from '../services/network-policy/storage/open-policy-tables';
import type { PolicyImps, PolicyStore } from '../services/network-policy/types';
import type { SecretFiles } from '../services/secrets-and-grants/secrets/secret-files';
import type { SecretsAndGrants } from '../services/secrets-and-grants/types';
import { buildImpdLog } from './build-impd-log';
import { buildSecretTools } from './build-secret-tools';
import { createImpdBroker } from './create-impd-broker';
import { createNewPolicyWriter } from './create-new-policy-writer';
import type { NewPolicyCore } from './create-new-policy-writer';
import { createSecretsAndGrants } from './create-parts';
import type { SecretsAndGrantsDeps } from './create-parts';
import { createPolicyGuests } from './create-policy-guests';
import { createPolicyLeases } from './create-policy-leases';
import type { LeaseReads } from './create-policy-leases';
import type { ImpdDeps } from './impd-deps';
import type { ImpdStopParts } from './stop-impd';

// The guest network, which the firewall's services read leases from; null until impd has built it.
export interface LeaseView {
  network: Pick<GuestNetwork, 'findLease'> | null;
}

interface FirewallParts {
  readonly secretFiles: SecretFiles;
  readonly plan: Pick<ImpdStopParts, 'secrets' | 'broker' | 'egress'>;
  readonly leaseView: Readonly<LeaseView>;
}

export interface ImpdFirewall {
  readonly ipv6: Ipv6Plan | null;
  readonly secrets: SecretsAndGrants;
  readonly broker: BrokerService;
  readonly egress: EgressService;
  readonly policies: PolicyStore;
  readonly networks: NetworkService;
  readonly policy: NetworkPolicyCalls;
  readonly writeNewPolicy: ReturnType<typeof createNewPolicyWriter>;
  readonly testRegistry: BuilderTestRegistry | null;
}

export async function createImpdFirewall(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<FirewallParts>,
  core: Readonly<
    Pick<SecretsAndGrantsDeps, 'secretTables'> &
      Pick<NewPolicyCore, 'transact'> &
      LeaseReads & {
        readonly policyTables: PolicyTables;
        readonly brokerTables: BrokerTables;
        readonly imps: PolicyImps & BrokerDeps['imps'];
      }
  >,
): Promise<ImpdFirewall> {
  const plan = parts.plan;

  // the broker and the resolver admit a source only through its open lease, with namespaces on or
  // off
  const findLease: GuestNetwork['findLease'] = (by) =>
    parts.leaseView.network?.findLease(by) ?? null;

  const runIp = (argv: readonly string[]): Promise<string> => runChecked(argv, {}, deps.runCommand);
  const runNft = deps.egress?.runNft ?? createNftRunner(deps.spawn);

  const ipv6 = await (
    deps.resolveIpv6 ??
    (() =>
      resolveIpv6Plan(config.ipv6, {
        readDefaultRoute: () => readIpv6DefaultRoute(deps.runCommand),
        readUlaPrefix: () => readOrCreateUlaPrefix(join(config.dataDir, 'net', 'ipv6-ula')),
        checkHostRules: () => checkHostRules6(deps.runCommand),
        runNft,
      }))
  )();

  const reach = createReachPolicy({
    subnet: config.subnet,
    deny: config.egressDeny,
    ipv6,
    now: deps.clock.now,
    readConnected4: () => readConnectedPrefixes('ipv4', runIp),
    readConnected6: () => readConnectedPrefixes('ipv6', runIp),
    readUplinks: () => readUplinks(runIp),
    ...deps.reach,
  });

  const resolveUpstream =
    config.brokerTestUpstreams === null
      ? resolvePublicUpstream
      : createUpstreamResolver(config.brokerTestUpstreams, buildImpdLog('broker'));

  const sendWithCA = createSendWithCA(deps.fetch);
  const brokerNow = deps.broker?.now ?? deps.clock.now;

  const secrets = await createSecretsAndGrants({
    secretTables: core.secretTables,
    imps: core.imps,
    listImps: async () => {
      const imps = await listImps(deps.db);

      return imps.filter((imp) => imp.claim?.isHidden !== true);
    },
    files: parts.secretFiles,
    isIdentityOn: config.identityIssuer !== null,
    oauthFetch: deps.broker?.oauthFetch ?? sendWithCA,
    resolveUpstream,
    now: brokerNow,
    ...buildSecretTools(deps.tickerTimer),
  });

  plan.secrets = secrets;

  const guests = createPolicyGuests(deps.db);
  const policies = createPolicyStore(core.policyTables, guests);

  const policyDeps = {
    storage: core.policyTables,
    store: policies,
    guests,
    imps: core.imps,
    log: buildImpdLog('egress'),
  };

  const broker = await createImpdBroker({
    config,
    db: deps.db,
    storage: core.brokerTables,
    imps: core.imps,
    secrets,
    readPolicy: policies.readPolicy,
    reach,
    resolveUpstream,
    timer: deps.tickerTimer,
    findLease,
    ...deps.broker,

    // after the spread, so an override that passes `now: undefined` can't erase the clock
    sendWithCA,
    readRouteDevice: (address) => readRouteDevice(address, runIp),
    now: brokerNow,
  });

  plan.broker = broker;

  const testRegistry = await resolveTestRegistry(config.build.testRegistry, {
    readAddress: async (name) => {
      const resolved = await lookup(name, { family: 4 });

      return resolved.address;
    },
    readCA: (path) => readFile(path, 'utf8'),
    ...deps.testRegistry,
  });

  const egress = createEgressService({
    config,
    ...policyDeps,
    leases: createPolicyLeases(deps.db, core),
    findGuestAddress6: (address) => {
      const ip = parseIpv4(address);

      return ipv6 === null || ip === null ? null : deriveGuestIp6(ipv6.prefix, ip);
    },
    reach,
    startTimer: startRealTimer,
    repeat: startInterval,
    testRegistry,
    isGranted: secrets.isGranted,
    closeTunnels: broker.closeTunnels,
    findLease,
    enforcement: createNftablesDriver({
      flushConnections: (address) => runConntrackFlush(address, deps.runCommand),
      flushPair: (first, second) => runPairFlush(first, second, deps.runCommand),
      readForwardRules: () => runForwardRulesList(deps.runCommand),
      ...deps.egress,
      runNft,
    }),
    ...deps.egress,
    now: deps.egress?.now ?? deps.clock.now,
  });

  plan.egress = egress;

  await egress.start();

  const networks = createNetworkService({ ...policyDeps, egress, owed: egress.owed });

  const writeNewPolicy = createNewPolicyWriter(
    core,
    makeWriteNewImpPolicy(core.policyTables, policies, deps.clock.now),
  );

  return {
    ipv6,
    secrets,
    broker,
    egress,
    policies,
    networks,
    policy: { egress, networks, store: policies, nowMs: deps.clock.now },
    writeNewPolicy,
    testRegistry,
  };
}
