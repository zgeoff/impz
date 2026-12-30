import { FILES_GUEST_DIR } from '@impz/api';
import type { CheckedTarget } from '../../core/write-imp/ask';
import { buildAgentOutdatedApiError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import { isAgentError } from '../../vm/agent-client/is-agent-error';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';

interface FileApi {
  readonly writeFile: (
    target: CheckedTarget,
    path: string,
    content: string,
  ) => Promise<{ readonly path: string }>;
  readonly removeFile: (
    target: CheckedTarget,
    path: string,
  ) => Promise<{ readonly removed: boolean }>;
}

interface FileApiParts {
  readonly writeFile: (dial: AgentDial, path: string, data: Uint8Array) => Promise<void>;
  readonly removeFile: (dial: AgentDial, path: string) => Promise<boolean>;
  readonly sendToAgent: <T>(
    target: Readonly<CheckedTarget>,
    send: (dial: AgentDial) => Promise<T>,
    feature: AgentFeature,
  ) => Promise<T>;
}

export function createFileApi(parts: FileApiParts): FileApi {
  return {
    writeFile: async (target, path, content) => {
      const data = new TextEncoder().encode(content);

      await parts
        .sendToAgent(target, (dial) => parts.writeFile(dial, path, data), 'files')
        .catch((error: unknown) => {
          throw toApiError(error);
        });

      return { path: `${FILES_GUEST_DIR}/${path}` };
    },

    removeFile: async (target, path) => {
      const removed = await parts
        .sendToAgent(target, (dial) => parts.removeFile(dial, path), 'files')
        .catch((error: unknown) => {
          throw toApiError(error);
        });

      return { removed };
    },
  };
}

function toApiError(error: unknown): unknown {
  if (isAgentError(error, 'BAD_REQUEST') || isAgentError(error, 'NO_SPACE')) {
    return new ImpdError('BAD_REQUEST', { message: error.detail });
  }

  if (isAgentError(error, 'AGENT_OUTDATED')) {
    return buildAgentOutdatedApiError(error.message);
  }

  return error;
}
