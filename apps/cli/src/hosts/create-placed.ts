import {
  EGRESS_MODE_TRAITS,
  formatHostLabel,
  formatImpRef,
  hasScope,
  isGrantMatching,
  isImpAllowed,
  isManageOnAll,
  parseImpRef,
} from '@impz/api';
import type { EgressMode, Identity, Image, SystemInfo } from '@impz/api';
import { ORPCError, OperationError, findMissingFeatures } from '@impz/client';
import { RefusedError } from '../cli/refused-error';
import type { ImpClient } from '../config/create-imp-client';
import { getImageAliases } from '../image/get-image-aliases';
import type { HostAnswer } from './run-on-hosts';

export interface PlaceRequest {
  readonly name: string | null;

  // where the new imp sits; the name is free, and a grant covers it, per project
  readonly project: string | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly image: string | null;
  readonly memoryMib: number | null;
  readonly cpuLimit: number | null;
  readonly policyMode: EgressMode | null;
  readonly networks: readonly string[];

  readonly needsWholeHost: boolean;
}

export interface HostProbe {
  readonly info: SystemInfo;
  readonly identity: Identity;
  readonly images: readonly string[];
  readonly imps: readonly string[];
  readonly networks: readonly string[];
}

export interface RankedHost {
  readonly host: string;
  readonly freeMib: number;
}

interface DroppedHost {
  readonly host: string;
  readonly reason: string;
}

export interface Ranking {
  readonly ranked: readonly RankedHost[];
  readonly dropped: readonly DroppedHost[];
}

export async function readHostProbe(
  client: ImpClient,
  signal: AbortSignal,
  request: PlaceRequest,
): Promise<HostProbe> {
  const options = { signal };

  const [info, identity, images, imps, networks] = await Promise.all([
    client.system.info(undefined, options),
    client.tokens.whoami(undefined, options),
    client.images.list(undefined, options),
    client.imps.list(undefined, options),
    request.networks.length === 0 ? [] : client.networks.list(undefined, options),
  ]);

  return {
    info,
    identity,
    images: collectImageNames(images),
    imps: imps.map((imp) => formatImpRef(imp)),
    networks: networks.map((network) => network.name),
  };
}

export function buildRanking(
  answers: readonly HostAnswer<HostProbe>[],
  request: PlaceRequest,
): Ranking {
  const ranked: RankedHost[] = [];
  const dropped: DroppedHost[] = [];

  for (const answer of answers) {
    if ('error' in answer) {
      dropped.push({ host: answer.host, reason: answer.error });
      continue;
    }

    const ref =
      request.name === null ? null : formatImpRef({ project: request.project, name: request.name });

    if (ref !== null && answer.value.imps.includes(ref)) {
      throw new RefusedError(
        'NAME_TAKEN',
        `${ref} exists on ${answer.host} already; pick another name`,
      );
    }

    const reason =
      findHostLabelRefusal(answer.value, request) ?? findRefusal(answer.value, request);

    if (reason === null) {
      ranked.push({ host: answer.host, freeMib: getFreeMib(answer.value.info) });
    } else {
      dropped.push({ host: answer.host, reason });
    }
  }

  // a stable sort: a tie goes to the host first in name order
  return { ranked: ranked.toSorted((first, second) => second.freeMib - first.freeMib), dropped };
}

// impd removes the imp before a create ends because the governor turned the boot
// away, so only that refusal tries the next host; any other failure, a
// timeout too, may leave an imp behind
export async function createPlaced<T>(
  ranked: readonly RankedHost[],
  create: (host: string) => Promise<T>,
  onRefusal: (host: string, message: string) => void,
): Promise<{ readonly host: string; readonly value: T }> {
  for (const candidate of ranked) {
    const host = candidate.host;

    try {
      return { host, value: await create(host) };
    } catch (error) {
      if (!isRamRefusal(error)) {
        throw error;
      }

      onRefusal(host, error.message);
    }
  }

  throw new RefusedError(
    'RAM_BUDGET_EXCEEDED',
    'every host that could take the imp turned it away for RAM',
  );
}

function isRamRefusal(error: unknown): error is OperationError | ORPCError<string, unknown> {
  return (
    (error instanceof OperationError || error instanceof ORPCError) &&
    error.code === 'RAM_BUDGET_EXCEEDED'
  );
}

// Another imp that holds the host label the new imp would take fails the create, so this host
// cannot take it, though another can.
function findHostLabelRefusal(probe: HostProbe, request: PlaceRequest): string | null {
  if (request.name === null) {
    return null;
  }

  const label = formatHostLabel({ project: request.project, name: request.name });

  const holder = probe.imps.find((ref) => {
    const parsed = parseImpRef(ref);

    return parsed?.kind === 'name' && formatHostLabel(parsed) === label;
  });

  return holder === undefined ? null : `imp ${holder} already holds the host name ${label}`;
}

