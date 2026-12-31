import { OperationStepError } from '@impz/durable';

// A step that needs its slot's lease found it gone, retiring, held by another imp or slot, or
// unreadable. It says nothing about the sleep memory, so a wake that ends with it keeps the memory
// and boots nothing fresh.
export class LeaseLostError extends OperationStepError {
  override name = 'LeaseLostError';

  constructor(message: string, options?: ErrorOptions) {
    super('boot_refused', message, options);
  }
}
