import { ColdBootCauseSchema, formatImpRef } from '@impz/api';
import invariant from 'tiny-invariant';
import { exportImp } from '../../core/definition/export-imp';
import { toCopyFields } from '../../core/definition/to-copy-fields';
import { toImpDefinition } from '../../core/definition/to-imp-definition';
import type { MoveHeader } from '../../features/moves/move-header';
import { readScopedGrants } from '../../features/moves/read-scoped-grants';
import type { EgressService } from '../../network/egress/egress-service';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { listMoveCheckpoints } from '../../platform/db/checkpoint-record';
import { grantsCopyPart, listSecretRows } from '../../platform/db/create-checked-grant';
import { readImageArtifact } from '../../platform/db/create-image';
import { listColdBoots } from '../../platform/db/list-cold-boots';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { pickCopyPolicy } from '../../platform/db/read-egress-policy';
import { collectGrantLists } from '../../platform/secrets/collect-grant-lists';
import type { ImpGrants } from '../imp-grants';

export interface MoveHeaderDeps {
  readonly db: ImpDatabase;
  readonly grants: Pick<ImpGrants, 'listGrantDetails'>;
  readonly egress: Pick<EgressService, 'readPolicy'>;
}

// What differs between the header of a stream and the header of a set
export interface MoveHeaderParts {
  readonly isImageIncluded: boolean;
  readonly streams: MoveHeader['streams'];
  readonly warm: MoveHeader['warm'];
  readonly version: MoveHeader['version'];

  // `listed` for a stream, which sends every checkpoint the imp has now; a set names the ones its
  // history carries, oldest first, as its seal read them
  readonly checkpoints: 'listed' | MoveHeader['checkpoints'];

  // undefined leaves the leases out of the header
  readonly leases: MoveHeader['imp']['leases'];

  // true for a set, whose receiver reads only the image's name, digest and architecture, so an imp
  // that holds no image here still moves
  readonly isImageOptional: boolean;
}

// The header of a move, the one record of the imp that the receiver checks and creates it from: a
// stream sends it first, and a set carries it in its index.
export async function readMoveHeader(
  deps: MoveHeaderDeps,
  imp: ImpRecord,
  parts: Readonly<MoveHeaderParts>,
): Promise<MoveHeader> {
  const boots = await listColdBoots(deps.db, imp.id);

  const source = toImpDefinition(
    imp,
    boots.map((boot) => ({
      bootID: boot.bootId,
      cause: boot.cause,
      atMs: Date.parse(boot.at),
    })),
  );

  const image = await readHeaderImage(deps.db, imp, source.imageName, parts);

  const listed = parts.checkpoints === 'listed' ? await listMoveCheckpoints(deps.db, imp.id) : [];
  const checkpoints = parts.checkpoints === 'listed' ? listed.toReversed() : parts.checkpoints;

  const egress = await deps.egress.readPolicy({ kind: 'resolved', imp });
  const listedGrants = await deps.grants.listGrantDetails({ kind: 'resolved', imp });
  const secrets = await listSecretRows(deps.db);

  // The two reads aren't one snapshot, so a secret deleted between them would leave a grant whose
  // kind is unknown. The move drops that grant, so a same-named secret of another kind can't take it.
  const knownSecrets = new Set(secrets.map((secret) => secret.name));

  const grants = listedGrants.filter((grant) => knownSecrets.has(grant.secret));

  const githubAppSecrets = new Set(
    secrets.filter((secret) => secret.kind === 'github-app').map((secret) => secret.name),
  );

  const scopedGrants = await readScopedGrants(deps.db, imp.id);

  const rights = grantsCopyPart.pick('same', {
    ...collectGrantLists(grants, githubAppSecrets),
    scopedGrants,
  }).value;

  const carriedPolicy = pickCopyPolicy('same', egress);

  invariant(rights !== null && carriedPolicy !== null);

  const copy = exportImp('same', source, {
    grants: rights,
    'network-policy': carriedPolicy,
  });

  const definition = copy.definition;
  const policy = copy.parts['network-policy'];

  return {
    version: parts.version,
    imp: {
      id: imp.id,
      ...toCopyFields(definition),
      cpu: { limit: definition.cpuLimit, weight: definition.cpuWeight },
      egress: { mode: policy.mode, allow: [...policy.allow] },
      ...copy.parts.grants,
      grantsScoped: true,
      isIdentityResetPending: definition.needsNewIdentity,
      isDiskGrowPending: definition.needsDiskGrow,
      isBackedUp: definition.isBackedUp,
      coldBoots: definition.coldBoots.map((boot) => ({
        bootId: boot.bootID,
        cause: ColdBootCauseSchema.parse(boot.cause),
        at: new Date(boot.atMs).toISOString(),
      })),
      ...(parts.leases !== undefined && { leases: parts.leases }),
    },
    image,
    checkpoints: checkpoints.map((checkpoint) => ({
      label: checkpoint.label,
      createdAt: checkpoint.createdAt,
      identity: checkpoint.identity,
      diskBytes: checkpoint.diskBytes,
    })),
    streams: parts.streams,
    warm: parts.warm,
  };
}

// An imp that a set brought to a host that lacked its image holds no image here, and names the
// image only by its name and digest; its architecture is this host's.
async function readHeaderImage(
  db: ImpDatabase,
  imp: ImpRecord,
  imageName: string,
  parts: Readonly<MoveHeaderParts>,
): Promise<MoveHeader['image']> {
  const image =
    imp.imageArtifactId === null ? undefined : await readImageArtifact(db, imp.imageArtifactId);

  if (image !== undefined) {
    return {
      name: imageName,
      ref: image.ref,
      digest: image.digest,
      receivedDigest: image.receivedDigest,
      sizeBytes: image.sizeBytes,
      source: image.source,
      sourceImp: image.sourceImpID,
      arch: image.arch,
      isIncluded: parts.isImageIncluded,
    };
  }

  if (!parts.isImageOptional) {
    throw new Error(`${formatImpRef(imp)} has no image row`);
  }

  return {
    name: imageName,
    ref: imageName,
    digest: imp.imageDigest,
    receivedDigest: null,
    sizeBytes: 0,
    source: 'oci',
    sourceImp: null,
    arch: readHostGuestArch(),
    isIncluded: false,
  };
}
