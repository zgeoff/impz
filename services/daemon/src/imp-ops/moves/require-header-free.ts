import { formatImpRef } from '@impz/api';
import type { MoveHeader } from '../../features/moves/move-header';
import type { Imps } from '../../imps/imps/imp-service';
import { formatAddressRefusal } from '../../platform/db/find-address-refusal';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readAddressRefusal } from '../../platform/db/read-address-refusal';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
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
    deps.imps.requireFreeName(header.imp.name, header.imp.project ?? null, header.imp.servicePorts);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'the imp name is taken';

    throw new MoveHeaderRefusedError('BAD_REQUEST', reason);
  }

  const incoming = {
    project: header.imp.project ?? null,
    name: header.imp.name,
    servicePorts: header.imp.servicePorts ?? {},
  };

  const refusal = await readAddressRefusal(deps.db, incoming);

  if (refusal !== null) {
    const isBetweenImps =
      refusal.kind === 'taken' && refusal.service === null && refusal.holderService === null;

    const reason = isBetweenImps
      ? `this host has imp ${formatImpRef(refusal.holder)}, which holds the host label of ${formatImpRef(incoming)}`
      : formatAddressRefusal(incoming, refusal);

    const code = refusal.kind === 'taken' ? 'CONFLICT' : 'BAD_REQUEST';

    throw new MoveHeaderRefusedError(code, reason);
  }

  if ((await readImpById(deps.db, header.imp.id)) !== undefined) {
    throw new MoveHeaderRefusedError('CONFLICT', `this host has an imp with id ${header.imp.id}`);
  }
}
