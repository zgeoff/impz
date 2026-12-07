import { MissingFeatureError, requireFeatures } from '@impz/client';
import type { FeatureSource } from '@impz/client';
import { match } from 'ts-pattern';
import { UsageError } from '../cli/usage-error';

type TrustState = 'trusted' | 'unknown' | 'other-key';

interface TrustedKey {
  readonly issuer: string;
  readonly thumbprint: string;
}

// the part of an impd client that the trust check calls
interface TrustClient extends FeatureSource {
  readonly hosts: {
    readonly readKey: () => Promise<TrustedKey>;
    readonly checkTrust: (key: TrustedKey) => Promise<{ readonly trust: TrustState }>;
  };
}

export interface MoveHosts {
  readonly from: TrustClient;
  readonly to: TrustClient;

  // the saved host whose token the CLI reached the source with, so that `--host` reaches it again;
  // null when IMP_URL, IMP_TOKEN or the default URL did
  readonly fromHost: string | null;

  // the saved host whose url the CLI reached the source at, which `host trust` can name it after
  readonly fromName: string | null;
  readonly toHost: string;
}

export interface MoveIssuers {
  readonly source: string;
  readonly target: string;
}

// Reads both hosts' issuers, and refuses a move unless each host signs moves and trusts the other,
// before any call changes a host. The error names the commands that make the trust.
export async function requireMutualTrust(hosts: Readonly<MoveHosts>): Promise<MoveIssuers> {
  const source = buildHostNames(hosts.fromHost, hosts.fromName);
  const target = buildHostNames(hosts.toHost, hosts.toHost);

  await requireSignedMoves(hosts.from, source.label);
  await requireSignedMoves(hosts.to, target.label);

  const sourceKey = await hosts.from.hosts.readKey();
  const targetKey = await hosts.to.hosts.readKey();

  const sourceTrusts = await hosts.from.hosts.checkTrust({
    issuer: targetKey.issuer,
    thumbprint: targetKey.thumbprint,
  });

  const targetTrusts = await hosts.to.hosts.checkTrust({
    issuer: sourceKey.issuer,
    thumbprint: sourceKey.thumbprint,
  });

  const missing = [
    ...describeMissingTrust(sourceTrusts.trust, { truster: source, trusted: target }),
    ...describeMissingTrust(targetTrusts.trust, { truster: target, trusted: source }),
  ];

  if (missing.length > 0) {
    throw new UsageError(
      `${source.label} and ${target.label} must trust each other before a move; nothing was changed. Compare the thumbprints each command prints, then run:\n${missing.map((line) => `  ${line}`).join('\n')}`,
    );
  }

  return { source: sourceKey.issuer, target: targetKey.issuer };
}

// how the printed commands reach a host, name it in prose, and name it to `host trust`
interface HostNames {
  readonly impz: string;
  readonly label: string;
  readonly trustName: string;
}

// A host reached through the saved name's url keeps that name, and one with none gets a placeholder,
// as `host trust` needs a name for it.
function buildHostNames(flag: string | null, name: string | null): HostNames {
  const impz = flag === null ? 'impz' : `impz --host ${flag}`;

  if (name === null) {
    return { impz, label: 'this host', trustName: '<a name for this host>' };
  }

  return { impz, label: name, trustName: name };
}

async function requireSignedMoves(client: TrustClient, host: string): Promise<void> {
  try {
    await requireFeatures(client, { signedMoves: 'move an imp' });
  } catch (error) {
    if (error instanceof MissingFeatureError) {
      throw new UsageError(
        `${host} ${error.gap}: upgrade its impd before a move; nothing was changed`,
      );
    }

    throw error;
  }
}

// The commands that give `truster` the key of `trusted`. A host that trusts the issuer under
// another key must drop that trust first, as `host trust` refuses a second key for an issuer.
function describeMissingTrust(
  trust: TrustState,
  hostNames: Readonly<{ truster: HostNames; trusted: HostNames }>,
): string[] {
  const truster = hostNames.truster;
  const trusted = hostNames.trusted;
  const trustCommand = `${trusted.impz} host key | ${truster.impz} host trust ${trusted.trustName} --key -`;

  return match(trust)
    .with('trusted', () => [])
    .with('unknown', () => [trustCommand])
    .with('other-key', () => [
      `${truster.impz} host untrust <the name that ${truster.impz} host trusted lists for ${trusted.label}'s issuer>`,
      trustCommand,
    ])
    .exhaustive();
}
