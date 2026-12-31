import type { EgressPolicy, PrincipalId } from '@impz/api';
import { buildImpClashError } from '../../core/create/build-imp-clash-error';
import { resolveCpuSettings } from '../../core/create/resolve-cpu-settings';
import { countSlots } from '../../host-net/net/derive-slot-address';
import type { Principal } from '../../platform/caller/types';
import { buildImpDiskHolder } from '../../platform/db/build-imp-disk-holder';
import { readImageByName, updateImageUse } from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/create-image';
import type { AbsentImage } from '../../platform/db/image-record';
import { ImpClashError } from '../../platform/db/imp-clash-error';
import { createImpInFreeSlot } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import type { GuestLink } from '../../platform/db/slot-lease';
import type { ImpClaimColumns } from '../../platform/db/to-imp-claim';
import type { LiveCredential } from '../../platform/db/types';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeGuestLink } from '../../platform/db/write-guest-link';
import { ImpdError } from '../../platform/errors/impd-error';
import { requireAllowed } from '../../services/access/principal/require-allowed';
import { buildSleepTag } from '../../vm/sleep/build-sleep-tag';
import type { Hold } from '../../vm/storage/artifacts/types';
import type { ImpClock, ImpDisk, ImpHost, ImpVms } from './imp-context';
import { resolveImpName } from './resolve-imp-name';

const CREATE_TRIES = 3;

interface NewImpInput {
  readonly claimColumns?: ImpClaimColumns;
  readonly name?: string | undefined;
  readonly imageDigest?: string | undefined;

  // the artifact the imp's disk is cloned from; the image's own when left out, none when null
  readonly imageArtifactId?: string | null | undefined;
  readonly requiresImageName: boolean;
  readonly holdArtifactIds?: readonly string[] | undefined;
  readonly vcpus?: number | undefined;
  readonly memoryMib?: number | undefined;
  readonly maxMemoryMib?: number | undefined;
  readonly httpPort?: number | undefined;
  readonly diskBytes?: number | undefined;
  readonly policy?: EgressPolicy | undefined;
  readonly cpuLimit?: number | null | undefined;
  readonly cpuWeight?: number | undefined;
  readonly isIdentityResetPending?: boolean;

  readonly isDiskGrowPending?: boolean;
  readonly memoryFiles?: { readonly id: string; readonly link: GuestLink };
  readonly isBackedUp?: boolean | undefined;
  readonly networkIds?: readonly string[] | undefined;

  readonly owner?: PrincipalId | null | undefined;
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  readonly servicePorts?: ServicePorts | undefined;

  readonly slot?: number | undefined;

  // The principal behind the create. The transaction that writes the row checks its credential
  // first and decides the create again on the principal as its token's row holds it.
  readonly caller?: Readonly<Principal> | undefined;

  readonly checkCopySource?:
    | ((queries: ImpQueries, live: LiveCredential | undefined) => Promise<void>)
    | undefined;

  readonly checkSources?:
    | ((queries: ImpQueries, live: LiveCredential) => Promise<void>)
    | undefined;

  readonly onInserted?: ((trx: ImpTransaction, imp: ImpRecord) => Promise<void>) | undefined;
}

// Whether the caller, as its credential's rows hold it now, may make this imp from its sources
export async function requireCreateCaller(
  context: Pick<ImpHost & ImpClock, 'requireLiveCredential' | 'now'>,
  queries: ImpQueries,
  input: Readonly<
    Pick<NewImpInput, 'caller' | 'name' | 'project' | 'labels' | 'checkCopySource' | 'checkSources'>
  >,
): Promise<void> {
  const live =
    input.caller === undefined
      ? undefined
      : await context.requireLiveCredential(queries, input.caller, context.now());

  await input.checkCopySource?.(queries, live);

  // the target of the access check: a create that names no imp is the empty name
  requireAllowed(live, 'manage', {
    on: 'create',
    creates: {
      name: input.name ?? '',
      project: input.project ?? null,
      labels: input.labels ?? {},
    },
  });

  if (live !== undefined) {
    await input.checkSources?.(queries, live);
  }
}

