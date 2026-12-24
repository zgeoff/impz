import type { RunnableStep, StepOutput } from './define-operation';
import type { OperationStep } from './read-operation';

// Where a new operation gets its ID. An ID sorts by the time it was made, so the source takes that
// time.
export interface OperationIdSource {
  readonly next: (nowMs: number) => string;
}

interface NextStep<TTrx> {
  readonly step: OperationStep;
  readonly runnable: RunnableStep<TTrx>;
}

export interface FinishedStep<TTrx> {
  readonly step: OperationStep;
  readonly output: StepOutput<TTrx> | undefined;
  readonly next: NextStep<TTrx> | undefined;

  // whether the step is the final one or comes after it, so a commit that fails never undoes it
  readonly isOneWay: boolean;
}
