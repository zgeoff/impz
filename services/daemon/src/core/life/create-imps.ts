import type { TryResult } from '@impz/shared/limits/keyed-mutex';
import type { NewImps } from '../create/create-new-imps';
import type { AgentDial } from '../drivers/vm/types';
import type { ImpRecord } from '../rows/list-imps';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { toHeldImp } from '../turns/to-held-imp';
import type { HeldImp, HeldRecord } from '../turns/types';
import type { CallAsk } from '../write-imp/ask';
import { RECORD } from '../write-imp/constants';
import type { StoredImp } from '../write-imp/stored-imp';
import { toStoredImp } from '../write-imp/to-stored-imp';
import type { Life } from './create-life';

type Commands = Pick<
  Life,
  'readImp' | 'startImp' | 'wakeImp' | 'stopImp' | 'sleepImp' | 'resizeDisk'
>;

type StoredCommands = {
  readonly [Name in keyof Commands]: (
    ...args: Parameters<Commands[Name]>
  ) => Promise<StoredImp | Refused>;
};

interface StoredCreates extends Omit<NewImps, 'resumeCreate' | 'runCreate' | 'steps'> {
  readonly runCreate: (...args: Parameters<NewImps['runCreate']>) => Promise<StoredImp | Refused>;
}

// The life that the rest of impd calls. An imp that goes in or comes out is a StoredImp, so the
// record of its row stays in the core.
export interface Imps
  extends
    Omit<
      Life,
      | keyof Commands
      | 'creates'
      | 'dialImp'
      | 'haltImp'
      | 'listImps'
      | 'observeStop'
      | 'pausedGuests'
      | 'readStopGuest'
      | 'repairImp'
      | 'requireRunningImp'
      | 'startRestart'
      | 'startRestore'
      | 'tryWithImp'
      | 'updateImp'
      | 'withImp'
      | 'withImpId'
    >,
    StoredCommands {
  // leaves out the imps that a claim hides
  readonly listImps: (include?: (imp: StoredImp) => boolean) => Promise<StoredImp[] | Refused>;
  readonly updateImp: (
    ...args: Parameters<Life['updateImp']>
  ) => Promise<{ readonly imp: StoredImp; readonly warning?: string } | Refused>;

  // null when the imp is gone
  readonly repairImp: (id: string) => Promise<StoredImp | null>;
  readonly creates: StoredCreates;
  readonly dialImp: (imp: Pick<StoredImp, 'name' | 'vmID'>) => AgentDial;

  readonly withImp: <T>(
    ask: CallAsk,
    action: (imp: HeldImp) => Promise<T>,
    options?: Parameters<Life['withImp']>[2],
  ) => Promise<T | Refused>;

  readonly withImpId: <T>(
    id: string,
    action: (imp: HeldImp | undefined) => Promise<T>,
    options?: Parameters<Life['withImpId']>[2],
  ) => Promise<T | Refused>;

  readonly tryWithImp: <T>(
    id: string,
    action: (imp: HeldImp | undefined) => Promise<T>,
  ) => Promise<TryResult<T>>;

  readonly requireRunningImp: (imp: HeldImp) => Promise<HeldImp>;
  readonly haltImp: (
    imp: HeldImp,
    how: Parameters<Life['haltImp']>[1],
    options?: Parameters<Life['haltImp']>[2],
  ) => Promise<HeldImp | Refused>;
  readonly startRestart: (imp: HeldImp) => Promise<void>;
  readonly startRestore: (
    imp: HeldImp,
    checkpoint: Parameters<Life['startRestore']>[1],
    ask: CallAsk,
  ) => Promise<StoredImp | Refused>;
}

export function createImps(life: Life): Imps {
  const { creates, observeStop: _observe, pausedGuests: _paused, ...rest } = life;
  const { readStopGuest: _readGuest, ...calls } = rest;
  const { resumeCreate: _resume, steps: _steps, ...newImps } = creates;

  return {
    ...calls,
    listImps: async (include) => {
      const isIncluded =
        include === undefined ? undefined : (row: ImpRecord) => include(toStoredImp(row));

      const rows = await life.listImps(isIncluded);

      return isRefused(rows) ? rows : rows.map((row) => toStoredImp(row));
    },
    repairImp: async (id) => {
      const row = await life.repairImp(id);

      return row === null ? null : toStoredImp(row);
    },
    readImp: makeStoredCall(life.readImp),
    startImp: makeStoredCall(life.startImp),
    wakeImp: makeStoredCall(life.wakeImp),
    stopImp: makeStoredCall(life.stopImp),
    sleepImp: makeStoredCall(life.sleepImp),
    resizeDisk: makeStoredCall(life.resizeDisk),
    updateImp: async (ask, change) => {
      const updated = await life.updateImp(ask, change);

      return isRefused(updated) ? updated : { ...updated, imp: toStoredImp(updated.imp) };
    },
    creates: { ...newImps, runCreate: makeStoredCall(creates.runCreate) },
    dialImp: (imp) => life.dialImp({ name: imp.name, vmId: imp.vmID }),
    withImp: (ask, action, options) =>
      life.withImp(ask, (record) => action(toHeldImp(record)), options),
    withImpId: (id, action, options) => life.withImpId(id, makeRecordAction(action), options),
    tryWithImp: (id, action) => life.tryWithImp(id, makeRecordAction(action)),
    requireRunningImp: async (imp) => {
      const running = await life.requireRunningImp(imp[RECORD]);

      return toHeldImp(running);
    },
    haltImp: async (imp, how, options) => {
      const halted = await life.haltImp(imp[RECORD], how, options);

      return isRefused(halted) ? halted : toHeldImp(halted);
    },
    startRestart: (imp) => life.startRestart(imp[RECORD]),
    startRestore: makeStoredCall((imp: HeldImp, checkpoint, ask: CallAsk) =>
      life.startRestore(imp[RECORD], checkpoint, ask),
    ),
  };
}

function makeStoredCall<Args extends readonly unknown[]>(
  call: (...args: Args) => Promise<ImpRecord | Refused>,
): (...args: Args) => Promise<StoredImp | Refused> {
  return async (...args) => {
    const row = await call(...args);

    return isRefused(row) ? row : toStoredImp(row);
  };
}

function makeRecordAction<T>(
  action: (imp: HeldImp | undefined) => Promise<T>,
): (record: HeldRecord | undefined) => Promise<T> {
  return (record) => {
    const held = record === undefined ? undefined : toHeldImp(record);

    return action(held);
  };
}
