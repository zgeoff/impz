export interface MemoryLimit {
  readonly setGuestMib: (impId: string, guestMib: number, vmID?: string, isStart?: boolean) => void;
}

export const NO_MEMORY_LIMIT: MemoryLimit = { setGuestMib: () => {} };
