import type { Imp, ImpAttributes } from '@impz/api';
import type { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { Caller, PartAccess, PartCaller } from '../api/types';
import type { ImpService } from '../imps/imps/imp-service';
import type { Principal } from '../platform/caller/types';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import { listCallerImps } from '../services/access/list-caller-imps';
import { isImpVisible } from '../services/access/principal/is-imp-visible';

interface Viewer {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
  readonly ends?: AbortSignal | null;
}

type Sight = Pick<Viewer, 'principal' | 'nowMs'>;

export interface CallerImps {
  readonly canReadImp: (viewer: Readonly<Sight>, imp: Readonly<ImpAttributes>) => boolean;
  readonly listCallerImps: (sight: Readonly<Sight>, builders?: boolean) => Promise<Imp[]>;
  readonly readCallerImps: (viewer: Readonly<Viewer>, imps: readonly Imp[]) => Promise<Imp[]>;
  readonly readCallerImp: (
    viewer: Readonly<Viewer>,
    imp: Imp | Promise<Imp>,
    reference?: string,
  ) => Promise<Imp>;
}

export function buildCallerImps(
  imps: Pick<ImpService, 'listImps' | 'listImpRecords'>,
  readViewImps: PartAccess['readViewImps'],
  fields: {
    readonly read: NonNullable<ReturnType<typeof makeImpFieldReader>>;
    readonly buildPartCaller: (caller: Caller) => PartCaller;
  } | null,
): CallerImps {
  const readCallerImps = async (viewer: Readonly<Viewer>, shown: readonly Imp[]) => {
    if (shown.length === 0) {
      return [];
    }

    const records = await readViewImps(shown.map((imp) => imp.id));

    const visible = records.filter(
      (imp) => imp.claim?.isHidden !== true && canReadImp(viewer, toImpAttributes(imp)),
    );

    const permissions = new Map<string, boolean>(
      visible.map((imp) => [
        imp.id,
        isImpVisible(viewer.principal, toImpAttributes(imp), 'exec', viewer.nowMs),
      ]),
    );

    const views = shown.flatMap((imp) => {
      const canExec = permissions.get(imp.id);

      return canExec === undefined ? [] : [{ ...imp, canExec }];
    });

    if (!fields) {
      return views;
    }

    return fields.read(
      views,
      visible,
      fields.buildPartCaller({
        principal: viewer.principal,
        ended: viewer.ends ?? new AbortController().signal,
      }),
    );
  };

  const readCallerImp = async (
    viewer: Readonly<Viewer>,
    imp: Imp | Promise<Imp>,
    reference?: string,
  ) => {
    const original = await imp;
    const [shown] = await readCallerImps(viewer, [original]);

    if (shown === undefined) {
      throw buildNotFoundError('imp', reference ?? original.id);
    }

    return shown;
  };

  return {
    canReadImp,
    listCallerImps: (sight, builders) => listCallerImps(imps, sight, builders),
    readCallerImps,
    readCallerImp,
  };
}

function canReadImp(viewer: Readonly<Sight>, imp: Readonly<ImpAttributes>): boolean {
  return isImpVisible(viewer.principal, imp, 'read', viewer.nowMs);
}
