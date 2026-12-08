import { isImpdError } from '../../platform/errors/impd-error';

// whether the error says that no imp of this name or ID exists
export function isImpNotFound(error: unknown): boolean {
  if (!isImpdError(error, 'NOT_FOUND')) {
    return false;
  }

  const data: unknown = error.data;

  return typeof data === 'object' && data !== null && Reflect.get(data, 'kind') === 'imp';
}
