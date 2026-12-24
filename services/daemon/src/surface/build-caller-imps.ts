import type { Imp } from '@impz/api';
import { toCoreImpID } from '../core/to-core-imp-id';
import { toCaller } from '../identity/auth/to-caller';
import { findPresentedView } from '../imps/imps/imp-presenter';
import type { ImpService } from '../imps/imps/imp-service';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { Principal } from '../platform/principal/types';

// who a view is for, at the instant it decides
interface Viewer {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
}

type Sight = Pick<Viewer, 'principal' | 'nowMs'>;

export interface CallerImps {
  readonly listCallerImps: (sight: Readonly<Sight>) => Promise<Imp[]>;
  readonly readCallerImps: (viewer: Readonly<Viewer>, imps: readonly Imp[]) => Promise<Imp[]>;
  readonly readCallerImp: (viewer: Readonly<Viewer>, imp: Imp | Promise<Imp>) => Promise<Imp>;
}

export function buildCallerImps(
  imps: Pick<ImpService, 'listImps' | 'listImpRecords' | 'readViews'>,
): CallerImps {
  const listCallerImps = async (sight: Readonly<Sight>) => {
    const listed = await imps.listImps();

    // read after the list, so an imp that was destroyed since has no record and drops out
    const records = await imps.listImpRecords();

    const byID = new Map(records.map((record) => [record.id, toImpAttributes(record)]));

    return listed.filter((imp) => {
      const attributes = byID.get(imp.id);

      return (
        attributes !== undefined && isImpVisible(sight.principal, attributes, 'read', sight.nowMs)
      );
    });
  };

  const readCallerImps = async (viewer: Readonly<Viewer>, shown: readonly Imp[]) => {
    const unread = shown.filter((imp) => findPresentedView(imp) === undefined);

    const showUnread =
      unread.length === 0 ? null : await imps.readViews(unread.map((imp) => toCoreImpID(imp.id)));

    const caller = toCaller(viewer.principal, viewer.nowMs);

    return shown.map((imp) => ({
      ...imp,
      ...(findPresentedView(imp) ?? showUnread)?.(
        { id: toCoreImpID(imp.id), name: imp.name },
        caller,
      ),
    }));
  };

  const readCallerImp = async (viewer: Readonly<Viewer>, imp: Imp | Promise<Imp>) => {
    const [shown] = await readCallerImps(viewer, [await imp]);

    if (shown === undefined) {
      throw new Error('an imp went missing on its way out');
    }

    return shown;
  };

  return { listCallerImps, readCallerImps, readCallerImp };
}
