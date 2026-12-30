// Runs the task while the named snapshot is held, so that no sweep takes it for a leftover.
export type WithHeldSnapshot = <T>(name: string, task: () => Promise<T>) => Promise<T>;
