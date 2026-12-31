// calls back once after the time, unless the function that it returns is called first
export type StartTimer = (fire: () => void, durationMs: number) => () => void;
