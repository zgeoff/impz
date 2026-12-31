import type { Tables } from '../../../core/tables/tables';
import type { Trx } from '../../../core/tables/types';
import type { Rows } from '../generated-tables';
import type { SendTicket } from './types';

export async function readSendTicket(
  tables: Tables<Rows>,
  id: string,
  trx?: Trx,
): Promise<SendTicket | null> {
  const [row] = await tables.select(trx).from('send_tickets').where('id', '=', id).list();

  return row ?? null;
}
