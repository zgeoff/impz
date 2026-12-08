import type { AgentDialStage } from '../imps-contract/agent-dial-error';

export class AgentConnectTimeoutError extends Error {
  override readonly name = 'AgentConnectTimeoutError';

  readonly timeoutMs: number;

  // what the dial reports about where it stopped, when it reports anything
  readonly stage: AgentDialStage | null;

  readonly elapsedMs: number | null;

  constructor(
    timeoutMs: number,
    dialed: Readonly<{ stage: AgentDialStage; elapsedMs: number }> | null,
  ) {
    const reached =
      dialed === null
        ? ''
        : ` (the dial was at the ${dialed.stage} stage after ${String(dialed.elapsedMs)} ms)`;

    super(`agent connection timed out after ${String(timeoutMs)} ms${reached}`);

    this.timeoutMs = timeoutMs;
    this.stage = dialed?.stage ?? null;
    this.elapsedMs = dialed?.elapsedMs ?? null;
  }
}
