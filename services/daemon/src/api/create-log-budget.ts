import type { ImageBuildLog } from '@impz/api';

export const BUILD_LOG_QUEUE_MAX_BYTES = 1024 ** 2;

export type LogLine = Pick<ImageBuildLog, 'text' | 'droppedLines'>;

export interface LogBudget {
  readonly admit: (line: string, hasRoom: boolean) => LogLine[];

  readonly drain: () => LogLine[];
}

export function createLogBudget(): LogBudget {
  const state = { dropped: 0 };

  // The text says it too, so a client that prints each line shows the gap.
  const drain = (): LogLine[] => {
    const droppedLines = state.dropped;

    if (droppedLines === 0) {
      return [];
    }

    const count = droppedLines === 1 ? '1 line' : `${String(droppedLines)} lines`;
    const text = `imp: ${count} of build output dropped: the client read them more slowly than the build wrote them`;

    state.dropped = 0;

    return [{ text, droppedLines }];
  };

  return {
    admit: (line, hasRoom) => {
      if (!hasRoom) {
        state.dropped += 1;

        return [];
      }

      return [...drain(), { text: line, droppedLines: 0 }];
    },
    drain,
  };
}
