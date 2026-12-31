import invariant from 'tiny-invariant';
import type { EventPosition } from '../../core/events/events';
import { isRefused } from '../../core/tables/refused';
import type { ExportedLog } from './types';

export async function readLogEnd(events: Pick<ExportedLog, 'read'>): Promise<EventPosition> {
  const page = await events.read(null, 0);

  invariant(!isRefused(page), 'the end of the log is always there to read');

  return page.next;
}
