import { ZodError } from 'zod';
import { listGrants } from '../../platform/db/create-checked-grant';
import { listScopedGrants } from '../../platform/db/list-scoped-grants';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { collectGrantLists } from '../../platform/secrets/collect-grant-lists';
import { canKeepMoveGrants } from './can-keep-move-grants';
import { parseSetHeader } from './parse-set-header';

export async function checkSendOffer(
  trx: ImpTransaction,
  ticket: Readonly<SendTicketRecord>,
  annotations: Readonly<Record<string, string>>,
): Promise<boolean> {
  try {
    const parsed = parseSetHeader(annotations, null);

    if ('refusal' in parsed || parsed.header.imp.id !== ticket.imp_id) {
      return false;
    }

    const grants = await listGrants(trx, ticket.imp_id);

    const apps = await trx
      .selectFrom('secrets')
      .select('name')
      .where('kind', '=', 'github-app')
      .execute();

    const current = collectGrantLists(grants, new Set(apps.map((app) => app.name)));

    const scoped = await listScopedGrants(trx, ticket.imp_id);

    return canKeepMoveGrants(parsed.header.imp, current, scoped);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) {
      return false;
    }

    throw error;
  }
}
