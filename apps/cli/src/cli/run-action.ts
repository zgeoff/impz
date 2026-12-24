import {
  MissingFeatureError,
  ORPCError,
  OperationError,
  formatValidationIssues,
  readErrorStatus,
} from '@impz/client';
import { loadCliConfig } from '../config/cli-config';
import type { CliConfig } from '../config/cli-config';
import { createImpClient } from '../config/create-imp-client';
import type { ImpClient } from '../config/create-imp-client';
import type { ImpzExtension } from './build-impz-plugin';
import { RefusedError } from './refused-error';

const TOKEN_HINT =
  'unauthorized: set IMP_TOKEN to the token from <IMP_DATA_DIR>/token, or run impz login <url>';

export async function runAction(
  impz: ImpzExtension,
  action: (client: ImpClient, config: CliConfig) => Promise<void>,
): Promise<void> {
  const config = loadCliConfig(impz.io.env, impz.host, impz.io.printError);

  try {
    await action(createImpClient(config), config);
  } catch (error) {
    throw toCallError(error, config);
  }
}

export function toCallError(error: unknown, config: CliConfig): unknown {
  if (error instanceof ORPCError && readErrorStatus(error) === 401) {
    return new RefusedError('UNAUTHORIZED', formatUnauthorized(config), { cause: error });
  }

  return error;
}

export function formatError(error: unknown, config: CliConfig | null = null): string {
  if (error instanceof ORPCError) {
    if (readErrorStatus(error) === 401) {
      return formatUnauthorized(config);
    }

    const code = String(error.code);
    const issues = code === 'BAD_REQUEST' ? formatValidationIssues(error.data) : '';

    return `${code}: ${error.message}${issues}`;
  }

  if (error instanceof OperationError) {
    return `${error.code}: ${error.message}`;
  }

  if (error instanceof MissingFeatureError) {
    return `${error.message}. Upgrade impd, or use an older imp CLI`;
  }

  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

export function formatUnauthorized(config: CliConfig | null): string {
  if (config?.host === null || config?.host === undefined) {
    return TOKEN_HINT;
  }

  return `unauthorized: ${config.host} (${config.url}) refused the token; run impz login ${config.url} --name ${config.host}`;
}
