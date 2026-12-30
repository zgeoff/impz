import type { Config } from '../config';
import type { Files } from '../core/files/types';
import type { Trx } from '../core/tables/types';
import { createSessions } from '../features/sessions/create-sessions';
import type { SessionsDeps } from '../features/sessions/create-sessions';
import type { ImpQueries } from '../platform/db/open-database';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { requireImpChange } from '../services/access/principal/require-imp-change';
import { sendActivity, sendSessionKill } from '../vm/agent-client/send-agent-request';
import type { ProgramRuntime } from '../vm/guest-channels/types';
import { buildSleepTag } from '../vm/sleep/build-sleep-tag';
import { readTaggedArtifact } from '../vm/storage/artifacts/read-tagged-artifact';
import type { ImpdDeps } from './impd-deps';

type SessionTables = Pick<
  SessionsDeps,
  'openTables' | 'transact' | 'writeImp' | 'readImp' | 'readSleep' | 'followImps'
>;

export type SessionsAssembly = Omit<
  SessionsDeps,
  keyof SessionTables | 'now' | 'askSessions' | 'endSession' | 'checkExec'
>;

interface SessionCore extends Pick<SessionTables, 'openTables' | 'transact'> {
  readonly imps: Pick<SessionTables, 'writeImp' | 'readImp' | 'followImps'>;
  readonly programRuntime: Pick<ProgramRuntime, 'findPaths'>;
  readonly readLegacyQueries: (trx: Trx) => ImpQueries;
}

export interface SessionRuntime {
  readonly openGuest: SessionsAssembly['runtime']['openGuest'];
  readonly dialImp: SessionsAssembly['runtime']['dial'];
}

export function createSessionsLink(
  config: Config,
  deps: Pick<ImpdDeps, 'storage' | 'clock' | 'imps'>,
  readImps: () => SessionRuntime,
  readFiles: () => Pick<Files, 'withRoom'>,
): SessionsAssembly {
  return {
    dataDir: config.dataDir,
    limits: config.sessionLog,
    runtime: {
      openGuest: (target, use) => readImps().openGuest(target, use),
      dial: (imp) => readImps().dialImp(imp),
      findPaths: deps.storage.resolveImpPaths,
    },
    withRoom: (bytes, work) => readFiles().withRoom(bytes, work),
    startTimer: deps.clock.schedule,
    ...(deps.imps?.openTap === undefined ? {} : { openTap: deps.imps.openTap }),
    ...(deps.imps?.createLog === undefined ? {} : { createLog: deps.imps.createLog }),
  };
}

export function assembleSessions(core: SessionCore, now: () => number, options?: SessionsAssembly) {
  return createSessions({
    ...core.imps,
    openTables: core.openTables,
    transact: core.transact,
    readSleep: async (id, trx) => {
      const artifact = await readTaggedArtifact(core.readLegacyQueries(trx), buildSleepTag(id));

      return artifact?.kind === 'sleep' ? artifact : undefined;
    },
    now,
    askSessions: (dial, signal) => sendActivity(dial, 1000, signal),
    endSession: sendSessionKill,
    checkExec: (reference) => (live, imp) => {
      requireImpChange(live, {
        current: toImpAttributes(imp),
        becomes: null,
        reference,
        scope: 'exec',
      });
    },
    dataDir: '.',
    limits: {
      generationMaxBytes: 16 * 1024 * 1024,
      impMaxBytes: 64 * 1024 * 1024,
      impMaxLive: 8,
      maxAgeMs: 604_800_000,
    },
    runtime: {
      findPaths: core.programRuntime.findPaths,
      dial: () => {
        throw new Error('No guest runtime');
      },
      openGuest: () => Promise.reject(new Error('No guest runtime')),
    },
    withRoom: (_bytes, work) => work(),
    ...options,
  });
}
