import type { AgentDialStage } from './types';

export class AgentDialError extends Error {
  override readonly name = 'AgentDialError';

  readonly stage: AgentDialStage;

  readonly elapsedMs: number;

  constructor(reason: string, stage: AgentDialStage, elapsedMs: number, cause?: unknown) {
    super(`${reason} (at the ${stage} stage after ${String(elapsedMs)} ms)`, {
      cause,
    });

    this.stage = stage;
    this.elapsedMs = elapsedMs;
  }
}
