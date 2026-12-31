import { toJson } from '@bufbuild/protobuf';
import type { JsonValue } from '@bufbuild/protobuf';
import { ServicesListSchema, SessionInfoSchema, decodeAgentMessage } from '@impz/agent-protocol';
import type { ServiceStatus, ServicesList } from '@impz/agent-protocol';
import { GuestArchSchema } from '@impz/api';
import * as z from 'zod';
import { writeFileDurably } from '../../platform/process/write-file-durably';
import { hasAgentNameForms } from '../agent-client/has-agent-name-forms';
import type { SeenSession } from '../agent-client/seen-session';
import { readRegularFile } from '../files/write-regular-file';
import type { ImpPaths } from '../storage/build-imp-paths';
import type { HostIdentity, VmIdentity } from './vm-identity';

// A Firecracker memory snapshot holds the guest kernel and the page cache of the system drive it
// reopens by path, so it is tied to the identity of the VM that wrote it.
const SnapshotIdentitySchema = z.object({
  // a snapshot written before guest architectures belongs to an x86_64 host
  arch: GuestArchSchema.optional(),
  firecrackerVersion: z.string(),
  snapshotVersion: z.string(),
  hostKernel: z.string(),
  guestKernel: z.string(),
  systemDrive: z.string(),
  systemDrivePath: z.string().optional(),
  agentVersion: z.string().optional(),
  ipv6Prefix: z.string().nullable().optional(),

  // IMP_SUBNET, for a guest whose own address the subnet derives: one on a host tap
  subnet: z.string().nullable().optional(),
  cpuModel: z.string().optional(),
  cpuFlags: z.string().optional(),
  hugePages: z.enum(['None', '2M', 'Transparent']).optional(),
});

const AGENT_RECORD_JSON = { useProtoFieldName: true, alwaysEmitImplicit: true } as const;

const SeenSessionJsonSchema = z.json().transform((json, ctx): SeenSession => {
  try {
    if (typeof json !== 'object' || json === null || Array.isArray(json)) {
      throw new Error('a session is a JSON object');
    }

    const { observed_unix_ms: observed, ...rest } = json;
    const session = decodeAgentMessage(SessionInfoSchema, rest);

    if (!hasAgentNameForms(session)) {
      throw new Error('a session whose names lack their agent’s form');
    }

    return typeof observed === 'number' ? { ...session, observedUnixMs: observed } : session;
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: String(error) });

    return z.NEVER;
  }
});

const ServicesListJsonSchema = z.json().transform((json, ctx): ServicesList => {
  try {
    return decodeAgentMessage(ServicesListSchema, json);
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: String(error) });

    return z.NEVER;
  }
});

const WrittenMemorySchema = z.object({
  trigger: z.string(),
  steps: z.record(z.string(), z.number()),
});

export const SnapshotMetaSchema = SnapshotIdentitySchema.extend({
  createdAt: z.int(),
  memoryMib: z.int(),
  ramMib: z.int().nonnegative(),
  pluggedMib: z.int().nonnegative().optional(),
  sessions: z.array(SeenSessionJsonSchema).readonly().optional(),
  services: ServicesListJsonSchema.optional(),

  // Set on the memory of a memory fork: the machine ID that the fork's guest takes on its first
  // wake, and the source's disk path that the memory names for its root drive.
  fork: z.object({ machineId: z.string(), sourceDiskPath: z.string() }).optional(),

  // Set on memory that another imp starts with, for the event that the imp sleeps: what asked for
  // the memory, and the milliseconds of each step that wrote it.
  written: WrittenMemorySchema.optional(),
});

export type SnapshotIdentity = z.infer<typeof SnapshotIdentitySchema>;

export type SnapshotMeta = z.output<typeof SnapshotMetaSchema>;