export async function createImpRecord(
  context: ImpHost & ImpClock & ImpVms & Pick<ImpDisk, 'artifacts'>,
  id: string,
  input: NewImpInput,
  image: ImageRecord | AbsentImage,
): Promise<ImpRecord> {
  const cpu = resolveCpuSettings(input, null, context.host.hostCpus);

  const name = await resolveImpName(context, input.name, {
    project: input.project ?? null,
    servicePorts: input.servicePorts,
  });

  // an absent image has no artifact to hold, and no use to record
  const imageIds = 'kind' in image ? [] : [image.id];

  const artifactId =
    input.imageArtifactId === undefined ? (imageIds[0] ?? null) : input.imageArtifactId;

  const createRecord = () =>
    createImpInFreeSlot(
      context.db,
      {
        id,
        name,
        imageName: image.name,
        imageArtifactId: artifactId,
        imageDigest: input.imageDigest ?? image.digest,
        vcpus: input.vcpus ?? context.config.defaultVcpus,
        memoryMib: input.memoryMib ?? context.config.defaultMemoryMib,
        ...(input.maxMemoryMib !== undefined && { maxMemoryMib: input.maxMemoryMib }),
        ...(input.httpPort !== undefined && { httpPort: input.httpPort }),
        ...(input.policy !== undefined && { egress: input.policy }),
        ...(input.networkIds !== undefined && { networkIds: input.networkIds }),
        ...(input.diskBytes !== undefined && { diskBytes: input.diskBytes }),
        ...(input.claimColumns !== undefined && { claimColumns: input.claimColumns }),
        ...(input.owner !== undefined && { owner: input.owner }),
        ...(input.project !== undefined && { project: input.project }),
        ...(input.labels !== undefined && { labels: input.labels }),
        ...(input.servicePorts !== undefined && { servicePorts: input.servicePorts }),
        cpu,
        ...(input.isIdentityResetPending === true && { isIdentityResetPending: true }),

        // no boot fits the filesystem, so the row keeps what the first wake has to do
        ...(input.memoryFiles !== undefined &&
          input.isDiskGrowPending === true && { isDiskGrowPending: true }),
        ...(input.isBackedUp === false && { isBackedUp: false }),
      },
      {
        count: countSlots(context.config.subnet),
        findIp: (slot) => context.findAddress(slot).guestIp,
        slot: input.slot,
        ownTicketId: pickArrivalTicket(input.claimColumns),
        now: context.now,
        check: (trx) => requireCreateCaller(context, trx, input),

        // The hold and the image's use commit with the row, after the caller's check, so the
        // artifact cannot go between the two, and a refused create leaves the image's use as it was.
        onInserted: async (trx, created) => {
          if (input.requiresImageName && 'id' in image) {
            const named = await readImageByName(trx, image.name);

            if (named?.id !== image.id) {
              throw buildGoneImageError(image.name, 'name changed');
            }
          }

          await updateImageUse(trx, 'id', imageIds, context.now());

          const hold = async (heldId: string, by: Hold): Promise<void> => {
            const held = await context.artifacts.holdArtifact(heldId, by, trx);

            if (held.kind === 'refused') {
              throw new Error(`imp ${created.name} cannot hold ${heldId}: ${held.refusal.code}`);
            }
          };

          if (artifactId !== null) {
            const held = await context.artifacts.holdArtifact(
              artifactId,
              { holder: `imp:${created.id}` },
              trx,
            );

            // The image is read before this transaction and its use recorded only here, so an
            // eviction can remove it in between; the caller can retry, as with any missing image.
            if (held.kind === 'refused') {
              throw buildGoneImageError(image.name, held.refusal.code);
            }
          }

          for (const diskArtifactId of input.holdArtifactIds ?? []) {
            await hold(diskArtifactId, { holder: buildImpDiskHolder(created.id) });
          }

          if (input.memoryFiles !== undefined) {
            await hold(input.memoryFiles.id, { tag: buildSleepTag(created.id) });
            await writeGuestLink(trx, created.id, input.memoryFiles.link);
          }

          await input.onInserted?.(trx, created);
        },
      },
    );

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await createRecord();
    } catch (error) {
      const clash = error instanceof ImpClashError ? error.column : null;

      if (clash === 'jail_uid' && attempt < CREATE_TRIES) {
        continue;
      }

      if (clash !== null && clash !== 'jail_uid') {
        throw buildImpClashError(error, input.project ?? null, name);
      }

      throw error;
    }
  }
}

function pickArrivalTicket(columns: ImpClaimColumns | undefined): string | undefined {
  const prefix = 'arriving/';
  const key = columns?.claim_feature === 'moves' ? columns.claim_key : null;

  return key?.startsWith(prefix) === true ? key.slice(prefix.length) : undefined;
}

function buildGoneImageError(name: string, refusal: string): ImpdError {
  return new ImpdError('NOT_FOUND', {
    message: `image ${name} was removed before the imp could hold it (${refusal}); retry the create`,
    data: { kind: 'image', name },
  });
}
