import type { EgressPolicy } from '@impz/api';
import invariant from 'tiny-invariant';
import { buildCopyInput } from '../../core/definition/build-copy-input';
import { exportTwin } from '../../core/definition/export-twin';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { readImageArtifact } from '../../platform/db/create-image';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import type { LiveCredential } from '../../platform/db/types';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { requireSameCopySource } from './require-same-copy-source';
import type { ForkRequest } from './types';

export interface ForkInputDeps {
  readonly db: ImpDatabase;

  // what the source may reach, which its fork may reach too
  readonly readPolicy: (
    id: string,
  ) => Promise<(EgressPolicy & { readonly networks: readonly string[] }) | null>;
}

// What a create needs to make a fork of the source as it is now, all but the fork's disk
export async function resolveForkInput(
  deps: ForkInputDeps,
  request: Readonly<ForkRequest>,
  source: ImpRecord,
  servicePorts: ServicePorts,
) {
  const db = deps.db;
  const copyGrants = request.copyGrants;
  const target = request.source;

  const policy = await deps.readPolicy(source.id);

  invariant(policy, 'a fork brings the policy of its source');

  const copy = exportTwin({ ...source, servicePorts }, policy);
  const definition = copy.definition;

  const image =
    source.imageArtifactId === null
      ? undefined
      : await readImageArtifact(db, source.imageArtifactId);

  const input = {
    ...buildCopyInput({
      path: 'twin',
      copy,
      given: {
        name: request.name,
        owner: request.owner ?? null,
        project: request.project === undefined ? definition.project : request.project,
        labels: request.labels ?? definition.labels,
      },
    }),
    name: request.name,
    image: {
      kind: 'absent' as const,
      name: definition.imageName,
      digest: definition.imageDigest,
      arch: image?.arch ?? readHostGuestArch(),
    },
    imageArtifactId: source.imageArtifactId,
    policy: copy.parts['network-policy'],
    checkCopySource: async (queries: ImpQueries, live: LiveCredential | undefined) => {
      const current = await readImpById(queries, source.id);

      requireSameCopySource(target, current, source, live);
    },
    ...(target.caller !== undefined && { caller: target.caller }),
    ...(copyGrants !== undefined && {
      onInserted: (trx: ImpTransaction, fork: ImpRecord) => copyGrants(trx, source, fork),
    }),
  };

  return { copy, input };
}
