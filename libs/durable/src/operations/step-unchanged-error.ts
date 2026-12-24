import { OperationStepError } from './operation-step-error';

// A final step's own word that its effect never happened, which is the one failure that undoes the
// operation once that step has started
export class StepUnchangedError extends OperationStepError {
  override name = 'StepUnchangedError';

  constructor(message: string) {
    super('unchanged', message);
  }
}
