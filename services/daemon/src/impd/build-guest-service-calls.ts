import type { ServiceDef } from '@impz/api';
import { P, match } from 'ts-pattern';
import type { openTableCore } from '../core/tables/open-table-core';
import type { Json } from '../core/tables/types';
import { createTurnQueue } from '../core/turns/create-turn-queue';
import type { ImpDatabase, ImpQueries } from '../platform/db/open-database';
import { requireFreeHostLabel } from '../platform/db/require-free-host-label';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { ImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { isImpVisible } from '../services/access/principal/is-imp-visible';
import { requireAllowed } from '../services/access/principal/require-allowed';
import { AgentError } from '../vm/agent-client/agent-connection';
import {
  openServiceLogStream,
  readServiceAttempt,
  sendServicesAdd,
  sendServicesList,
  sendServicesPrepare,
  sendServicesRemove,
  sendServicesRestart,
} from '../vm/agent-client/send-services-list';
import { getSignalName } from '../vm/guest-channels/get-signal-name';
import type { AgentDial } from '../vm/imps-contract/agent-dial';
import { buildSleepTag } from '../vm/sleep/build-sleep-tag';
import { SnapshotMetaSchema, encodeSnapshotServices } from '../vm/sleep/snapshot-meta';
import { readTaggedArtifact } from '../vm/storage/artifacts/read-tagged-artifact';
import type { GuestServiceDeps, GuestServiceDrivers } from './create-parts';
import type { PART_COLUMNS } from './generated-parts/part-columns';

export interface GuestServiceCore extends Pick<
  Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>,
  'imps' | 'openTables' | 'transact' | 'readLegacyQueries' | 'writeServicePorts'
> {
  readonly db: ImpDatabase;
  readonly stopping: AbortSignal;
}

export function wireGuestServiceDeps(
  core: GuestServiceCore,
  drivers: GuestServiceDrivers,
): GuestServiceDeps {
  return {
    ...drivers,
    guest: buildGuestServiceCalls(drivers.clock.now),
    encodeSnapshotServices,
    inOrder: createTurnQueue().runExclusive,
    openTables: core.openTables,
    transact: core.transact,
    ...core.imps,
    writeServicePorts: core.writeServicePorts,
    events: {
      subscribe: (listener) =>
        core.db.log.subscribe((event) => {
          match(event)
            .with({ ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved') }, (changed) => {
              listener(changed.imp);
            })
            .otherwise(() => {
              // a part's event names an imp that did not change
            });
        }),
    },
    stopping: core.stopping,
    readCapturedServices: (id, trx) => readCapturedServices(core.readLegacyQueries(trx), id),
    checkAddress: (trx, servicePorts, imp) =>
      requireFreeHostLabel(core.readLegacyQueries(trx), { ...imp, servicePorts }),
    requireLive: async (caller) => {
      if (caller !== undefined) {
        await requireLiveCredential(core.db, caller, drivers.clock.now());
      }
    },
    requireManage: async (trx, caller, imp) => {
      const live = await requireLiveCredential(
        core.readLegacyQueries(trx),
        caller,
        drivers.clock.now(),
      );

      requireAllowed(live, 'manage', { on: 'imps', imps: [toImpAttributes(imp)], becomes: null });
    },
    probeManage: async (trx, caller, imp) => {
      const live = await requireLiveCredential(
        core.readLegacyQueries(trx),
        caller,
        drivers.clock.now(),
      );

      return isImpVisible(live.principal, toImpAttributes(imp), 'manage', live.nowMs);
    },
    log: {
      warn: (message, fields) => {
        getImpdLogger('imps').warning('{message}: {imp}: {error}', { message, ...fields });
      },
    },
  };
}

export function buildGuestServiceCalls(now: () => number) {
  return {
    list: sendServicesList,
    prepare: (dial: AgentDial, service: string, attempt: string) =>
      sendServicesPrepare(dial, service, attempt, now),
    readAttempt: (dial: AgentDial, service: string, attempt: string) =>
      readServiceAttempt(dial, service, attempt, now),
    add: (
      dial: AgentDial,
      def: Readonly<ServiceDef>,
      replace: boolean,
      guard?: Parameters<typeof sendServicesAdd>[3],
    ) =>
      sendServicesAdd(
        dial,
        {
          name: def.name,
          argv: [...def.argv],
          ...(def.env !== undefined && { env: [...def.env] }),
          ...(def.cwd !== undefined && { cwd: def.cwd }),
          ...(def.user !== undefined && { user: def.user }),
          ...(def.restart !== undefined && { restart: def.restart }),
        },
        replace,
        guard,
      ),
    remove: sendServicesRemove,
    restart: sendServicesRestart,
    logs: openServiceLogStream,
    findFailure: (error: unknown) => (error instanceof AgentError ? error : undefined),
    buildFailure: (code: string, message: string, data?: Json) =>
      new ImpdError(code, { message, data }),
    formatSignal: getSignalName,
  };
}

async function readCapturedServices(db: ImpQueries, id: string) {
  const artifact = await readTaggedArtifact(db, buildSleepTag(id));

  const meta = SnapshotMetaSchema.safeParse(artifact?.meta);

  return meta.data?.services;
}
