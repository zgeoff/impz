import type { EgressPolicy, PrincipalId } from '@impz/api';
import type { ImpTransaction } from '../../platform/db/open-database';
import { countSlots } from '../drivers/network/derive-slot-address';
import type { GuestLink } from '../drivers/network/slot-lease';
import { buildImpDiskHolder } from '../files/artifacts/build-imp-disk-holder';
import type { Hold } from '../files/artifacts/types';
import { buildSleepTag } from '../files/build-sleep-tag';
import { writeGuestLink } from '../life/leases/write-guest-link';
import { ImpClashError } from '../rows/imp-clash-error';
import type { ImpRecord } from '../rows/list-imps';
import type { ServicePorts } from '../rows/service-ports-schema';
import type { ImpClaimColumns } from '../rows/to-imp-claim';
import { buildRefused, isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { Claim } from '../write-imp/claim';
import { createImpInFreeSlot } from './create-imp-in-free-slot';
import { resolveCpuSettings } from './resolve-cpu-settings';
import { resolveImpName } from './resolve-imp-name';
import type { CheckCreate, CreateImpInput, NewImpDeps } from './types';

const CREATE_TRIES = 3;
const OPEN_POLICY: EgressPolicy = { mode: 'open', allow: [] };

interface NewImpInput {
  readonly claim?: Pick<Claim, 'token'>;
  readonly claimColumns?: ImpClaimColumns;
  readonly name?: string | undefined;
  readonly imageDigest?: string | undefined;

  // the artifact the imp's disk is cloned from; the image's own when left out, none when null
  readonly imageArtifactId?: string | null | undefined;
  readonly diskFiles?: { readonly id: string } | undefined;
  readonly vcpus?: number | undefined;
  readonly memoryMib?: number | undefined;
  readonly maxMemoryMib?: number | undefined;
  readonly httpPort?: number | undefined;
  readonly diskBytes?: number | undefined;
  readonly policy?: EgressPolicy | undefined;
  readonly cpuLimit?: number | null | undefined;
  readonly cpuWeight?: number | undefined;
  readonly isDiskGrowPending?: boolean | undefined;
  readonly isIdentityResetPending?: boolean;

  readonly memoryFiles?: { readonly id: string; readonly link: GuestLink };
  readonly isBackedUp?: boolean | undefined;
  readonly networks?: readonly string[] | undefined;
  readonly makesNetworks?: boolean;

  readonly owner?: PrincipalId | null | undefined;
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  readonly servicePorts?: ServicePorts | undefined;

  // runs first in the transaction that writes the row, for an imp made from another one
  readonly checkCopySource?: CreateImpInput['checkCopySource'];

  // runs next in that transaction, for an imp that a caller makes
  readonly checkCreate?: CheckCreate | undefined;

  readonly onInserted?:
    | ((trx: ImpTransaction, imp: ImpRecord) => Promise<Refused | null>)
    | undefined;
}

export async function createImpRecord(
  context: NewImpDeps,
  id: string,
  input: NewImpInput,
  image: CreateImpInput['image'],
): Promise<ImpRecord | Refused> {
  const cpu = resolveCpuSettings(input, null, context.host.hostCpus);

  if (isRefused(cpu)) {
    return cpu;
  }

  const name = await resolveImpName(context, input.name, {
    project: input.project ?? null,
    servicePorts: input.servicePorts,
  });

  // an absent image has no artifact to hold, and no use to record
  const held = 'kind' in image ? null : image;

  const artifactId =
    input.imageArtifactId === undefined ? (held?.id ?? null) : input.imageArtifactId;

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
        ...(input.diskBytes !== undefined && { diskBytes: input.diskBytes }),
        ...(input.claimColumns !== undefined && { claimColumns: input.claimColumns }),
        ...(input.owner !== undefined && { owner: input.owner }),
        ...(input.project !== undefined && { project: input.project }),
        ...(input.labels !== undefined && { labels: input.labels }),
        ...(input.servicePorts !== undefined && { servicePorts: input.servicePorts }),
        cpu,
        ...(input.isDiskGrowPending === true && { isDiskGrowPending: true }),
        ...(input.isIdentityResetPending === true && { isIdentityResetPending: true }),
        ...(input.isBackedUp === false && { isBackedUp: false }),
      },
      {
        count: countSlots(context.config.subnet),
        findIp: (slot) => context.findAddress(slot).guestIp,
        check: async (trx) => {
          const changed = await input.checkCopySource?.(trx);

          if (isRefused(changed)) {
            return changed;
          }

          const denied = await input.checkCreate?.(trx);

          return denied ?? null;
        },

        // The hold and the image's use commit with the row, after the caller's check, so the
        // artifact cannot go between the two, and a refused create leaves the image's use as it was.
        onInserted: async (trx, created) => {
          if (held !== null) {
            const isNamed = await context.writeImageUse(trx, held, context.now());

            if (!isNamed) {
              return buildGoneImageRefusal(image.name, 'name changed');
            }
          }

          const hold = async (heldId: string, by: Hold): Promise<void> => {
            const result = await context.artifacts.holdArtifact(heldId, by, trx);

            if (result.kind === 'refused') {
              throw new Error(`imp ${created.name} cannot hold ${heldId}: ${result.refusal.code}`);
            }
          };

          const diskHold = { holder: buildImpDiskHolder(created.id) };

          if (input.diskFiles !== undefined) {
            await hold(input.diskFiles.id, diskHold);
          } else if (artifactId !== null) {
            const result = await context.artifacts.holdArtifact(artifactId, diskHold, trx);

            // The image is read before this transaction and its use recorded only here, so an
            // eviction can remove it in between; the caller can retry, as with any missing image.
            if (result.kind === 'refused') {
              return buildGoneImageRefusal(image.name, result.refusal.code);
            }
          }

          if (input.memoryFiles !== undefined) {
            await hold(input.memoryFiles.id, { tag: buildSleepTag(created.id) });
            await writeGuestLink(trx, created.id, input.memoryFiles.link);
          }

          const unruled = await context.egress.writeNewPolicy(
            trx,
            created.id,
            {
              policy: input.policy ?? OPEN_POLICY,
              networks: input.networks ?? [],
              makesNetworks: input.makesNetworks === true,
            },
            input.claim?.token,
          );

          if (unruled !== null) {
            return unruled;
          }

          const refused = await input.onInserted?.(trx, created);

          return refused ?? null;
        },
      },
    );

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await createRecord();
    } catch (error) {
      const isUIDClash = error instanceof ImpClashError && error.column === 'jail_uid';

      if (!isUIDClash || attempt >= CREATE_TRIES) {
        throw error;
      }
    }
  }
}

function buildGoneImageRefusal(name: string, refusal: string): Refused {
  return buildRefused(
    'NOT_FOUND',
    `image ${name} was removed before the imp could hold it (${refusal}); retry the create`,
    { kind: 'image', name },
  );
}
