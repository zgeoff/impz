import { publicParts } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { LiveCredential } from '../api/types';
import type { CheckedTarget } from '../core/write-imp/ask';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { readShares } from '../platform/process/read-shares';
import { buildTargetCaller } from '../services/access/build-target-caller';
import { isImpVisible } from '../services/access/principal/is-imp-visible';
import type { ImpsAPIDeps } from './create-parts';
import { makeCallerCreate } from './make-caller-create';
import type { CallerCreateDeps } from './make-caller-create';
import type { Part } from './types';
import type { WiredImpViews } from './wire-imp-views';

type Commands = ImpsAPIDeps['commands'];

// the same commands on the stored imp that a call names
interface TargetCommands {
  readonly listImps: (include: (imp: ImpRecord) => boolean) => Promise<ImpRecord[]>;
  readonly readImp: (target: CheckedTarget) => Promise<ImpRecord>;
  readonly startImp: (target: CheckedTarget) => Promise<ImpRecord>;
  readonly wakeImp: (target: CheckedTarget, restartError?: boolean) => Promise<ImpRecord>;
  readonly stopImp: (target: CheckedTarget, isForced: boolean) => Promise<ImpRecord>;
  readonly sleepImp: (target: CheckedTarget, isForced: boolean) => Promise<ImpRecord>;
  readonly updateImp: (
    target: CheckedTarget<LiveCredential>,
    change: Parameters<Commands['updateImp']>[1],
  ) => Promise<{ readonly imp: ImpRecord; readonly warning?: string }>;
  readonly resizeDisk: (target: CheckedTarget, diskMib: number) => Promise<ImpRecord>;
  readonly destroyImp: (
    target: CheckedTarget,
    options: Readonly<{ id: string | undefined }>,
  ) => ReturnType<Commands['removeImp']>;

  readonly findParked: ImpsAPIDeps['findParked'];
  readonly readBootStatus: (
    imp: Pick<ImpRecord, 'id' | 'state'>,
  ) => Promise<{ readonly nextBootReason?: string }>;
}

export interface ImpsAPIWiring {
  readonly governed: Pick<CallerCreateDeps, 'creates' | 'operations'> & {
    readonly beginner: Pick<ImpsAPIDeps, 'begin'>;
  };
  readonly imps: TargetCommands;
  readonly views: Pick<WiredImpViews, 'toSeenImp' | 'readBaseViews'>;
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

  const readSeen = async (read: Promise<ImpRecord>) => {
    const record = await read;

    return wiring.views.toSeenImp(record);
  };

  return {
    clock,
    begin: wiring.governed.beginner.begin,
    readBaseViews: wiring.views.readBaseViews,
    readViewImps: core.readViewImps,
    findParked: imps.findParked,
    readAddresses: async (imp) => {
      const shares = await readShares(
        clock,
        others.flatMap((part) => {
          const listAddresses = part.listAddresses;

          return listAddresses === undefined
            ? []
            : [{ name: part.name, read: () => listAddresses(imp) }];
        }),
      );

      return { addresses: shares.values.flat(), missing: shares.missing };
    },
    explainAwake: async (imp) => {
      for (const part of others) {
        const answer = await part.explainAwake?.(imp);

        if (answer !== undefined && answer !== null) {
          return answer;
        }
      }

      return null;
    },
    readColdReasons: async (imp) => {
      if (imp.state !== 'sleeping') {
        return [];
      }

      const status = await imps.readBootStatus(imp);

      return status.nextBootReason === undefined ? [] : [status.nextBootReason];
    },
    readFields: makeImpFieldReader(publicParts, others, clock),
    commands: {
      listImps: async (sight) => {
        const listed = await imps.listImps((imp) =>
          isImpVisible(sight.caller.principal, toImpAttributes(imp), 'read', sight.nowMs),
        );

        return listed.map((imp) => wiring.views.toSeenImp(imp));
      },
      readImp: (ask) =>
        readSeen(imps.readImp({ kind: 'resolved', imp: ask.call.imp, reference: ask.reference })),
      createImp: makeCallerCreate({
        ...wiring.governed,
        db: core.db,
        now: clock.now,
        images: wiring.storedImages,
        networks: wiring.networks,
      }),
      startImp: (ask) => readSeen(imps.startImp(toTarget(ask))),
      wakeImp: (ask, restartError) => readSeen(imps.wakeImp(toTarget(ask), restartError)),
      stopImp: (ask, isForced) => readSeen(imps.stopImp(toTarget(ask), isForced)),
      sleepImp: (ask, isForced) => readSeen(imps.sleepImp(toTarget(ask), isForced)),

      // it decides on the old place of the imp and on the new one itself, from the caller alone
      updateImp: async (ask, change) => {
        const updated = await imps.updateImp(
          {
            kind: 'resolved',
            imp: ask.call.imp,
            reference: ask.reference,
            caller: buildTargetCaller(ask.call.caller.principal),
          },
          change,
        );

        return { ...updated, imp: wiring.views.toSeenImp(updated.imp) };
      },
      resizeDisk: (ask, diskMib) => readSeen(imps.resizeDisk(toTarget(ask), diskMib)),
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
