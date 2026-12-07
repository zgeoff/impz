import { MissingFeatureError, requireFeatures } from '@impz/client';
import type { FeatureSource } from '@impz/client';
import { UsageError } from '../cli/usage-error';

// the part of an impd client that the trust check calls
interface TrustClient extends FeatureSource {
  readonly hosts: {
    readonly readKey: () => Promise<{ readonly issuer: string }>;
    readonly list: () => Promise<readonly { readonly issuer: string }[]>;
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
  const sourceTrusts = await hosts.from.hosts.list();
  const targetTrusts = await hosts.to.hosts.list();

  const missing: string[] = [];

  if (!sourceTrusts.some((trusted) => trusted.issuer === targetKey.issuer)) {
    missing.push(
      `impz --host ${hosts.toHost} host key | impz --host ${hosts.fromHost} host trust ${hosts.toHost} --key -`,
    );
  }

  if (!targetTrusts.some((trusted) => trusted.issuer === sourceKey.issuer)) {
    missing.push(
      `impz --host ${hosts.fromHost} host key | impz --host ${hosts.toHost} host trust ${hosts.fromHost} --key -`,
    );
  }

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
