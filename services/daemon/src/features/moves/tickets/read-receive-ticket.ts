import type { Tables } from '../../../core/tables/tables';
import type { Trx } from '../../../core/tables/types';
import type { Rows } from '../generated-tables';
import type { ReceiveTicket } from './types';

export async function readReceiveTicket(
  tables: Tables<Rows>,
  id: string,
  trx?: Trx,
): Promise<ReceiveTicket | null> {
  const [row] = await tables.select(trx).from('receive_tickets').where('id', '=', id).list();

  return row ?? null;
}
