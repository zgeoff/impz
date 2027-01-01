// An imp's ID follows the first prefix, and whoever pinned a checkpoint follows the second.
export const IMP_HOLDER_PREFIX = 'checkpoints:';
export const PIN_HOLDER_PREFIX = 'checkpoints:pin:';
export const IMP_HOLDERS = { prefix: IMP_HOLDER_PREFIX, except: PIN_HOLDER_PREFIX } as const;
