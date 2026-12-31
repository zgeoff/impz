import { MoveIndexSchema } from './constants';
import type { MoveIndex, SendTicket } from './types';

export function readOfferedIndex(row: Pick<SendTicket, 'moveIndex'>): MoveIndex {
  return MoveIndexSchema.parse(JSON.parse(row.moveIndex ?? 'null'));
}
