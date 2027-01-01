import { LabelsSchema } from '@impz/api';
import type { TableRow } from '../../platform/db/table-row';
import type { ImpRecord } from './list-imps';
import { parseServicePorts } from './service-ports-schema';
import { isInventoryBuilder, toImpClaim } from './to-imp-claim';
import { toImpOwner } from './to-imp-owner';

export function toImpRecord(row: Readonly<TableRow<'imps'>>): ImpRecord {
  const claim = toImpClaim(row);

  return {
    id: row.id,
    name: row.name,
    imageName: row.image_name,
    imageArtifactId: row.image_artifact_id,
    imageDigest: row.image_digest,
    state: row.state,
    kind: isInventoryBuilder({ id: row.id, claim }) ? 'builder' : 'user',
    vcpus: row.vcpus,
    memoryMib: row.memory_mib,
    maxMemoryMib: row.max_memory_mib ?? row.memory_mib,
    slot: row.slot,
    ip: row.ip,
    createdAt: new Date(row.created_at),
    lastActiveAt: new Date(row.last_active_at),
    lastRequestAt: toDate(row.last_request_at),
    sleptAt: toDate(row.slept_at),
    holdUntil: toDate(row.hold_until),
    error: row.error,
    hasOopsHold: row.oops_hold === 1,
    oopsBootId: row.host_fault_boot_id,
    diskChangedAtMs: row.vm_id === null && row.state !== 'running' ? row.disk_changed_at_ms : null,
    vmId: row.vm_id,
    firecrackerVersion: row.firecracker_version,
    httpPort: row.http_port,
    diskBytes: row.disk_bytes,
    isDiskGrowPending: row.disk_grow_pending === 1,
    cpu: { limit: row.cpu_limit, weight: row.cpu_weight },
    wakeCount: row.wake_count,
    awakeMs: row.awake_ms,
    awakeSince: toDate(row.awake_since),
    isIdentityResetPending: row.identity_reset_pending === 1,
    isBackedUp: row.backup !== 0,
    ...(claim !== undefined && { claim }),
    jailUid: row.jail_uid,
    owner: toImpOwner(row.owner_iss, row.owner_sub),
    project: row.project,
    labels: LabelsSchema.parse(JSON.parse(row.labels)),
    servicePorts: parseServicePorts(row.service_ports),
  };
}

function toDate(durationMs: number | null): Date | null {
  return durationMs === null ? null : new Date(durationMs);
}
