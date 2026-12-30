import { stat } from 'node:fs/promises';
import type { EgressPolicy, PrincipalId } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import { buildImpClashError } from '../../core/create/build-imp-clash-error';
import { requireFreeName } from '../../core/create/require-free-name';
import { requireProjectImpName } from '../../core/create/require-project-imp-name';
import { resolveDiskBytes } from '../../core/create/resolve-disk-bytes';
import type { HeldRecord } from '../../core/turns/types';
import type { Claim } from '../../core/write-imp/claim';
import { requireGuestArch } from '../../platform/arch/require-guest-arch';
import type { Principal } from '../../platform/caller/types';
import type { ImageRecord } from '../../platform/db/create-image';
import type { AbsentImage } from '../../platform/db/image-record';
import { ImpClashError } from '../../platform/db/imp-clash-error';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { requireFreeHostLabel } from '../../platform/db/require-free-host-label';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import type { ImpClaimColumns } from '../../platform/db/to-imp-claim';
import type { LiveCredential } from '../../platform/db/types';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { resolveMaxMemoryMib } from '../../vm/runtime';
import { createImpRecord, requireCreateCaller } from './create-imp-record';
import type { ImpContext } from './imp-context';

export interface CreateImpInput {
  readonly claim?: Claim;
  readonly name?: string | undefined;

  // an absent image only with a whole disk from elsewhere: `diskFiles` or `prepareDisk`
  readonly image: ImageRecord | AbsentImage;

  // the saved files that the disk is copied from, when they are not the image's own; the imp holds
  // them from its first moment
  readonly diskFiles?: { readonly id: string; readonly diskBytes: number };
  readonly vcpus?: number | undefined;
  readonly memoryMib?: number | undefined;

  readonly maxMemoryMib?: number | undefined;
  readonly httpPort?: number | undefined;
  readonly policy?: EgressPolicy | undefined;
  readonly cpuLimit?: number | null | undefined;
  readonly cpuWeight?: number | undefined;

  readonly networkIds?: readonly string[] | undefined;

  readonly diskMib?: number | undefined;

  readonly prepareDisk?: (impId: string) => Promise<void>;
  readonly isRoomHeld?: boolean;

  // Makes the imp from a running imp's memory and disk instead of a disk copy and a boot, under the
  // new imp's lock. The imp ends asleep, or the call removes it again.
  readonly memoryFork?: (imp: HeldRecord) => Promise<void>;

  readonly imageDigest?: string;

  // the image of an imp that brings its own disk, when its files are still here
  readonly imageArtifactId?: string | null;

  // more artifacts the imp holds from its first moment, such as the disk that a move brought
  readonly holdArtifactIds?: readonly string[];

  readonly start?: boolean;

  readonly isIdentityResetPending?: boolean;

  readonly isBackedUp?: boolean | undefined;

  readonly id?: string;
  readonly slot?: number;
  readonly isDiskGrowPending?: boolean;

  readonly priorityName?: string;

  readonly owner?: PrincipalId | null;

  // the principal behind a call that makes the imp; the transaction that writes the imp's row
  // checks its credential first
  readonly caller?: Readonly<Principal>;

  // checks whether the source of a copied imp is still what the copy was made of, and whether the
  // caller can still copy it, before the check of the new imp; no credential for impd itself
  readonly checkCopySource?: (
    queries: ImpQueries,
    live: LiveCredential | undefined,
  ) => Promise<void>;
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;

  // the ports of the services that a copied disk brings, each with an address of its own
  readonly servicePorts?: ServicePorts | undefined;

  // decides again, in that transaction, whether the caller may use what the imp is made from
  readonly checkSources?: (queries: ImpQueries, live: LiveCredential) => Promise<void>;

  // runs last in the transaction that writes the imp's row, so what it writes commits with the row
  readonly onInserted?: (trx: ImpTransaction, imp: ImpRecord) => Promise<void>;
}

interface PreparedImp {
  readonly id: string;

  // the image that the disk is cloned from, null for an imp that brings its own disk
  readonly image: ImageRecord | null;
  readonly diskBytes: number | undefined;
  readonly writeRecord: () => Promise<ImpRecord>;
}

// Refuses a create that can't work, before anything of the imp exists
export async function prepareNewImp(
  context: ImpContext,
  input: CreateImpInput,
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

  // A template's disk holds its source's machine-id and SSH host keys.
  const isIdentityResetPending =
    input.isIdentityResetPending ?? (held?.source === 'imp' && input.prepareDisk === undefined);

  const writeRecord = async () => {
    const imp = await createImpRecord(
      context,
      id,
      {
        ...input,
        ...(claimColumns !== undefined && { claimColumns }),
        ...(input.diskFiles !== undefined && { holdArtifactIds: [input.diskFiles.id] }),
        memoryMib,
        maxMemoryMib,
        diskBytes,
        isIdentityResetPending,
        requiresImageName: input.prepareDisk === undefined && input.memoryFork === undefined,
      },
      image,
    );

    if (input.priorityName !== undefined) {
      context.priorityNames.set(id, input.priorityName);
    }

    return imp;
  };

  // A release that a failed drain left unfinished holds the slot. Finish it through the
  // release path, so the drains run before the slot is reused; a failure refuses the create.
  if (input.slot !== undefined) {
    const retiring = await context.guestNetwork.listRetiringLeases();

    const unfinished = retiring.find((lease) => lease.slot === input.slot);

    if (unfinished !== undefined) {
      await context.guestNetwork.releaseSlot(unfinished);
    }
  }

  await (input.isRoomHeld === true ? undefined : context.diskBudget.requireRoom(0));

  return { id, image: held, diskBytes, writeRecord };
}

// Refuses a named imp that no create could make now, and changes nothing. The transaction that
// writes the imp's row checks the caller and the name again.
export async function requireCreatable(
  context: ImpContext,
  input: CreateImpInput & { readonly name: string },
): Promise<void> {
  requireValidInput(context, input);

  await requireCreateCaller(context, context.db, input);

  const project = input.project ?? null;
  const claim = { project, name: input.name, servicePorts: input.servicePorts ?? {} };

  const checked = await toSettledResult(requireFreeHostLabel(context.db, claim));

  if (checked.status === 'rejected') {
    throw checked.reason instanceof ImpClashError
      ? buildImpClashError(checked.reason, project, input.name)
      : checked.reason;
  }
}

function requireValidInput(context: ImpContext, input: CreateImpInput): void {
  if (input.name !== undefined) {
    requireProjectImpName(input.name, input.project ?? null);
  }

  requireFreeName(context.config.https, input.name, input.project ?? null, input.servicePorts);
  requireGuestArch(`image ${input.image.name}`, input.image.arch, context.config.guestArch);

  if (input.policy !== undefined) {
    context.egress.requirePolicy(input.policy);
  }
}
