import type { ImpRecord } from '../platform/db/list-imps';

// An imp of the host as backups asks about it
export function toBackupHostImp(imp: ImpRecord) {
  return {
    id: imp.id,
    name: imp.name,
    project: imp.project,
    servicePorts: imp.servicePorts,
    state: imp.state,
    error: imp.error,
    isBackedUp: imp.isBackedUp,
    isAtRest: imp.state !== 'running' && imp.vmId === null,
    isHidden: imp.claim?.isHidden === true,
  };
}
