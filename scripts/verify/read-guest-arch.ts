import type { Endpoints } from '@wringer/core';
import { createRunClient } from './create-run-client.ts';

export async function readGuestArch(
  endpoints: Endpoints,
): Promise<{ readonly guestArch: string | null }> {
  const client = await createRunClient(endpoints);
  const info = await client.system.info();

  return { guestArch: info.guestArch ?? null };
}
