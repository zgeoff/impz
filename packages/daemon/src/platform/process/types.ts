// Bun's own spawn function, which impd's startup hands down to the code that starts a long-lived
// subprocess. A file that needs less declares the narrower function it calls.
export type SpawnProcess = typeof Bun.spawn;
