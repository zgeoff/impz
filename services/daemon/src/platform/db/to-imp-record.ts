import { LabelsSchema, PublicAuthSchema } from '@impz/api';
import type { PrincipalId, PublicAuth } from '@impz/api';
import type { Selectable } from 'kysely';
import type { DB } from './db';
import type { ImpRecord } from './list-imps';
import { parseServicePorts } from './service-ports-schema';
import { isInventoryBuilder, toImpClaim } from './to-imp-claim';
import { toMoveClaim, toMoveState } from './to-move-claim';

type ImpRow = Selectable<DB['imps']>;

export function toImpRecord(row: Readonly<ImpRow>): ImpRecord {
  const claim = toImpClaim(row);
  const move = toMoveClaim(claim);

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
    isTrustPending: row.trust_pending === 1,
    isBackedUp: row.backup !== 0,
    publicAuth: findPublicAuth(row),
    moveState: toMoveState(claim),
    moveTicketId: move?.phase === 'arriving' ? move.identity : null,
    ...(claim !== undefined && { claim }),
    jailUid: row.jail_uid,
    owner: toOwner(row),
    project: row.project,
    labels: LabelsSchema.parse(JSON.parse(row.labels)),
    servicePorts: parseServicePorts(row.service_ports),
  };
}

function toDate(durationMs: number | null): Date | null {
  return durationMs === null ? null : new Date(durationMs);
}

// a value impd did not write reads as tailnet-only: closed, never open
function findPublicAuth(row: Readonly<ImpRow>): PublicAuth | null {
  const auth = PublicAuthSchema.safeParse(row.public_auth);

  return row.exposure === 'public' && auth.success ? auth.data : null;
}

function toOwner(row: Readonly<ImpRow>): PrincipalId | null {
  return row.owner_iss === null || row.owner_sub === null
    ? null
    : { iss: row.owner_iss, sub: row.owner_sub };
}
