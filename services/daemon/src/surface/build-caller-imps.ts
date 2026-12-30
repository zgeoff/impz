import type { Imp, ImpAttributes } from '@impz/api';
import type { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { PartAccess } from '../api/types';
import type { ImpService } from '../imps/imps/imp-service';
import type { Principal } from '../platform/caller/types';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { isInventoryBuilder } from '../platform/db/to-imp-claim';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import type { Access } from '../services/access/types';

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

interface CallerImpDeps {
  readonly access: Pick<Access, 'buildCaller' | 'isImpVisible'>;
  readonly imps: Pick<ImpService, 'listImps' | 'listImpRecords'>;
}

export function buildCallerImps(
  deps: CallerImpDeps,
  readViewImps: PartAccess['readViewImps'],
  readFields: ReturnType<typeof makeImpFieldReader>,
): CallerImps {
  const access = deps.access;
  const imps = deps.imps;

  const canReadImp: CallerImps['canReadImp'] = (viewer, imp) =>
    access.isImpVisible(viewer.principal, imp, 'read', viewer.nowMs);

  const listCallerImps = async (sight: Readonly<Sight>, builders = true) => {
    const listed = await imps.listImps(
      (imp) => (builders || imp.kind !== 'builder') && canReadImp(sight, toImpAttributes(imp)),
      builders,
    );

    // read after the list, so an imp that was destroyed since has no record and drops out
    const records = await imps.listImpRecords();

    const byID = new Map(
      records
        .filter(
          (record) => record.claim?.isHidden !== true || (builders && isInventoryBuilder(record)),
        )
        .map((record) => [record.id, toImpAttributes(record)]),
    );

    return listed.filter((imp) => {
      const attributes = byID.get(imp.id);

      return attributes !== undefined && canReadImp(sight, attributes);
    });
  };

  const readCallerImps = async (viewer: Readonly<Viewer>, shown: readonly Imp[]) => {
    if (shown.length === 0) {
      return [];
    }

    const records = await readViewImps(shown.map((imp) => imp.id));

    const visible = records.filter(
      (imp) =>
        (imp.claim?.isHidden !== true || isInventoryBuilder(imp)) &&
        canReadImp(viewer, toImpAttributes(imp)),
    );

    const permissions = new Map<string, boolean>(
      visible.map((imp) => [
        imp.id,
        access.isImpVisible(viewer.principal, toImpAttributes(imp), 'exec', viewer.nowMs),
      ]),
    );

    const views = shown.flatMap((imp) => {
      const canExec = permissions.get(imp.id);

      return canExec === undefined ? [] : [{ ...imp, canExec }];
    });

    if (!readFields) {
      return views;
    }

    const enriched = await readFields(
      views,
      visible,
      access.buildCaller({
        principal: viewer.principal,
        ended: viewer.ends ?? new AbortController().signal,
      }),
    );

    const byID = new Map(enriched.map((imp) => [imp.id, imp]));

    return views.map((imp) => byID.get(imp.id) ?? imp);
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

  return { canReadImp, listCallerImps, readCallerImps, readCallerImp };
}
