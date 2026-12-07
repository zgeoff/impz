import { parseImpRef } from '@impz/api';
import type { Imp, ImpEvent, ImpRef } from '@impz/api';
import { P, match } from 'ts-pattern';

// A watch by name or project/name learns the imp's ID from the snapshot at the start of a stream,
// and holds back the events that name an imp by ID until then.
export function createEventFilter(reference: string | undefined): (event: ImpEvent) => boolean {
  const ref = reference === undefined ? undefined : parseImpRef(reference);

  const followed: { id: string | null; name: string | null } = {
    id: ref?.kind === 'id' ? ref.id : null,
    name: null,
  };

  return (event) =>
    match(event)
      .with({ ev: 'Position' }, () => false)
      .with({ ev: 'Reset' }, () => true)
      .with({ ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved') }, (changed) => {
        if (reference === undefined) {
          return true;
        }

        const isFollowed =
          changed.imp.id === followed.id ||
          (ref !== null && ref !== undefined && isNamedBy(ref, changed.imp));

        if (isFollowed) {
          followed.id = changed.imp.id;
          followed.name = changed.imp.name;
        }

        return isFollowed;
      })
      .with(
        {
          ev: P.union('CheckpointAdded', 'CheckpointRemoved', 'GovernorDecision', 'AgentExec'),
        },
        (named) => reference === undefined || isOfFollowed(followed, named),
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

// An event from an impd that predates the imp's ID on its events names the imp by its plain name
// alone, which a namesake in another project shares, so it goes to the watch of either.
function isOfFollowed(
  followed: Readonly<{ id: string | null; name: string | null }>,
  named: Readonly<{ name: string; impId?: string | undefined }>,
): boolean {
  return named.impId === undefined
    ? followed.name !== null && named.name === followed.name
    : named.impId === followed.id;
}
