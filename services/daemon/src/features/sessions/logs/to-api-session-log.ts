import type { SessionLog } from '@impz/api';
import type { GenerationMeta } from '../types';
import { countLogBytes } from './count-log-bytes';
import { getGenerationBounds } from './get-generation-bounds';

export function toApiSessionLog(meta: GenerationMeta): SessionLog {
  const bounds = getGenerationBounds(meta);
  const bytes = countLogBytes(meta);

  const isComplete =
    meta.state === 'ended' && meta.end !== undefined && bounds.logStart === 0 && bytes === meta.end;

  return {
    session: meta.session,
    executionGeneration: meta.executionGeneration,
    bootID: meta.bootId,
    state: meta.state,
    logStart: bounds.logStart,
    logEnd: bounds.logEnd,
    bytes,
    ...(meta.end !== undefined && { end: meta.end }),
    ...(meta.exitCode !== undefined && { exitCode: meta.exitCode }),
    complete: isComplete,
    ...(meta.stopped !== undefined && { stopped: meta.stopped }),
    startedAt: new Date(meta.startedAt),
    ...(meta.endedAt !== undefined && { endedAt: new Date(meta.endedAt) }),
  };
}
