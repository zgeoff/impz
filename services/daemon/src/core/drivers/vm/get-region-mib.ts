// Firecracker's virtio-mem device sizes its region in whole slots, and plugs or unplugs whole blocks.
export const SLOT_MIB = 128;
export const BLOCK_MIB = 2;

export function getRegionMib(memoryMib: number, maxMemoryMib: number): number {
  const growth = maxMemoryMib - memoryMib;

  return growth <= 0 ? 0 : Math.ceil(growth / SLOT_MIB) * SLOT_MIB;
}
