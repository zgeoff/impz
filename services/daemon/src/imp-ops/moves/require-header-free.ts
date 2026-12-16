import { formatHostLabel, formatImpRef } from '@impz/api';
import type { Imps } from '../../imps/imps/imp-service';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpsByLabel } from '../../platform/db/read-imps-by-label';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { MoveHeader } from './move-header';
import { MoveHeaderRefusedError } from './move-header-refused-error';
import { requireTicketedName } from './require-ticketed-name';
import { requireTicketedProject } from './require-ticketed-project';

interface HeaderFreeDeps {
  readonly db: ImpDatabase;
  readonly imps: Pick<Imps, 'requireFreeName'>;
}

// Refuses a header whose imp is not the one that the ticket names, or whose name, host label or ID
// this host already uses. A stream and a set both check their header with it.
export async function requireHeaderFree(
  deps: HeaderFreeDeps,
  row: Pick<MoveTicketRow, 'name' | 'project'>,
  header: Readonly<MoveHeader>,
): Promise<void> {
  requireTicketedName(row.name, header.imp.name);
  requireTicketedProject(row.project, header.imp.project ?? null);

  try {
    deps.imps.requireFreeName(header.imp.name, header.imp.project ?? null);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'the imp name is taken';

    throw new MoveHeaderRefusedError('BAD_REQUEST', reason);
  }

  const incoming = {
    project: header.imp.project ?? null,
    name: header.imp.name,
  };

  const [holder] = await readImpsByLabel(deps.db, formatHostLabel(incoming));

  if (holder !== undefined) {
    throw new MoveHeaderRefusedError(
      'CONFLICT',
      `this host has imp ${formatImpRef(holder)}, which holds the host label of ${formatImpRef(incoming)}`,
    );
  }

  if ((await readImpById(deps.db, header.imp.id)) !== undefined) {
    throw new MoveHeaderRefusedError('CONFLICT', `this host has an imp with id ${header.imp.id}`);
  }
}