function findRefusal(probe: HostProbe, request: PlaceRequest): string | null {
  const info = probe.info;

  if (info.defaults === undefined || info.egress === undefined) {
    return `impd ${info.version} is too old to place on; upgrade it or use --host`;
  }

  return (
    findProjectRefusal(info, request) ??
    findTokenRefusal(probe.identity, request) ??
    findRamRefusal(info.ramBudgetMib, request.memoryMib ?? info.defaults.memoryMib) ??
    (info.storage.isLow ? 'its storage is low' : null) ??
    findCpuRefusal(info.cpu?.hostCpus, request.cpuLimit) ??
    findImageRefusal(probe.images, request.image ?? info.defaults.image) ??
    findPolicyRefusal(info, request.policyMode) ??
    findNetworkRefusal(probe.networks, request.networks)
  );
}

function findTokenRefusal(identity: Identity, request: PlaceRequest): string | null {
  if (isManageOnAll(identity)) {
    return null;
  }

  if (identity.grants !== undefined) {
    return findGrantRefusal(identity, identity.grants, request);
  }

  if (identity.scope !== 'manage') {
    return `its token has ${identity.scope} scope, not manage`;
  }

  if (identity.imps === null) {
    return null;
  }

  if (request.needsWholeHost) {
    return 'its token is limited to some imps, which --public and --net need it not to be';
  }

  // impd refuses an unnamed create from a limited token
  if (request.name === null) {
    return 'its token is limited to some imps, so the imp needs a name';
  }

  return isImpAllowed(identity.imps, request.name)
    ? null
    : `its token may not touch ${request.name} (${identity.imps.join(', ')})`;
}

function findProjectRefusal(info: SystemInfo, request: PlaceRequest): string | null {
  const isPlaced = request.project !== null || Object.keys(request.labels).length > 0;

  return isPlaced && findMissingFeatures(info, ['projects']).length > 0
    ? `impd ${info.version} predates projects and labels; upgrade it or use --host`
    : null;
}

// A new imp has its name and the project and labels the request names, and no owner.
function findGrantRefusal(
  identity: Identity,
  grants: NonNullable<Identity['grants']>,
  request: PlaceRequest,
): string | null {
  const managing = grants.filter((grant) => hasScope(grant.scope, 'manage'));

  if (managing.length === 0) {
    return `its token has ${identity.scope} scope, not manage`;
  }

  if (request.needsWholeHost) {
    return 'its token is limited to some imps, which --public and --net need it not to be';
  }

  if (request.name === null) {
    return 'its token is limited to some imps, so the imp needs a name';
  }

  const imp = {
    id: '',
    name: request.name,
    project: request.project,
    owner: null,
    labels: request.labels,
  };

  return managing.some((grant) => isGrantMatching(grant, imp))
    ? null
    : `its token may not touch ${formatImpRef(imp)}`;
}

// the governor never admits more memory than the whole budget
function findRamRefusal(budgetMib: number, memoryMib: number): string | null {
  return budgetMib < memoryMib
    ? `its RAM budget of ${String(budgetMib)} MiB is below ${String(memoryMib)} MiB`
    : null;
}

function findCpuRefusal(hostCpus: number | undefined, limit: number | null): string | null {
  return hostCpus !== undefined && limit !== null && limit > hostCpus
    ? `it has ${String(hostCpus)} cores, fewer than the CPU limit`
    : null;
}

function findImageRefusal(images: readonly string[], image: string | null): string | null {
  if (image === null) {
    return 'it has no default image; name one with --image';
  }

  return images.includes(image) ? null : `it has no image ${image}`;
}

function findPolicyRefusal(info: SystemInfo, mode: EgressMode | null): string | null {
  if (
    mode !== null &&
    EGRESS_MODE_TRAITS[mode].isPublic &&
    findMissingFeatures(info, ['publicEgress']).length > 0
  ) {
    return `impd ${info.version} predates the public egress policy`;
  }

  return mode === null || !EGRESS_MODE_TRAITS[mode].needsRuleset || info.egress?.isEnforced === true
    ? null
    : `it cannot enforce a ${mode} egress policy`;
}

function findNetworkRefusal(networks: readonly string[], wanted: readonly string[]): string | null {
  const missing = wanted.filter((network) => !networks.includes(network));

  return missing.length === 0 ? null : `it has no network ${missing.join(', ')}`;
}

// a host does not report which imp names are priority, so every imp scores as a
// non-priority imp; a priority imp still tries each ranked host in turn
function getFreeMib(info: SystemInfo): number {
  const prioritySleepingMib = info.ramPrioritySleepingMib ?? 0;

  // a sleeping priority imp wakes into the kept RAM, so only its memory past the kept RAM
  // leaves less free
  return (
    info.ramBudgetMib -
    info.ramUsedMib -
    info.ramReservedMib -
    ((info.ramSleepingMib ?? 0) - prioritySleepingMib) -
    Math.max(info.ramPriorityKeptMib ?? 0, prioritySleepingMib)
  );
}

function collectImageNames(images: readonly Image[]): string[] {
  const names: string[] = [];

  for (const image of images) {
    names.push(image.name, ...getImageAliases(image));
  }

  return names;
}
