import type { Operation } from './read-operation';

interface CutDefinition {
  readonly isStopWork?: true;
}

// Tells the work that a stop of the program cuts, and keeps the targets of what it left open
export function createStopCuts(
  stopping: AbortSignal | undefined,
  definitions: ReadonlyMap<string, CutDefinition>,
) {
  const targets = new Set<string>();

  return {
    isCut: (operation: Pick<Operation, 'kind'>): boolean =>
      stopping?.aborted === true && definitions.get(operation.kind)?.isStopWork !== true,
    leaveOpen: (operation: Pick<Operation, 'targetId'>): void => {
      if (operation.targetId !== null) {
        targets.add(operation.targetId);
      }
    },
    isTargetCut: (targetId: string): boolean => targets.has(targetId),
  };
}
