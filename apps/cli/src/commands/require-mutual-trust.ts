import { MissingFeatureError, requireFeatures } from '@impz/client';
import type { FeatureSource } from '@impz/client';
import { match } from 'ts-pattern';
import { UsageError } from '../cli/usage-error';
import { buildTrustCommands } from './build-trust-commands';
import type { TrustCommands } from './build-trust-commands';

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

  // the `--host` value typed on this command line; null when none was typed
  readonly typedHost: string | null;

  // the saved host the CLI resolved the source to; null when it reached it with no saved name,
  // through IMP_URL or the default URL
  readonly fromHost: string | null;
  readonly toHost: string;
}

export interface MoveIssuers {
  readonly source: string;
  readonly target: string;
}

// Reads both hosts' issuers, and refuses a move unless each host signs moves and trusts the other,
// before any call changes a host. The error names the commands that make the trust.
export async function requireMutualTrust(hosts: Readonly<MoveHosts>): Promise<MoveIssuers> {
  const sourceLabel = hosts.fromHost ?? 'this host';

  await requireSignedMoves(hosts.from, sourceLabel);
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

  const commands = buildTrustCommands({
    typedHost: hosts.typedHost,
    sourceName: hosts.fromHost,
    targetName: hosts.toHost,
  });

  const missing = [
    ...pickTrustSteps(sourceTrusts.trust, commands.source),
    ...pickTrustSteps(targetTrusts.trust, commands.target),
  ];

  if (missing.length > 0) {
    throw new UsageError(
      `${sourceLabel} and ${hosts.toHost} must trust each other before a move; nothing was changed. Compare the thumbprints each command prints, then run:\n${missing.map((line) => `  ${line}`).join('\n')}`,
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

// A host that trusts the issuer under another key must drop that trust first, as `host trust`
// refuses a second key for an issuer.
function pickTrustSteps(trust: TrustState, steps: TrustCommands['source']): string[] {
  return match(trust)
    .with('trusted', () => [])
    .with('unknown', () => [steps.trust])
    .with('other-key', () => [steps.untrust, steps.trust])
    .exhaustive();
}
