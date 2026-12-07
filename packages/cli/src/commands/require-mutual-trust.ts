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
  readonly fromHost: string;
  readonly toHost: string;
}

export interface MoveIssuers {
  readonly source: string;
  readonly target: string;
}

// Reads both hosts' issuers, and refuses a move unless each host signs moves and trusts the other,
// before any call changes a host. The error names the commands that make the trust.
export async function requireMutualTrust(hosts: Readonly<MoveHosts>): Promise<MoveIssuers> {
  await requireSignedMoves(hosts.from, hosts.fromHost);
  await requireSignedMoves(hosts.to, hosts.toHost);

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
    ...describeMissingTrust(sourceTrusts.trust, { truster: hosts.fromHost, trusted: hosts.toHost }),
    ...describeMissingTrust(targetTrusts.trust, { truster: hosts.toHost, trusted: hosts.fromHost }),
  ];

  if (missing.length > 0) {
    throw new UsageError(
      `${hosts.fromHost} and ${hosts.toHost} must trust each other before a move; nothing was changed. Compare the thumbprints each command prints, then run:\n${missing.map((line) => `  ${line}`).join('\n')}`,
    );
  }

  return { source: sourceKey.issuer, target: targetKey.issuer };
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
  hostNames: Readonly<{ truster: string; trusted: string }>,
): string[] {
  const trustCommand = `impz --host ${hostNames.trusted} host key | impz --host ${hostNames.truster} host trust ${hostNames.trusted} --key -`;

  return match(trust)
    .with('trusted', () => [])
    .with('unknown', () => [trustCommand])
    .with('other-key', () => [
      `impz --host ${hostNames.truster} host untrust <the name that impz --host ${hostNames.truster} host trusted lists for ${hostNames.trusted}'s issuer>`,
      trustCommand,
    ])
    .exhaustive();
}
