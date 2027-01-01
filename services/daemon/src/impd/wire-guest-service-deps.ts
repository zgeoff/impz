import { callerContract } from '@impz/api';
import type { ServiceDef } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { PartAccess } from '../api/types';
import { readTaggedArtifact } from '../core/files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../core/files/build-sleep-tag';
import {
  SnapshotMetaSchema,
  encodeSnapshotServices,
} from '../core/life/saved-memory/snapshot-meta';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { createTurnQueue } from '../core/turns/create-turn-queue';
import type { OpenGuest } from '../core/uses/types';
import type { ImpQueries } from '../platform/db/open-database';
import { requireFreeHostLabel } from '../platform/db/require-free-host-label';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { getSignalName } from '../platform/process/get-signal-name';
import { createCallerChecks } from '../services/access/create-caller-checks';
import { toCallerError } from '../services/access/to-caller-error';
import { AgentError } from '../vm/agent-client/agent-connection';
import { isAgentError } from '../vm/agent-client/is-agent-error';
import {
  openServiceLogStream,
  readServiceAttempt,
  sendServicesAdd,
  sendServicesList,
  sendServicesPrepare,
  sendServicesRemove,
  sendServicesRestart,
} from '../vm/agent-client/send-services-list';
import type { ServiceLogRequest } from '../vm/agent-client/send-services-list';
import { requireFeature } from '../vm/sleep/require-feature';
import type { GuestServiceDeps } from './create-guest-parts';
import type { PART_COLUMNS } from './generated-parts/part-columns';
import { makeDeclaredRefusal } from './make-declared-refusal';
import { makeGuestOpener } from './make-guest-opener';
import type { GuestRuntime } from './types';

interface GuestServiceDrivers extends Pick<GuestServiceDeps, 'readLegacyServices' | 'clock'> {
  readonly runtime: GuestRuntime;
}

interface GuestServiceCore extends Pick<
  Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>,
  'imps' | 'openTables' | 'transact' | 'readLegacyQueries' | 'writeServicePorts'
> {
  readonly readCredential: PartAccess['readCredential'];
  readonly stopping: AbortSignal;
}

const toAddRefusal = makeDeclaredRefusal(callerContract.services.add['~orpc'].errorMap);

export function wireGuestServiceDeps(
  core: GuestServiceCore,
  drivers: GuestServiceDrivers,
): GuestServiceDeps {
  const now = drivers.clock.now;
  const runtime = drivers.runtime;

  return {
    readLegacyServices: drivers.readLegacyServices,
    clock: drivers.clock,
    guest: buildGuestServiceCalls(now, runtime.findPaths),
    openGuest: makeGuestOpener({ openGuest: runtime.openGuest, now, toRefusal: toOpenRefusal }),
    access: createCallerChecks({ readCredential: core.readCredential, now }),
    encodeSnapshotServices,
    inOrder: createTurnQueue().runExclusive,
    openTables: core.openTables,
    transact: core.transact,
    ...core.imps,
    writeServicePorts: core.writeServicePorts,
    stopping: core.stopping,
    readCapturedServices: (id, trx) => readCapturedServices(core.readLegacyQueries(trx), id),
    checkAddress: async (caller, trx, imp, servicePorts) => {
      const checked = await toSettledResult(
        requireFreeHostLabel(core.readLegacyQueries(trx), { ...imp, servicePorts }),
      );

      if (checked.status === 'fulfilled') {
        return null;
      }

      const viewer = caller === null ? null : { principal: caller.principal, nowMs: now() };

      return toAddRefusal(toCallerError(checked.reason, viewer));
    },
    log: {
      warn: (message, fields) => {
        getImpdLogger('imps').warning('{message}: {imp}: {error}', { message, ...fields });
      },
    },
  };
}

function buildGuestServiceCalls(
  now: () => number,
  findPaths: GuestRuntime['findPaths'],
): GuestServiceDeps['guest'] {
  const askGuest = <T>(opened: OpenGuest, service: string, send: () => Promise<T>) =>
    sendServiceRequest(service, () => {
      requireFeature(findPaths(opened.id), 'services');

      return send();
    });

  const changeGuest = (opened: OpenGuest, service: string, send: () => Promise<void>) =>
    askGuest(opened, service, async () => {
      await send();

      return null;
    });

  return {
    // an agent from before the services API still lists what its image runs
    list: (opened, timeoutMs) => sendServicesList(opened.dial, timeoutMs),
    listForChange: (opened, service) =>
      askGuest(opened, service, () => sendServicesList(opened.dial)),
    prepare: (opened, service, attempt) =>
      changeGuest(opened, service, () => sendServicesPrepare(opened.dial, service, attempt, now)),
    readAttempt: (opened, service, attempt) =>
      readServiceAttempt(opened.dial, service, attempt, now),
    add: (opened, def, replace, guard) =>
      changeGuest(opened, def.name, () =>
        sendServicesAdd(opened.dial, toGuestDefinition(def), replace, guard),
      ),
    remove: (opened, service, guard) =>
      changeGuest(opened, service, () => sendServicesRemove(opened.dial, service, guard)),
    restart: (opened, service, nonRoot) =>
      changeGuest(opened, service, () => sendServicesRestart(opened.dial, service, nonRoot)),
    logs: (opened, request: ServiceLogRequest) =>
      askGuest(opened, request.service, () => openServiceLogStream(opened.dial, request)),
    isUnchanged: (error) => isAgentError(error, 'POWERING_OFF'),
    formatSignal: getSignalName,
  };
}

async function sendServiceRequest<T>(
  service: string,
  send: () => Promise<T>,
): Promise<T | Refused> {
  const sent = await toSettledResult(Promise.try(send));

  if (sent.status === 'fulfilled') {
    return sent.value;
  }

  const error: unknown = sent.reason;

  if (!(error instanceof AgentError)) {
    throw error;
  }

  const data = { kind: 'service', name: service };

  return match(error.code)
    .with('NO_SERVICE', () => buildRefused('NOT_FOUND', `service ${service} not found`, data))
    .with('SERVICE_EXISTS', () =>
      buildRefused('CONFLICT', `service ${service} already exists`, data),
    )
    .with('BAD_REQUEST', (code) => buildRefused(code, error.detail))
    .with('SERVICE_FORBIDDEN', () => buildRefused('FORBIDDEN', error.detail))
    .with('AGENT_OUTDATED', (code) => buildRefused(code, error.message))
    .otherwise(() => {
      throw error;
    });
}

function toGuestDefinition(def: Readonly<ServiceDef>): Parameters<typeof sendServicesAdd>[1] {
  return {
    name: def.name,
    argv: [...def.argv],
    ...(def.env !== undefined && { env: [...def.env] }),
    ...(def.cwd !== undefined && { cwd: def.cwd }),
    ...(def.user !== undefined && { user: def.user }),
    ...(def.restart !== undefined && { restart: def.restart }),
  };
}

// The runtime knows the imp by its ID. Without data, the API names it as the caller did.
function toOpenRefusal(error: unknown): Refused {
  const refused = toAddRefusal(error);

  return refused.code === 'NOT_FOUND' ? buildRefused(refused.code, refused.message) : refused;
}

async function readCapturedServices(db: ImpQueries, id: string) {
  const artifact = await readTaggedArtifact(db, buildSleepTag(id));

  const meta = SnapshotMetaSchema.safeParse(artifact?.meta);

  return meta.data?.services;
}
