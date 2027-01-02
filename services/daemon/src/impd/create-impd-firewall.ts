import { parseIpv4 } from '@impz/shared/addresses/parse-ipv4';
import { runChecked } from '@impz/shared/commands/run-checked';
import type { Config } from '../config';
import { deriveGuestIp6 } from '../core/drivers/network/derive-guest-ip6';
import type { Ipv6Plan } from '../core/drivers/network/types';
import { listStoredImps } from '../core/write-imp/read-stored-imp';
import { createNftRunner } from '../drivers/enforcement/create-nft-writer';
import { createNftablesDriver } from '../drivers/enforcement/create-nftables-driver';
import {
  runConntrackFlush,
  runForwardRulesList,
  runPairFlush,
} from '../drivers/enforcement/run-forward-rules-list';
import type { BrokerService } from '../features/credential-broker/broker-service';
import { createUpstreamResolver } from '../features/credential-broker/create-upstream-resolver';
import { resolvePublicUpstream } from '../features/credential-broker/tls/resolve-public-upstream';
import { createSendWithCA } from '../platform/http/send-with-ca';
import { startInterval } from '../platform/process/start-interval';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { NetworkPolicyCalls } from '../services/network-policy/create-network-policy-part';
import { createReachPolicy } from '../services/network-policy/create-reach-policy';
import { createEgressService } from '../services/network-policy/egress-service';
import type { EgressService } from '../services/network-policy/egress-service';
import { makeWriteNewImpPolicy } from '../services/network-policy/make-write-new-imp-policy';
import { createNetworkService } from '../services/network-policy/network-service';
import type { NetworkService } from '../services/network-policy/network-service';
import {
  readConnectedPrefixes,
  readRouteDevice,
  readUplinks,
} from '../services/network-policy/read-uplinks';
import { createPolicyStore } from '../services/network-policy/storage/create-policy-store';
import type { PolicyStore } from '../services/network-policy/types';
import { createSecretsAndGrants } from '../services/secrets-and-grants/create-secrets-and-grants';
import type { SecretFiles } from '../services/secrets-and-grants/secrets/secret-files';
import type { SecretsAndGrants } from '../services/secrets-and-grants/types';
import { buildImpdLog } from './build-impd-log';
import { buildSecretTools } from './build-secret-tools';
import { createImpdBroker } from './create-impd-broker';
import { createNewPolicyWriter } from './create-new-policy-writer';
import { createPolicyGuests } from './create-policy-guests';
import { createPolicyLeases } from './create-policy-leases';
import type { ImpdDeps } from './impd-deps';
import type { loadImpdFirewall } from './load-impd-firewall';
import type { ImpdStopParts } from './stop-impd';
import type { PartSources } from './types';

export interface FirewallSources extends Readonly<Awaited<ReturnType<typeof loadImpdFirewall>>> {
  readonly secretFiles: SecretFiles;
  readonly ipv6: Ipv6Plan | null;
  readonly plan: Pick<ImpdStopParts, 'secrets' | 'broker' | 'egress'>;
}

export interface ImpdFirewall {
  readonly secrets: SecretsAndGrants;
  readonly broker: BrokerService;
  readonly egress: EgressService;
  readonly policies: PolicyStore;
  readonly networks: NetworkService;
  readonly policy: NetworkPolicyCalls;
  readonly writeNewPolicy: ReturnType<typeof createNewPolicyWriter>;
}

// Makes the secrets, the broker and the firewall. Each goes into the stop plan at once, so a start
// that fails while it makes a later part still stops them.
export function createImpdFirewall(
  config: Config,
  deps: Readonly<ImpdDeps>,
  sources: Readonly<Pick<PartSources, 'core' | 'firewall' | 'tables'>>,
): ImpdFirewall {
  const core = sources.tables;
  const parts = sources.firewall;
  const ipv6 = parts.ipv6;
  const plan = parts.plan;

  // the broker and the resolver admit a source only through its open lease, with namespaces on or
  // off
  const findLease = sources.core.imps.guestNetwork.findLease;
  const runIp = (argv: readonly string[]): Promise<string> => runChecked(argv, {}, deps.runCommand);
  const runNft = deps.egress?.runNft ?? createNftRunner(deps.spawn);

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

  const secrets = createSecretsAndGrants({
    secretTables: core.secretTables,
    imps: core.imps,
    listImps: async () => {
      const imps = await listStoredImps(deps.db);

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

  const broker = createImpdBroker({
    config,
    ca: parts.ca,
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
    testRegistry: parts.testRegistry,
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

  const networks = createNetworkService({ ...policyDeps, egress, owed: egress.owed });

  const writeNewPolicy = createNewPolicyWriter(
    core,
    makeWriteNewImpPolicy(core.policyTables, policies, deps.clock.now),
  );

  return {
    secrets,
    broker,
    egress,
    policies,
    networks,
    policy: { egress, networks, store: policies, nowMs: deps.clock.now },
    writeNewPolicy,
  };
}
