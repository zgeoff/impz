import { parseImpRef } from '@impz/api';
import type { Imp, ImpEvent, ImpRef } from '@impz/api';
import { P, match } from 'ts-pattern';

// A watch by name or project/name learns the imp's ID from the snapshot at the start of a stream,
// and holds back the events that name an imp by ID until then.
export function createEventFilter(reference: string | undefined): (event: ImpEvent) => boolean {
  const ref = reference === undefined ? undefined : parseImpRef(reference);
  const followed: { id: string | null } = { id: ref?.kind === 'id' ? ref.id : null };

  return (event) =>
    match(event)
      .with({ ev: 'Position' }, () => false)
      .with({ ev: 'Reset' }, () => true)
      .with({ ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved') }, (changed) => {
        if (reference === undefined) {
          return true;
        }

        if (ref === null || ref === undefined || !isNamedBy(ref, changed.imp)) {
          return changed.imp.id === followed.id;
        }

        followed.id = changed.imp.id;

        return true;
      })
      .with(
        {
          ev: P.union('CheckpointAdded', 'CheckpointRemoved', 'GovernorDecision', 'AgentExec'),
        },
        (named) =>
          reference === undefined ||
          (followed.id !== null && named.impId !== undefined && named.impId === followed.id),
      )
      .otherwise(() => false);
}

function isNamedBy(ref: Readonly<ImpRef>, imp: Readonly<Imp>): boolean {
  return match(ref)
    .with({ kind: 'id' }, (byID) => imp.id === byID.id)
    .with(
      { kind: 'name' },
      (byName) => imp.name === byName.name && (imp.project ?? null) === byName.project,
    )
    .exhaustive();
}
