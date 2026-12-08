// A setting that the parent script hands to a child it starts. The child runs under `bun test`,
// which drops flags it does not know.
export function readBenchEnv(name: string): string {
  const value = process.env[name];

  if (value === undefined || value === '') {
    throw new Error(`${name} is not set: run measure-peer-fetch.ts, which sets it`);
  }

  return value;
}
