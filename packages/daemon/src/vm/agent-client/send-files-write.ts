import { FilesRemovedSchema, OKSchema, decodeAgentMessage } from '@impz/agent-protocol';
import type { AgentDial } from '../imps-contract/agent-dial';
import { handleUnknownOp } from './build-agent-outdated-error';
import { sendAgentRequest } from './send-agent-request';

export async function sendFilesWrite(
  dial: AgentDial,
  path: string,
  data: Uint8Array,
): Promise<void> {
  const response = await sendAgentRequest(dial, { op: 'files.write', path, data }).catch(
    handleUnknownOp('files'),
  );

  decodeAgentMessage(OKSchema, response);
}

export async function sendFilesRemove(dial: AgentDial, path: string): Promise<boolean> {
  const response = await sendAgentRequest(dial, { op: 'files.remove', path }).catch(
    handleUnknownOp('files'),
  );

  return decodeAgentMessage(FilesRemovedSchema, response).removed;
}
