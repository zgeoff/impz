import {
  buildAgentOutdatedError,
  buildAgentUnknownError,
  hasFeature,
} from '../agent-client/build-agent-outdated-error';
import type { AgentFeature } from '../agent-client/build-agent-outdated-error';
import type { ImpPaths } from '../storage/build-imp-paths';
import { readVmIdentity } from './vm-identity';

export function requireFeature(paths: ImpPaths, feature: AgentFeature): void {
  const agentVersion = readVmIdentity(paths)?.agentVersion;

  if (!hasFeature(agentVersion, feature)) {
    throw agentVersion === undefined
      ? buildAgentUnknownError(feature)
      : buildAgentOutdatedError(feature);
  }
}
