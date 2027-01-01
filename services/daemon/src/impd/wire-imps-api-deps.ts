import { publicParts } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { LiveCredential } from '../api/types';
import type { CheckedTarget } from '../core/write-imp/ask';
import type { ImpDatabase } from '../platform/db/open-database';
import { buildTargetCaller } from '../services/access/build-target-caller';
import { listCallerImps } from '../services/access/list-caller-imps';
import type { ImpsAPIDeps } from './create-parts';
import { makeCallerCreate } from './make-caller-create';
import type { CallerCreateDeps } from './make-caller-create';
import type { Part } from './types';

type Commands = ImpsAPIDeps['commands'];

type ImpLists = Parameters<typeof listCallerImps>[0];

// the same commands, on the imp that a call names
interface TargetCommands extends ImpLists {
  readonly readImp: (target: CheckedTarget) => ReturnType<Commands['readImp']>;
  readonly readUrls: (target: CheckedTarget) => ReturnType<Commands['readUrls']>;
  readonly startImp: (target: CheckedTarget) => ReturnType<Commands['startImp']>;
  readonly wakeImp: (
    target: CheckedTarget,
    restartError?: boolean,
  ) => ReturnType<Commands['wakeImp']>;
  readonly stopImp: (target: CheckedTarget, isForced: boolean) => ReturnType<Commands['stopImp']>;
  readonly sleepImp: (target: CheckedTarget, isForced: boolean) => ReturnType<Commands['sleepImp']>;
  readonly updateImp: (
    target: CheckedTarget<LiveCredential>,
    change: Parameters<Commands['updateImp']>[1],
  ) => ReturnType<Commands['updateImp']>;
  readonly resizeDisk: (
    target: CheckedTarget,
    diskMib: number,
  ) => ReturnType<Commands['resizeDisk']>;
  readonly destroyImp: (
    target: CheckedTarget,
    options: Readonly<{ id: string | undefined }>,
  ) => ReturnType<Commands['removeImp']>;
}

export interface ImpsAPIWiring {
  readonly governed: Pick<CallerCreateDeps, 'creates' | 'operations'>;
  readonly imps: TargetCommands;
  readonly storedImages: CallerCreateDeps['images'];
  readonly networks: CallerCreateDeps['networks'];
}

interface ImpsAPICore extends Pick<ImpsAPIDeps, 'readViewImps'> {
  readonly db: ImpDatabase;
}

// A caller sees an imp with the fields that every other part adds.
export function wireImpsAPIDeps(
  core: ImpsAPICore,
  clock: Pick<Clock, 'now' | 'schedule'>,
  wiring: ImpsAPIWiring,
  others: readonly Part[],
): ImpsAPIDeps {
  const imps = wiring.imps;

  return {
    clock,
    readViewImps: core.readViewImps,
    readFields: makeImpFieldReader(publicParts, others, clock),
    commands: {
      listImps: (sight) =>
        listCallerImps(imps, { principal: sight.caller.principal, nowMs: sight.nowMs }),
      readImp: (ask) =>
        imps.readImp({ kind: 'resolved', imp: ask.call.imp, reference: ask.reference }),
      readUrls: (ask) => imps.readUrls(toTarget(ask)),
      createImp: makeCallerCreate({
        ...wiring.governed,
        db: core.db,
        now: clock.now,
        images: wiring.storedImages,
        networks: wiring.networks,
      }),
      startImp: (ask) => imps.startImp(toTarget(ask)),
      wakeImp: (ask, restartError) => imps.wakeImp(toTarget(ask), restartError),
      stopImp: (ask, isForced) => imps.stopImp(toTarget(ask), isForced),
      sleepImp: (ask, isForced) => imps.sleepImp(toTarget(ask), isForced),

      // it decides on the old place of the imp and on the new one itself, from the caller alone
      updateImp: (ask, change) =>
        imps.updateImp(
          {
            kind: 'resolved',
            imp: ask.call.imp,
            reference: ask.reference,
            caller: buildTargetCaller(ask.call.caller.principal),
          },
          change,
        ),
      resizeDisk: (ask, diskMib) => imps.resizeDisk(toTarget(ask), diskMib),
      removeImp: (ask, id) => imps.destroyImp(toTarget(ask), { id }),
    },
  };
}

type ImpAsk = Parameters<Commands['startImp']>[0];

function toTarget(ask: ImpAsk): CheckedTarget {
  return {
    kind: 'resolved',
    imp: ask.call.imp,
    reference: ask.reference,
    caller: buildTargetCaller(ask.call.caller.principal),
    by: ask.call.by,
  };
}
