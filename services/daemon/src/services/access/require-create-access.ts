import type { FitInput } from '@impz/api';
import type { LiveCredential } from '../../api/types';
import type { ImpQueries } from '../../platform/db/open-database';
import { requireAllowed } from './principal/require-allowed';
import { requireNetworkScope } from './require-network-scope';
import { requireTemplateSource } from './require-template-source';
import type { CopiedImage } from './types';

interface CreateAccess {
  readonly input: Readonly<Pick<FitInput, 'name' | 'labels' | 'networks'>> & {
    readonly project?: string | null | undefined;
  };

  // null when the host has no such image, so there is no source imp to check
  readonly image: CopiedImage | null;
  readonly live: LiveCredential;
}

// Everything that a caller needs to be allowed to create this imp.
export async function requireCreateAccess(
  queries: ImpQueries,
  create: CreateAccess,
): Promise<void> {
  const input = create.input;

  requireAllowed(create.live, 'manage', {
    on: 'create',
    creates: {
      name: input.name ?? '',
      project: input.project ?? null,
      labels: input.labels ?? {},
    },
  });

  if (input.networks !== undefined) {
    requireNetworkScope(create.live.principal);
  }

  if (create.image !== null) {
    await requireTemplateSource(queries, { ...create.live, image: create.image });
  }
}
