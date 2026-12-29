import { checkpointsCopyPart } from '../../platform/db/checkpoint-record';
import { grantsCopyPart } from '../../platform/db/create-checked-grant';
import { leasesCopyPart } from '../../platform/db/leases-copy-part';
import { pickCopyExposure } from '../../platform/db/pick-copy-exposure';
import { pickCopyPolicy } from '../../platform/db/read-egress-policy';
import { buildRefused } from '../tables/refused';
import { DefinitionSchema } from './definition-schema';
import type { CopyParts } from './types';

interface Common extends NonNullable<CopyParts['grants']> {
  readonly clonedDigest?: string | undefined;
  readonly memoryMib: number;
  readonly maxMemoryMib?: number | null | undefined;
}

interface Header {
  readonly version: 1 | 2;
  readonly imp: Common & {
    readonly isIdentityResetPending: boolean;
    readonly isDiskGrowPending: boolean;
    readonly cpu: { readonly limit: number | null; readonly weight: number };
    readonly coldBoots: readonly {
      readonly bootId: string;
      readonly at: string;
      readonly cause: string;
    }[];
    readonly egress: { readonly mode: string; readonly allow: readonly string[] };
    readonly leases?: readonly unknown[] | undefined;
  };
  readonly image: { readonly name: string; readonly digest: string };
  readonly checkpoints: readonly { readonly label: string | null }[];
}

interface StoredImp extends Common {
  readonly imageDigest: string;
  readonly absentImageName?: string | undefined;
  readonly identityResetPending: boolean;
  readonly isPublic: boolean;
  readonly networks: readonly string[];
  readonly egressPolicy: string;
  readonly egressAllow: readonly string[];
  readonly checkpoints: readonly { readonly id: string; readonly label: string | null }[];
}

export type LegacyCopy =
  | { readonly header: Header }
  | { readonly imp: StoredImp; readonly imageName: string };

export function toLegacyCopy(source: LegacyCopy) {
  const header = 'header' in source ? source.header : null;
  const imp = 'header' in source ? source.header.imp : source.imp;
  const path = header === null ? 'kept' : 'same';
  const leaseCount = header?.imp.leases?.length ?? 0;
  const leaseValue = leaseCount > 0 ? leaseCount : null;
  const leases = leasesCopyPart.pick(path, leaseValue);

  if (leases.kind === 'carry' || leases.kind === 'refuse') {
    return buildRefused('UNREADABLE_COPY', 'Legacy copies cannot restore leases.');
  }

  const definition = DefinitionSchema.safeParse({
    owner: null,
    project: null,
    labels: {},
    servicePorts: {},
    ...imp,
    maxMemoryMib: imp.maxMemoryMib ?? imp.memoryMib,
    ...('header' in source
      ? {
          imageName: source.header.image.name,
          imageDigest: imp.clonedDigest ?? source.header.image.digest,
          cpuLimit: source.header.imp.cpu.limit,
          cpuWeight: source.header.imp.cpu.weight,
          needsNewIdentity: source.header.imp.isIdentityResetPending,
          needsDiskGrow: source.header.imp.isDiskGrowPending,
          coldBoots: source.header.imp.coldBoots.map((boot) => ({
            bootID: boot.bootId,
            atMs: Date.parse(boot.at),
            cause: boot.cause,
          })),
        }
      : {
          imageName: source.imp.absentImageName ?? source.imageName,
          imageDigest: imp.clonedDigest ?? source.imp.imageDigest,
          needsNewIdentity: source.imp.identityResetPending,
          needsDiskGrow: false,
          isBackedUp: true,
          coldBoots: [],
        }),
  });

  const grants = grantsCopyPart.pick(path, {
    grants: imp.grants,
    filteredGrants: imp.filteredGrants,
    scopedGrants: imp.scopedGrants,
  }).value;

  const policy =
    'header' in source
      ? pickCopyPolicy(path, source.header.imp.egress)
      : pickCopyPolicy(path, {
          mode: source.imp.egressPolicy,
          allow: source.imp.egressAllow,
          networks: source.imp.networks,
        });

  const checkpoints = checkpointsCopyPart.pick(path, {
    pins: 0,
    list:
      'header' in source
        ? source.header.checkpoints.map((checkpoint) => ({ files: null, label: checkpoint.label }))
        : source.imp.checkpoints.map((checkpoint) => ({
            files: checkpoint.id,
            label: checkpoint.label,
          })),
  }).value;

  const exposure = pickCopyExposure(path, 'imp' in source && source.imp.isPublic);
  const left = exposure.left === null ? [] : [exposure.left];

  if (leases.kind === 'drop') {
    left.push({ what: leasesCopyPart.name, why: `${leaseCount} lease(s) stay on their host.` });
  }

  return {
    version: 1,
    path,
    definition: definition.data,
    parts: {
      ...(grants !== null && { grants }),
      ...(policy !== null && { 'network-policy': policy }),
      ...(checkpoints !== null && { checkpoints }),
      leases: 0,
    },
    left,
  };
}
