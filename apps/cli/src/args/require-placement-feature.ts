import { requireFeatures } from '@impz/client';
import type { FeatureSource } from '@impz/client';

interface Placement {
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
}

// An older impd drops a project or labels unread, so the call would succeed without them. Refuses
// before the write when the call names either and the impd cannot read them.
export async function requirePlacementFeature(
  client: FeatureSource,
  placement: Readonly<Placement>,
  outcome: string,
): Promise<void> {
  if (placement.project === undefined && placement.labels === undefined) {
    return;
  }

  await requireFeatures(client, { projects: outcome });
}
