import { stat } from 'node:fs/promises';
import { toSettledResult } from '@zgeoff/std';
import { requireGuestArch } from '../../platform/arch/require-guest-arch';
import type { ImpTransaction } from '../../platform/db/open-database';
import { resolveMaxMemoryMib } from '../host-memory/elastic/resolve-max-memory-mib';
import { ImpClashError } from '../rows/imp-clash-error';
import type { ImpRecord } from '../rows/list-imps';
import { requireFreeHostLabel } from '../rows/require-free-host-label';
import type { ImpClaimColumns } from '../rows/to-imp-claim';
import { buildImpClashError } from './build-imp-clash-error';
import { createImpRecord } from './create-imp-record';
import { requireFreeName } from './require-free-name';
import { requireProjectImpName } from './require-project-imp-name';
import { resolveDiskBytes } from './resolve-disk-bytes';
import type { CreateImpInput, NewImpDeps } from './types';

interface NewImpInput extends Omit<CreateImpInput, 'onInserted'> {
  readonly onInserted?: (trx: ImpTransaction, imp: ImpRecord) => Promise<void>;
}

interface PreparedImp {
  readonly id: string;
  readonly writeRecord: () => Promise<ImpRecord>;
}

// Refuses a create that can't work, before anything of the imp exists
export async function prepareNewImp(
  context: NewImpDeps,
  input: NewImpInput,
  claimColumns?: ImpClaimColumns,
): Promise<PreparedImp> {
  const image = input.image;
  const held = 'kind' in image ? null : image;

  requireValidInput(context, input);

  const diskBytes = await resolveDiskBytes(
    {
      defaultDiskBytes: context.config.defaultDiskBytes,
      readImageDiskBytes: async (storageKey) => {
        const path = await context.storage.openPart(storageKey, 'disk');
        const disk = await stat(path);

        return disk.size;
      },
    },
    input,
    held,
  );

  const memoryMib = input.memoryMib ?? context.config.defaultMemoryMib;
  const maxMemoryMib = resolveMaxMemoryMib(memoryMib, input.maxMemoryMib);
  const id = input.id ?? Bun.randomUUIDv7();

  // An image's disk can hold a machine-id and SSH host keys, which each imp made from it would share.
  const isIdentityResetPending = input.isIdentityResetPending ?? true;

  const writeRecord = async () => {
    const imp = await createImpRecord(
      context,
      id,
      {
        ...input,
        ...(claimColumns !== undefined && { claimColumns }),
        memoryMib,
        maxMemoryMib,
        diskBytes,
        isIdentityResetPending,
      },
      image,
    );

    if (input.priorityName !== undefined) {
      context.priorityNames.set(id, input.priorityName);
    }

    return imp;
  };

  await (input.isRoomHeld === true ? undefined : context.diskBudget.requireRoom(0));

  return { id, writeRecord };
}

// Refuses a named imp that no create could make now, and changes nothing. The transaction that
// writes the imp's row checks the caller and the name again.
export async function requireCreatable(
  context: NewImpDeps,
  input: CreateImpInput & { readonly name: string },
): Promise<void> {
  requireValidInput(context, input);

  await input.checkCreate?.(context.db);

  const project = input.project ?? null;
  const claim = { project, name: input.name, servicePorts: input.servicePorts ?? {} };

  const checked = await toSettledResult(requireFreeHostLabel(context.db, claim));

  if (checked.status === 'rejected') {
    throw checked.reason instanceof ImpClashError
      ? buildImpClashError(checked.reason, project, input.name)
      : checked.reason;
  }
}

function requireValidInput(context: NewImpDeps, input: Omit<CreateImpInput, 'onInserted'>): void {
  if (input.name !== undefined) {
    requireProjectImpName(input.name, input.project ?? null);
  }

  requireFreeName(context.config.https, input.name, input.project ?? null, input.servicePorts);
  requireGuestArch(`image ${input.image.name}`, input.image.arch, context.config.guestArch);

  if (input.policy !== undefined) {
    context.egress.requirePolicy(input.policy);
  }
}
