import type { SeedDeps } from './types';

interface UnsettledPortInput {
  readonly impId: string;
  readonly service: string;
  readonly formerPort: number;
}

// A service of the imp whose new port may have reached the guest, while impd waits for the answer
export async function seedUnsettledPort(
  deps: SeedDeps,
  input: Readonly<UnsettledPortInput>,
): Promise<void> {
  await deps.db
    .insertInto('unsettled_addresses')
    .values({
      imp_id: input.impId,
      service: input.service,
      attempt: 'local-attempt',
      former_port: input.formerPort,
      kind: 'add',
      may_have_sent: 1,
    })
    .execute();
}
