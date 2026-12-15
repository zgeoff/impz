import { faker } from '@faker-js/faker';
import type { Selectable } from 'kysely';
import type { DB } from '../../platform/db/db';

type MoveTicketRow = Selectable<DB['move_tickets']>;

export function buildMockMoveTicketRow(overrides: Partial<MoveTicketRow> = {}): MoveTicketRow {
  const issuedAt = overrides.issued_at ?? faker.date.recent().getTime();

  return {
    id: faker.string.uuid(),
    secret_sha256: faker.string.hexadecimal({ length: 64, casing: 'lower', prefix: '' }),
    name: faker.string.alphanumeric({ length: 12, casing: 'lower' }),
    bytes: faker.number.int({ min: 1, max: 64 * 1024 ** 3 }),
    imp_id: null,
    issued_at: issuedAt,
    stream_by: issuedAt + faker.number.int({ min: 1000, max: 600_000 }),
    stream_used_at: null,
    receipt: null,
    commit_until: null,
    committed_at: null,
    slot: null,
    peer_issuer: null,
    project: null,
    kind: 'set',
    set_secret: faker.string.alphanumeric({ length: 22 }),
    disk_bytes: null,
    reissued_from: null,
    warm: null,
    format: 'disk',
    stream_bytes: null,
    checkpoints: 0,
    checkpoint_bytes: 0,
    max_checkpoint_disk_bytes: 0,
    ...overrides,
  };
}
