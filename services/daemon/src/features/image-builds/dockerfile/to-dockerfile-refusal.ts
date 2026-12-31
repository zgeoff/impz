import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import { DockerfileError } from './dockerfile-error';

// throws any other error again
export function toDockerfileRefusal(error: unknown): Refused {
  if (!(error instanceof DockerfileError)) {
    throw error;
  }

  return buildRefused('BAD_REQUEST', `the Dockerfile: ${error.message}`);
}
