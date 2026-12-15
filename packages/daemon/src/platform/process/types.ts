// Bun's own spawn functions, which impd's startup hands down to the code that starts a long-lived
// or one-off subprocess. A file that needs less declares the narrower function it calls.
export type SpawnProcess = typeof Bun.spawn;

export type SpawnProcessSync = typeof Bun.spawnSync;
