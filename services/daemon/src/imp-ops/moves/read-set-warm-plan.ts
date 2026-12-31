import { statSync } from 'node:fs';
import { SystemDriveSchema, WarmMoveSchema, formatImpRef } from '@impz/api';
import type { WarmHost } from '@impz/api';
import * as z from 'zod';
import type { SleepMemory } from '../../core/life/saved-memory/types';
import { countDataBytes } from '../../features/moves/sets/count-data-bytes';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import type { PolicyStore } from '../../services/network-policy/types';
import { buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import type { ImpOpsConfig } from '../imp-ops-config';
import { readLocalWarmMismatches } from './read-warm-header';
import { buildWarmMove } from './read-warm-host';

export const SetWarmPlanSchema = z.object({
  // what the open call tells the receiver
  move: WarmMoveSchema,
  vmstateBytes: z.int().positive(),
  memBytes: z.int().positive(),
  memDataBytes: z.int().nonnegative(),
  systemDrive: z.object({ sha256: SystemDriveSchema, bytes: z.int().positive() }),

  // the sleep artifact that the set carries
  sleepArtifactId: z.string(),
});

export type SetWarmPlan = z.infer<typeof SetWarmPlanSchema>;

interface SetWarmPlanDeps {
  readonly config: Pick<ImpOpsConfig, 'subnet'>;
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly policies: Pick<PolicyStore, 'readNetworks' | 'readPolicy'>;
  readonly readWarmHost: () => WarmHost;
  readonly readTapMac?: (tap: string) => string | null;
  readonly readNetnsTapMac: (netns: string, tap: string) => Promise<string | null>;
}

// What a move of a sleeping imp over a set carries of its memory, or the refusal that moves it cold
// instead. The target's own checks come with the open call.
export async function readSetWarmPlan(
  deps: Readonly<SetWarmPlanDeps>,
  imp: Readonly<ImpRecord>,
): Promise<SetWarmPlan> {
  const memory = await deps.sleepMemory.read(imp.id);

  if (memory === null) {
    throw new Error(`${formatImpRef(imp)} has no memory snapshot to move`);
  }

  const mismatches = await readLocalWarmMismatches(
    {
      config: deps.config,
      db: deps.db,
      policies: deps.policies,
      ...(deps.readTapMac !== undefined && { readTapMac: deps.readTapMac }),
      readNetnsTapMac: deps.readNetnsTapMac,
    },
    imp,
    memory.meta,
  );

  const drive = SystemDriveSchema.safeParse(memory.meta.systemDrive);

  if (!drive.success) {
    mismatches.push('its memory records no system drive');
  }

  if (mismatches.length > 0 || !drive.success) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `${formatImpRef(imp)} cannot move with its memory: ${mismatches.join('; ')}. impz move --stop moves it cold`,
    });
  }

  const policy = await deps.policies.readPolicy(imp.id);

  return {
    move: buildWarmMove(imp.slot, policy.mode, memory.meta, deps.readWarmHost()),
    vmstateBytes: statSync(memory.vmstate).size,
    memBytes: statSync(memory.memFile).size,
    memDataBytes: await countDataBytes(memory.memFile),
    systemDrive: {
      sha256: drive.data,
      bytes: statSync(buildSystemDrivePath(deps.dataDir, drive.data)).size,
    },
    sleepArtifactId: memory.artifact.id,
  };
}
