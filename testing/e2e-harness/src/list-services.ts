import { ServiceStateSchema } from '@impz/api';
import * as z from 'zod';
import { runImp } from './run-imp';
import { waitFor } from './wait-for';

const ServiceRowSchema = z.object({
  name: z.string(),
  state: ServiceStateSchema,
  pid: z.int().nullable(),
  restarts: z.int(),
  argv: z.array(z.string()),
  envKeys: z.array(z.string()),
  source: z.string(),
  root: z.boolean(),
});

export type ServiceRow = z.infer<typeof ServiceRowSchema>;

const ServiceListSchema = z.object({ services: z.array(ServiceRowSchema) });

export function parseServices(stdout: string): ServiceRow[] {
  return ServiceListSchema.parse(JSON.parse(stdout)).services;
}

export async function listServices(imp: string): Promise<ServiceRow[]> {
  const stdout = await runImp('services', 'list', imp);

  return parseServices(stdout);
}

export function waitForServicePid(
  imp: string,
  service: string,
  other: number | null,
): Promise<number> {
  return waitFor(
    `the ${service} service to run`,
    async () => {
      const services = await listServices(imp);

      const found = services.find((row) => row.name === service);

      if (found?.state !== 'running' || found.pid === null || found.pid === other) {
        throw new Error(`${service}: ${JSON.stringify(found)}`);
      }

      return found.pid;
    },

    // half a journey's limit, so a wait that never ends fails with its reason
    { timeoutMs: 30_000 },
  );
}
