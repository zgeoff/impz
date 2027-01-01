import type { FitInput } from '@impz/api';
import type { LiveCredential } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import { checkNetworkScope } from './check-network-scope';
import { checkTemplateSource } from './check-template-source';
import { checkAllowed } from './principal/check-allowed';
import type { CopiedImage, ReadSourceImp } from './types';

interface CreateAccess {
  readonly input: Readonly<Pick<FitInput, 'name' | 'labels' | 'networks'>> & {
    readonly project?: string | null | undefined;
  };

  // null when the host has no such image, so there is no source imp to check
  readonly image: CopiedImage | null;
  readonly live: LiveCredential;
}

// Everything that a caller needs to be allowed to create this imp.
export async function checkCreateAccess(
  readSourceImp: ReadSourceImp,
  create: CreateAccess,
): Promise<Refused | null> {
  const input = create.input;

  const denied = checkAllowed(create.live, 'manage', {
    on: 'create',
    creates: {
      name: input.name ?? '',
      project: input.project ?? null,
      labels: input.labels ?? {},
    },
  });

  if (denied !== null) {
    return denied;
  }

  const offNetwork = input.networks === undefined ? null : checkNetworkScope(create.live.principal);

  if (offNetwork !== null || create.image === null) {
    return offNetwork;
  }

  const hidden = await checkTemplateSource(readSourceImp, { ...create.live, image: create.image });

  return hidden;
}
