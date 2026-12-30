import { match } from 'ts-pattern';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { NextChange } from './build-next-changes';
import { toLoggedImp } from './read-logged-imps';
import type { LoggedImp } from './read-logged-imps';

// An imp as it was at an event, from its record now and its first change after the event. Null when
// they don't say where the imp was. An update may have replaced the labels, and the log keeps only
// the new ones, so the imp then has none.
export function pickImpAtEvent(
  record: Readonly<ImpRecord>,
  next: Readonly<NextChange>,
): LoggedImp | null {
  const current = toLoggedImp(record);

  if (current.isHidden) {
    return current;
  }

  if (next.kind === 'unknown') {
    return null;
  }

  if (next.change === undefined) {
    return current;
  }

  const attributes = toLoggedImp(next.change.imp).attributes;

  return match(next.change)
    .with({ ev: 'ImpChanged', reason: 'updated' }, (update) => {
      const project = findEarlierProject(attributes, update.fromHostLabel);

      return project === undefined
        ? null
        : { ...current, attributes: { ...attributes, project, labels: {} } };
    })
    .otherwise(() => ({ ...current, attributes }));
}

interface PlacedName {
  readonly name: string;
  readonly project: string | null;
}

function findEarlierProject(
  imp: PlacedName,
  fromHostLabel: string | undefined,
): string | null | undefined {
  if (fromHostLabel === undefined) {
    return imp.project;
  }

  if (fromHostLabel === imp.name) {
    return null;
  }

  const prefix = `${imp.name}--`;

  return fromHostLabel.startsWith(prefix) ? fromHostLabel.slice(prefix.length) : undefined;
}
