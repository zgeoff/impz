// How far a dial got when it failed: connecting to the VM's socket, or waiting for the answer to
// its CONNECT.
export type AgentDialStage = 'connecting' | 'awaiting-ok';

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
