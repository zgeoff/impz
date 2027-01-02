import { stat } from 'node:fs/promises';
import type { ImpTransaction } from '../../platform/db/open-database';
import { resolveMaxMemoryMib } from '../host-memory/elastic/resolve-max-memory-mib';
import { checkFreeHostLabel } from '../rows/check-free-host-label';
import type { ImpRecord } from '../rows/list-imps';
import type { ImpClaimColumns } from '../rows/to-imp-claim';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { checkFreeName } from './check-free-name';
import { checkGuestArch } from './check-guest-arch';
import { checkProjectImpName } from './check-project-imp-name';
import { createImpRecord } from './create-imp-record';
import { resolveDiskBytes } from './resolve-disk-bytes';
import type { CreateImpInput, NewImpDeps } from './types';

interface NewImpInput extends Omit<CreateImpInput, 'onInserted'> {
  readonly onInserted?: (trx: ImpTransaction, imp: ImpRecord) => Promise<Refused | null>;
}

interface PreparedImp {
  readonly id: string;
  readonly writeRecord: () => Promise<ImpRecord | Refused>;
}

// Refuses a create that can't work, before anything of the imp exists
export async function prepareNewImp(
  context: NewImpDeps,
  input: NewImpInput,
  claimColumns?: ImpClaimColumns,
): Promise<PreparedImp | Refused> {
  const image = input.image;
  const held = 'kind' in image ? null : image;
  const invalid = checkValidInput(context, input);

  if (invalid !== null) {
    return invalid;
  }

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

  if (isRefused(diskBytes)) {
    return diskBytes;
  }

  const memoryMib = input.memoryMib ?? context.config.defaultMemoryMib;
  const maxMemoryMib = resolveMaxMemoryMib(memoryMib, input.maxMemoryMib);

  if (isRefused(maxMemoryMib)) {
    return maxMemoryMib;
  }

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

    if (!isRefused(imp) && input.priorityName !== undefined) {
      context.priorityNames.set(id, input.priorityName);
    }

    return imp;
  };

  await (input.isRoomHeld === true ? undefined : context.diskBudget.requireRoom(0));

  return { id, writeRecord };
}

// Refuses a named imp that no create could make now, and changes nothing. The transaction that
// writes the imp's row checks the caller and the name again.
export async function checkCreatable(
  context: NewImpDeps,
  input: CreateImpInput & { readonly name: string },
): Promise<Refused | null> {
  const invalid = checkValidInput(context, input);

  if (invalid !== null) {
    return invalid;
  }

  const denied = await input.checkCreate?.(context.db);

  if (isRefused(denied)) {
    return denied;
  }

  return checkFreeHostLabel(context.db, {
    project: input.project ?? null,
    name: input.name,
    servicePorts: input.servicePorts ?? {},
  });
}

function checkValidInput(
  context: NewImpDeps,
  input: Omit<CreateImpInput, 'onInserted'>,
): Refused | null {
  const config = context.config;
  const image = input.image;
  const name = input.name;
  const project = input.project ?? null;

  return (
    (name === undefined ? null : checkProjectImpName(name, project)) ??
    checkFreeName(config.https, name, project, input.servicePorts) ??
    checkGuestArch(`image ${image.name}`, image.arch, config.guestArch) ??
    (input.policy === undefined ? null : context.egress.checkPolicy(input.policy))
  );
}
