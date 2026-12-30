import { basename } from 'node:path';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../../platform/process/keyed-mutex';
import type { SessionLogState } from './create-session-log-state';
import { countLogBytes, readStoredGenerationMeta } from './generation-log';
import {
  countStoredSegmentBytes,
  readImpMetas,
  removeGenerationDir,
} from './read-session-log-range';
import type { LiveLog } from './session-log-machine';
import type { SessionLogImp } from './session-log-service';

export type AppendToLog = (
  imp: SessionLogImp,
  entry: LiveLog,
  data: Uint8Array,
  life: number,
) => Promise<boolean>;

export function makeAppendToLog(state: SessionLogState, maxBytes: number): AppendToLog {
  const writes = buildKeyedMutex();

  const readUsage = (imp: SessionLogImp) => {
    let unclassified = false;
    let unclassifiedBytes = 0;

    const metas = readImpMetas(imp.sessionLogsDir, state.readLive(imp.id), (directory) => {
      try {
        const meta = readStoredGenerationMeta(directory);

        if (meta?.executionGeneration === basename(directory)) {
          return meta;
        }
      } catch (error) {
        state.printError(imp, error);

        unclassified = true;
      }

      const bytes = countStoredSegmentBytes(directory);

      unclassified ||= bytes > 0;
      unclassifiedBytes += bytes;

      return null;
    });

    return {
      metas,
      unclassified,
      total: metas.reduce((bytes, meta) => bytes + countLogBytes(meta), unclassifiedBytes),
    };
  };

  const freeRoom = async (imp: SessionLogImp, requested: number, life: number): Promise<number> => {
    const usage = readUsage(imp);
    let total = usage.total;
    let unclassified = usage.unclassified;

    if (total + requested <= maxBytes) {
      return requested;
    }

    const ended = usage.metas
      .filter((meta) => meta.state === 'ended')
      .toSorted((left, right) => (left.endedAt ?? 0) - (right.endedAt ?? 0));

    for (const meta of ended) {
      removeGenerationDir(imp.sessionLogsDir, meta.executionGeneration);

      total -= countLogBytes(meta);

      if (total + requested <= maxBytes) {
        return requested;
      }
    }

    while (total + requested > maxBytes && !state.isForgotten(imp.id, life)) {
      const [largest] = state
        .listLive(imp.id)
        .filter(
          (entry) =>
            entry.directory === imp.sessionLogsDir && entry.log.readMeta().segments.length > 1,
        )
        .toSorted(
          (left, right) => countLogBytes(right.log.readMeta()) - countLogBytes(left.log.readMeta()),
        );

      if (largest === undefined) {
        break;
      }

      const removed = await largest.log.removeOldestSegment();

      if (!removed) {
        break;
      }

      const updated = readUsage(imp);

      total = updated.total;
      unclassified = updated.unclassified;
    }

    if (unclassified && total + requested > maxBytes) {
      throw new Error('session log: unreadable metadata prevents reclaiming space');
    }

    return Math.max(0, Math.min(requested, maxBytes - total));
  };

  return (imp, entry, data, life) => {
    const isCurrent = () =>
      !state.isForgotten(imp.id, life) && state.isCurrent(entry) && !state.isDropped(entry.key);

    return writes.runExclusive(imp.sessionLogsDir, async () => {
      let remaining = data;

      while (remaining.byteLength > 0 && isCurrent()) {
        const room = await entry.log.prepareAppend();

        if (room === 0 || !isCurrent()) {
          return false;
        }

        const requested = Math.min(remaining.byteLength, room);

        const available = await freeRoom(imp, requested, life);

        if (!isCurrent()) {
          return false;
        }

        if (available === 0) {
          getImpdLogger('session').info(
            'imp {id}: stopped the log of session {session}: its logs reached IMP_SESSION_LOG_IMP_MAX_MIB',
            { id: imp.id, session: entry.session },
          );

          state.send({ type: 'log.stop', entry });

          await entry.log.stop('imp_limit');

          return false;
        }

        await entry.log.append(remaining.subarray(0, available));

        remaining = remaining.subarray(available);
      }

      return isCurrent();
    });
  };
}
