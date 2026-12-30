import type { HeldRecord } from '../../core/turns/types';
import { buildInvalidStateError } from '../../platform/errors/build-not-found-error';
import { resolveForkInput } from './resolve-fork-input';
import type { ForkRequest, LiveForkDeps } from './types';

// The input for a fork of the imp itself, whose service addresses stay as they are while `hold` is
// open
export async function resolveLiveForkInput(
  deps: LiveForkDeps,
  request: Readonly<ForkRequest>,
  imp: HeldRecord,
  hold: DisposableStack,
): ReturnType<typeof resolveForkInput> {
  if (imp.state === 'creating') {
    throw buildInvalidStateError(imp.state, ['running', 'sleeping', 'stopped', 'error'], 'fork');
  }

  const servicePorts =
    deps.holdServicePorts === null ? imp.servicePorts : await deps.holdServicePorts(imp.id, hold);

  return resolveForkInput(deps.db, request, imp, servicePorts);
}
