import { partFlagGaps } from '@impz/api';
import type { SystemFeaturesInfo, SystemInfo } from '@impz/api';
import { ORPCError } from '@orpc/client';
import { readErrorStatus } from '../connection/read-error-status';
import { UnknownProcedureError } from '../connection/unknown-procedure-error';
import type { CallOptions } from '../types';

export type ImpdFeatures = SystemFeaturesInfo['features'];

export type ImpdFeature = keyof ImpdFeatures;

const FEATURE_GAPS = {
  ...partFlagGaps,
  sessionOffsets: 'has no session offsets',
  leases: 'has no leases',
  grantableTokens: 'is older than 0.27.0',
  secretRebind: 'is older than 0.27.0',
  tokenUpdate: 'is older than 0.34.0',
  tokenImageAdd: 'has no token image adds',
  databaseCopy: 'is older than 0.30.0',
  imageOpStream: 'has no image add or build streams',
  imageBuilds: 'has no list of running image builds',
  execRequire: 'is older than 0.30.0',
  oauthGrants: 'has no oauth grants',
  secretFilesGc: 'has no gc of secret files',
  sessionLog: 'has no session logs',
  publicEgress: 'is older than 0.35.0',
  oauthSecrets: 'has no oauth secrets',
  secretUpstream: 'has no secret upstreams',
  secretPresets: 'has no static secrets or presets',
  backupOptOut: 'has no backup opt-out',
  brokerRefusals: 'has no audit of refused broker requests',
  grantFilters: 'has no grant filters',
  readOnlyFiles: 'has no read-only files',
  execDropSysAdmin: 'cannot drop CAP_SYS_ADMIN from a command',
  guestScratch: 'does not name the guest scratch folder',
  imagePins: 'has no image pins',
  imageAliases: 'has no image aliases',
  buildContextUpload: 'has no build context upload',
  destroyIdCheck: 'has no id check on destroy',
  eventCursor: 'has no event cursor',
  secretGenerations: 'has no secret generations',
  githubAppSecrets: 'has no github-app secrets',
  secretIdentity: 'has no identity issuer, or is older than identity tokens',
  tokenGrants: 'has no grants on tokens',
  hostTrust: 'has no host trust',
  signedMoves: 'signs no move request',
  moveSets: 'does not take moves over sets',
  projects: 'has no projects or labels on an imp',
  grantScopes: 'is older than 9.0.0',
  trustGrants: 'is older than 9.0.0',
  memoryForks: 'does not advertise memory forks',
} as const satisfies Record<ImpdFeature, string>;

export interface FeatureSource {
  readonly system: {
    readonly features: (input?: undefined, options?: CallOptions) => Promise<SystemFeaturesInfo>;
    readonly info: (input?: undefined, options?: CallOptions) => Promise<SystemInfo>;
  };
}

export type FeatureNeeds = Partial<Readonly<Record<ImpdFeature, string>>>;

export class MissingFeatureError extends Error {
  override name = 'MissingFeatureError';

  readonly feature: ImpdFeature;

  readonly gap: string;

  readonly outcome: string;

  constructor(feature: ImpdFeature, gap: string, outcome: string) {
    super(`this impd ${gap} and would ${outcome}; nothing was changed`);

    this.feature = feature;
    this.gap = gap;
    this.outcome = outcome;
  }
}

export async function requireFeatures(
  client: FeatureSource,
  needs: FeatureNeeds,
  options: CallOptions = {},
): Promise<void> {
  if (Object.keys(needs).length === 0) {
    return;
  }

  const features = await readFeatures(client, options);

  for (const [feature, outcome] of Object.entries(needs)) {
    if (isImpdFeature(feature) && outcome !== undefined && features[feature] !== true) {
      throw new MissingFeatureError(feature, FEATURE_GAPS[feature], outcome);
    }
  }
}

export async function readFeatures(
  client: FeatureSource,
  options: CallOptions = {},
): Promise<Partial<ImpdFeatures>> {
  try {
    // The client does not check answers, and one with no flags has none on.
    const answer: Partial<SystemFeaturesInfo> = await client.system.features(undefined, options);

    return answer.features ?? {};
  } catch (error) {
    if (!isMissingProcedure(error, readErrorStatus(error))) {
      throw error;
    }
  }

  // An impd without the features call carries the flags in its info, or none.
  const info = await client.system.info(undefined, options);

  return info.features ?? {};
}

export function collectMissingFeatures(
  info: Pick<SystemInfo, 'features'>,
  wanted: readonly ImpdFeature[],
): ImpdFeature[] {
  return wanted.filter((feature) => info.features?.[feature] !== true);
}

function isMissingProcedure(error: unknown, status: number | undefined): boolean {
  return error instanceof UnknownProcedureError || (error instanceof ORPCError && status === 404);
}

function isImpdFeature(key: string): key is ImpdFeature {
  return Object.hasOwn(FEATURE_GAPS, key);
}
