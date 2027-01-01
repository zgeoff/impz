import { DefinitionSchema } from './definition-schema';
import type { CopyParts, Left } from './types';

// an imp of a backup that an older release wrote
interface StoredImp extends NonNullable<CopyParts['grants']> {
  readonly imageDigest: string;
  readonly clonedDigest?: string | undefined;
  readonly absentImageName?: string | undefined;
  readonly memoryMib: number;
  readonly maxMemoryMib?: number | null | undefined;
  readonly identityResetPending: boolean;
  readonly isPublic: boolean;
  readonly networks: readonly string[];
  readonly egressPolicy: string;
  readonly egressAllow: readonly string[];
  readonly checkpoints: readonly { readonly id: string; readonly label: string | null }[];
}

export interface LegacyCopy {
  readonly imp: StoredImp;
  readonly imageName: string;
}

export function toLegacyCopy(source: LegacyCopy) {
  const imp = source.imp;

  const definition = DefinitionSchema.safeParse({
    owner: null,
    project: null,
    labels: {},
    servicePorts: {},
    ...imp,
    maxMemoryMib: imp.maxMemoryMib ?? imp.memoryMib,
    imageName: imp.absentImageName ?? source.imageName,
    imageDigest: imp.clonedDigest ?? imp.imageDigest,
    needsNewIdentity: imp.identityResetPending,
    needsDiskGrow: false,
    isBackedUp: true,
    coldBoots: [],
  });

  const left: Left[] = imp.isPublic
    ? [{ what: 'exposure', why: 'A restored imp starts private.' }]
    : [];

  return {
    version: 1,
    path: 'kept',
    definition: definition.data,
    parts: {
      grants: {
        grants: imp.grants,
        filteredGrants: imp.filteredGrants,
        scopedGrants: imp.scopedGrants,
      },
      'network-policy': {
        mode: imp.egressPolicy,
        allow: imp.egressAllow,
        networks: imp.networks,
      },
      checkpoints: {
        pins: 0,
        list: imp.checkpoints.map((checkpoint) => ({
          files: checkpoint.id,
          label: checkpoint.label,
        })),
      },
      leases: 0,
    },
    left,
  };
}
