import { parseImpRef } from '@impz/api';
import type { ImpEvent } from '@impz/api';
import { P, match } from 'ts-pattern';

// An event names its imp by the plain name, with no project, so a project/name follows the imps of
// that name in any project. An ID follows the name its imp events carry, which the snapshot at the
// start of a stream gives first.
export function createEventFilter(reference: string | undefined): (event: ImpEvent) => boolean {
  const ref = reference === undefined ? undefined : parseImpRef(reference);

  const followed: { name: string | null } = {
    name: ref?.kind === 'name' ? ref.name : null,
  };

  return (event) =>
    match(event)
      .with({ ev: 'Position' }, () => false)
      .with({ ev: 'Reset' }, () => true)
      .with({ ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved') }, (changed) => {
        if (reference === undefined) {
          return true;
        }

        if (ref?.kind === 'id' && changed.imp.id === ref.id) {
          followed.name = changed.imp.name;

          return true;
        }

        return ref?.kind === 'name' && changed.imp.name === ref.name;
      })
      .with(
        {
          ev: P.union('CheckpointAdded', 'CheckpointRemoved', 'GovernorDecision', 'AgentExec'),
        },
        (named) =>
          reference === undefined || (followed.name !== null && named.name === followed.name),
      )
      .otherwise(() => false);
}
