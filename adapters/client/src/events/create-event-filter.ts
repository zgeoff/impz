import { parseImpRef } from '@impz/api';
import type { Imp, ImpEvent, ImpRef } from '@impz/api';
import { P, match } from 'ts-pattern';

interface EventFilter {
  readonly collectImps: (imps: readonly Imp[]) => Imp[];
  readonly isDelivered: (event: ImpEvent) => boolean;
}

// A watch learns the imp's ID and name from a snapshot or from the imp's own events, and holds back
// the events that carry only the imp's name and ID until then.
export function createEventFilter(reference: string | undefined): EventFilter {
  const ref = reference === undefined ? undefined : parseImpRef(reference);

  const followed: { id: string | null; name: string | null } = {
    id: ref?.kind === 'id' ? ref.id : null,
    name: null,
  };

  const isReferenced = (imp: Readonly<Imp>): boolean =>
    ref !== null && ref !== undefined && isNamedBy(ref, imp);

  const isFollowed = (imp: Readonly<Imp>): boolean => imp.id === followed.id || isReferenced(imp);

  const followImp = (imp: Readonly<Imp>): void => {
    followed.id = imp.id;
    followed.name = imp.name;
  };

  // a watch by name follows the next imp to take the name, and a watch by ID keeps its ID
  const dropImp = (): void => {
    followed.id = ref?.kind === 'id' ? ref.id : null;
    followed.name = null;
  };

  return {
    collectImps: (imps) => {
      if (reference === undefined) {
        return [...imps];
      }

      // another imp may have taken the name since the last event, and the watch then follows that one
      const found =
        imps.find((imp) => isReferenced(imp)) ?? imps.find((imp) => imp.id === followed.id);

      dropImp();

      if (found === undefined) {
        return [];
      }

      followImp(found);

      return [found];
    },
    isDelivered: (event) =>
      match(event)
        .with({ ev: P.union('Position', 'Reset') }, () => false)
        .with({ ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved') }, (changed) => {
          if (reference === undefined) {
            return true;
          }

          if (!isFollowed(changed.imp)) {
            return false;
          }

          if (changed.ev === 'ImpRemoved') {
            dropImp();
          } else {
            followImp(changed.imp);
          }

          return true;
        })
        .with(
          {
            ev: P.union(
              'CheckpointAdded',
              'CheckpointRemoved',
              'GovernorDecision',
              'AgentExec',
              'MoveStarted',
              'MoveAborted',
              'broker.setup-failed',
            ),
          },
          (named) => reference === undefined || isOfFollowed(followed, named),
        )
        .otherwise(() => false),
  };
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
