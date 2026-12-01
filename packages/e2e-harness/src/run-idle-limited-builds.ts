import { createImpClient } from '@impz/client';
import { z } from 'zod';

// Run in a child Bun whose BUN_CONFIG_HTTP_IDLE_TIMEOUT sets a short fetch idle limit: the client's
// own long call, and a control that sends the same kind of call through a plain fetch.
const BuildSchema = z.object({ contextDir: z.string(), name: z.string() });

const ArgsSchema = z.object({
  url: z.url(),
  token: z.string(),
  long: BuildSchema,
  control: BuildSchema,
});

const input = await Bun.stdin.text();

const args = ArgsSchema.parse(JSON.parse(input));
const client = createImpClient({ url: args.url, token: args.token });

const plainClient = createImpClient({
  url: args.url,
  token: args.token,
  fetch: (request) => fetch(request),
});

async function runBuild(build: () => Promise<{ readonly name: string }>) {
  const startedAtMs = Date.now();

  try {
    const image = await build();

    return {
      isOk: true,
      name: image.name,
      elapsedMs: Date.now() - startedAtMs,
    };
  } catch (error) {
    return {
      isOk: false,
      error: error instanceof Error ? error.name : 'unknown',
    };
  }
}

const [long, control] = await Promise.all([
  runBuild(() => client.images.build(args.long)),
  runBuild(() => plainClient.images.build(args.control)),
]);

process.stdout.write(`${JSON.stringify({ long, control })}\n`);
process.exit(0);
