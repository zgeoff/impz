import { expectTypeOf, test } from 'bun:test';
import type { Imps } from '../../platform/db/db';
import type { Imp } from './imp';

test("it doesn't compile when a column of the imp row has no place", () => {
  type Place =
    | keyof Imp
    | 'the core only'
    | 'the slot lease, the saved memory or the VM driver'
    | 'network policy'
    | 'the credential broker'
    | 'dropped';

  type Places<Row> = Readonly<Record<keyof Row, Place>>;

  const places = {
    id: 'id',
    name: 'name',
    project: 'project',
    labels: 'labels',
    owner_iss: 'owner',
    owner_sub: 'owner',
    image_name: 'imageName',
    image_digest: 'imageDigest',
    vcpus: 'vcpus',
    memory_mib: 'memoryMib',
    max_memory_mib: 'maxMemoryMib',
    cpu_limit: 'cpuLimit',
    cpu_weight: 'cpuWeight',
    disk_bytes: 'diskBytes',
    http_port: 'httpPort',
    service_ports: 'servicePorts',
    backup: 'isBackedUp',
    identity_reset_pending: 'needsNewIdentity',
    disk_grow_pending: 'needsDiskGrow',
    state: 'state',
    error: 'error',
    vm_id: 'vmID',
    slot: 'slot',
    claim_feature: 'claim',
    claim_key: 'claim',
    claim_refusal: 'claim',
    claim_owner_may: 'claim',
    claim_hidden: 'claim',
    kind: 'claim',
    move_state: 'claim',
    move_ticket_id: 'claim',
    created_at: 'createdAtMs',
    last_active_at: 'lastActiveAtMs',
    last_request_at: 'lastRequestAtMs',
    slept_at: 'sleptAtMs',
    hold_until: 'awakeUntilMs',
    disk_changed_at_ms: 'diskChangedAtMs',
    firecracker_version: 'madeWith',
    wake_count: 'wakes',
    awake_ms: 'awakeMs',
    awake_since: 'the core only',
    next_boot_cause: 'the core only',
    oops_hold: 'hasHostFaultHold',
    oops_boot_id: 'the core only',
    host_fault_boot_id: 'hostFaultBootID',
    ip: 'the slot lease, the saved memory or the VM driver',
    guest_link: 'the slot lease, the saved memory or the VM driver',
    jail_uid: 'the slot lease, the saved memory or the VM driver',
    egress_policy: 'network policy',
    egress_allow: 'network policy',
    trust_pending: 'the credential broker',
    image_artifact_id: 'dropped',
    image_id: 'dropped',
    memory_fork_pending: 'dropped',
  } as const satisfies Places<Imps>;

  type NewColumn = Imps & { later: string };

  type UnknownPlace = Omit<typeof places, 'slot'> & { slot: 'somewhere' };

  expectTypeOf<typeof places>().toExtend<Places<Imps>>();
  expectTypeOf<typeof places>().not.toExtend<Places<NewColumn>>();
  expectTypeOf<Omit<typeof places, 'slot'>>().not.toExtend<Places<Imps>>();
  expectTypeOf<UnknownPlace>().not.toExtend<Places<Imps>>();
});
