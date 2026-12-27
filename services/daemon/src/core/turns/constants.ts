export const HOLD = Symbol('turn');

export const recordTurns = new WeakMap<
  object,
  {
    readonly owns: (id: string) => boolean;
    readonly commits: Set<Promise<void>>;
  }
>();
