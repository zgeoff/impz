import type { SeedDeps } from './types';

interface ImpMemoryInput {
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
}

// An imp whose memory differs from what the create call gave it, as a resize leaves it.
export async function seedImpMemory(
  deps: SeedDeps,
  impId: string,
  input: Readonly<ImpMemoryInput>,
): Promise<void> {
  await deps.db
    .updateTable('imps')
    .set({ memory_mib: input.memoryMib, max_memory_mib: input.maxMemoryMib })
    .where('id', '=', impId)
    .execute();
}
