import type { ArtifactArrivals } from '../../platform/db/db';
import type { ImpQueries } from '../../platform/db/open-database';
import { isArrivalKeyPair } from '../drivers/disk/build-arrival-keys';
import { CAPTURE_KIND } from './create-capture-operation';

export async function probeCaptureArrival(
  db: ImpQueries,
  arrival: Readonly<ArtifactArrivals>,
): Promise<boolean> {
  if (!isArrivalKeyPair(arrival.stage_key, arrival.storage_key)) {
    return false;
  }

  const operation = await db
    .selectFrom('operations')
    .select('id')
    .where('id', '=', arrival.stage_key.slice('new-'.length))
    .where('kind', '=', CAPTURE_KIND)
    .where('state', 'in', ['queued', 'running'])
    .where((eb) => eb(eb.fn<string>('json_extract', ['params', eb.val('$.id')]), '=', arrival.id))
    .executeTakeFirst();

  return operation !== undefined;
}
