import { existsSync } from 'node:fs';
import type { ImpID } from '../../core/tables/types';
import type { LogStore } from '../../features/sessions/types';
import { isAgentLogIdentity } from '../../vm/agent-client/is-agent-log-identity';
import {
  createGenerationLog,
  loadGenerationLog,
  readGenerationMeta,
  readStoredGenerationMeta,
} from './create-generation-log';
import { createSessionFolders } from './create-session-folders';
import {
  countStoredSegmentBytes,
  getGenerationDir,
  probeTombstone,
  pruneTombstones,
  readImpMetas,
  readSessionLogRange,
  removeEmptyDirs,
  removeExpiredLogs,
  removeGenerationDir,
  writeTombstone,
} from './read-session-log-range';

interface ImpFolders {
  readonly directory: string;

  // where an impd kept an imp's logs before each had a folder with a name of its own
  readonly sessionLogsDir: string;
}

export function createSessionLogStore(
  dataDir: string,
  findPaths: (id: ImpID) => ImpFolders,
): LogStore {
  const folders = createSessionFolders(dataDir);

  return {
    locateFolder: folders.locateFolder,
    prepareFolder: (id, folder) => {
      folders.prepareFolder(findPaths(id).directory, folder);
    },
    adoptFolder: (id, proposed) => folders.adopt(findPaths(id).sessionLogsDir, proposed),
    listFolders: folders.listFolders,
    removeOrphans: folders.removeOrphans,
    isLogIdentity: (identity) =>
      isAgentLogIdentity({
        generation: identity.executionGeneration,
        session: identity.session,
        bootId: identity.bootId,
      }),
    locateLog: getGenerationDir,
    createLog: createGenerationLog,
    loadLog: loadGenerationLog,
    probeLog: (directory, generation) => existsSync(getGenerationDir(directory, generation)),
    readMeta: readGenerationMeta,
    readStoredMeta: readStoredGenerationMeta,
    readImpMetas,
    countStoredBytes: countStoredSegmentBytes,
    readRange: readSessionLogRange,
    removeLog: removeGenerationDir,
    removeExpiredLogs,
    removeEmptyFolders: removeEmptyDirs,
    writeTombstone,
    probeTombstone,
    pruneTombstones,
  };
}
