import invariant from 'tiny-invariant';
import type { MoveHeader } from '../../features/moves/move-header';
import { parseSetHeader } from '../../features/moves/parse-set-header';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { MoveReceiveProgress } from './move-receive-progress';

// the header of the fetched set, which the check step has passed already
export function requireParsedHeader(
  progress: Readonly<MoveReceiveProgress>,
  row: Readonly<MoveTicketRow>,
): MoveHeader {
  const parsed = parseSetHeader(progress.annotations, row.warm !== null);

  invariant('header' in parsed, 'a checked set has a header');

  return parsed.header;
}
