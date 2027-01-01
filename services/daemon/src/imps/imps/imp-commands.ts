import { parseImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';
import invariant from 'tiny-invariant';
import { requireFreeName } from '../../core/create/require-free-name';
import { requireTransition } from '../../core/state/require-transition';
import { isRefused } from '../../core/tables/refused';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import type { CheckedTarget } from '../../core/write-imp/ask';
import { buildWorkCaller } from '../../core/write-imp/build-work-caller';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import { buildInvalidStateError } from '../../platform/errors/build-not-found-error';
import type { ImpContext } from './imp-context';
import type { ImpVmOps } from './imp-vm-ops';
import { updateImp } from './update-imp';
import type { ImpUpdate, UpdatedImp } from './update-imp';

export interface ImpCommands {
  // refuses a name that clashes with the API host, before anything is written
  readonly requireFreeName: (
    name: string,
    project?: string | null,
    servicePorts?: ServicePorts,
  ) => void;
  readonly listImps: (include?: (imp: ImpRecord) => boolean) => Promise<ImpRecord[]>;
  readonly repairImp: ImpTurns['repairImp'];

  // repairs the state of the imp first, from its VM
  readonly readImp: ImpTurns['readImpForView'];
  readonly listImpRecords: () => Promise<ImpRecord[]>;

  // the imp that an ID, a name or project/name names; undefined for text that is none of those
  readonly readImpRecord: (reference: string) => Promise<ImpRecord | undefined>;

  // the imp a caller's reference names, read once for the call that carries it
  readonly readImpRecordByRef: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>;
  readonly startImp: (name: CheckedTarget) => Promise<ImpRecord>;

  readonly sleepImp: (name: CheckedTarget, force?: boolean) => Promise<ImpRecord>;

  readonly wakeImp: (name: CheckedTarget, restartError?: boolean) => Promise<ImpRecord>;

  // A memory snapshot fixes the vCPU count, so it changes only while the imp
  // is stopped.
  readonly updateImp: (
    name: Parameters<typeof updateImp>[1],
    change: ImpUpdate,
  ) => Promise<UpdatedImp>;
}

interface ImpCommandParts {
  readonly context: ImpContext;
  readonly turns: ImpTurns;
  readonly ops: ImpVmOps;
}

export function createImpCommands(parts: ImpCommandParts): ImpCommands {
  const context = parts.context;
  const turns = parts.turns;
  const ops = parts.ops;

  return {
    requireFreeName: (name, project, servicePorts) => {
      requireFreeName(context.config.https, name, project, servicePorts);
    },
    listImps: async (include) => {
      turns.requireAdmission();

      const imps = await listImps(context.db);

      return imps.filter((imp) => imp.claim?.isHidden !== true && (include?.(imp) ?? true));
    },

    repairImp: turns.repairImp,
    readImp: turns.readImpForView,

    listImpRecords: () => listImps(context.db),
    readImpRecord: (reference) => {
      const ref = parseImpRef(reference);

      return ref === null ? Promise.resolve(undefined) : readImpByRef(context.db, ref);
    },
    readImpRecordByRef: (ref) => readImpByRef(context.db, ref),

    startImp: (name) => turns.withImp(name, ops.requireRunningImp),

    sleepImp: (name, force = false) =>
      turns.withImp(name, async (imp) => {
        if (imp.state === 'sleeping') {
          return imp;
        }

        requireTransition(imp.state, 'sleeping', 'sleep');

        const how = force
          ? { how: 'forced' as const, caller: buildWorkCaller(context, name, imp) }
          : 'asked';

        const asleep = await ops.sleepImpVm(imp, how, 'requested');

        invariant(!isRefused(asleep));

        return asleep;
      }),

    wakeImp: (name, restartError = true) =>
      turns.withImp(name, async (imp) => {
        if (imp.state === 'error' && !restartError) {
          throw buildInvalidStateError(imp.state, ['running', 'sleeping', 'stopped'], 'wake');
        }

        const running = await ops.requireRunningImp(imp);

        return running;
      }),

    updateImp: (name, change) => updateImp({ context, turns }, name, change),
  };
}
