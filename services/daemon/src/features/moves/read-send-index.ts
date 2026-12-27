import type { ImpQueries } from '../../platform/db/open-database';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import { OciIndexSchema } from './sets/oci-index-schema';
import { toSha256Digest } from './sets/to-sha256-digest';

export async function readSendIndex(db: ImpQueries, ticket: Readonly<SendTicketRecord>) {
  if (ticket.set_name !== `move/${ticket.id}`) {
    return null;
  }

  const stored = await db
    .selectFrom('set_indexes')
    .select(['index_json', 'digest', 'holder'])
    .where('name', '=', ticket.set_name)
    .executeTakeFirst();

  if (
    stored?.holder !== `set:${ticket.set_name}` ||
    stored.digest !== toSha256Digest(stored.index_json)
  ) {
    return null;
  }

  let raw: unknown;

  try {
    raw = JSON.parse(stored.index_json);
  } catch {
    return null;
  }

  const index = OciIndexSchema.safeParse(raw);

  return index.success
    ? { index: index.data, digest: stored.digest, text: stored.index_json }
    : null;
}