export function buildSnapshotIdentity(
  vm: Readonly<VmIdentity> | null,
  host: Readonly<HostIdentity>,
): SnapshotIdentity {
  if (vm === null) {
    return {
      arch: host.arch,
      firecrackerVersion: host.firecrackerVersion,
      snapshotVersion: host.snapshotVersion,
      hostKernel: host.hostKernel,
      guestKernel: 'unknown',
      systemDrive: 'unknown',
    };
  }

  return {
    arch: vm.arch,
    firecrackerVersion: vm.firecrackerVersion,
    snapshotVersion: vm.snapshotVersion,
    hostKernel: vm.hostKernel,
    guestKernel: vm.guestKernel,
    systemDrive: vm.systemDrive,
    systemDrivePath: vm.systemDrivePath,
    agentVersion: vm.agentVersion,
    ...(vm.ipv6Prefix !== undefined && { ipv6Prefix: vm.ipv6Prefix }),
    ...(vm.subnet !== undefined && { subnet: vm.subnet }),
    ...(vm.cpuModel !== undefined && { cpuModel: vm.cpuModel }),
    ...(vm.cpuFlags !== undefined && { cpuFlags: vm.cpuFlags }),
    ...(vm.hugePages !== undefined && { hugePages: vm.hugePages }),
  };
}

// The record is the snapshot's commit marker: a caller writes it last, after the files it vouches
// for are complete.
export function writeSnapshotMeta(
  paths: Pick<ImpPaths, 'snapshotMeta'>,
  meta: Readonly<SnapshotMeta>,
): void {
  writeFileDurably(paths.snapshotMeta, `${JSON.stringify(encodeSnapshotMeta(meta), null, 2)}\n`);
}

// throws when the record is missing or does not parse
export function readSnapshotMeta(paths: Pick<ImpPaths, 'snapshotMeta'>): SnapshotMeta {
  return SnapshotMetaSchema.parse(JSON.parse(readRegularFile(paths.snapshotMeta)));
}

export type SnapshotMetaJson = Omit<SnapshotMeta, 'sessions' | 'services'> & {
  readonly sessions?: readonly JsonValue[];
  readonly services?: JsonValue;
};

export function encodeSnapshotMeta(
  meta: Readonly<SnapshotMeta>,
  snapshotMetadata?: Readonly<Record<string, JsonValue>> &
    Partial<Record<Exclude<keyof SnapshotMetaJson, 'services'>, never>>,
): SnapshotMetaJson {
  const { sessions, services, ...identity } = meta;

  return {
    ...Object.fromEntries(
      Object.entries(snapshotMetadata ?? {}).filter(
        ([key]) => key === 'services' || !Object.hasOwn(SnapshotMetaSchema.shape, key),
      ),
    ),
    ...identity,
    ...(sessions !== undefined && {
      sessions: sessions.map((session) => encodeSeenSession(session)),
    }),
    ...(services !== undefined && {
      services: encodeSnapshotServices(services),
    }),
  };
}

export function encodeSnapshotServices(services: ServicesList): JsonValue {
  return toJson(
    ServicesListSchema,
    { ...services, services: services.services.map(toSnapshotService) },
    AGENT_RECORD_JSON,
  );
}

function toSnapshotService(status: ServiceStatus): ServiceStatus {
  if (status.def === undefined) {
    return status;
  }

  const { addressAttempt: _attempt, nonRoot: _nonRoot, ...definition } = status.def;

  return {
    ...status,
    def: {
      ...definition,
      env: definition.env.map((entry) => entry.split('=', 1)[0] ?? entry),
    },
  };
}

export function encodeSeenSession(session: SeenSession): JsonValue {
  const json = toJson(SessionInfoSchema, session, AGENT_RECORD_JSON);

  if (
    session.observedUnixMs === undefined ||
    typeof json !== 'object' ||
    json === null ||
    Array.isArray(json)
  ) {
    return json;
  }

  return { ...json, observed_unix_ms: session.observedUnixMs };
}
