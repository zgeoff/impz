import { faker } from '@faker-js/faker';
import { buildSeedClaimColumns } from '@impz/testing/stand-in/build-seed-claim';
import type { MoveState } from '@impz/testing/stand-in/build-seed-claim';
import type { NewImp } from '../../core/rows/list-imps';
import type { ImpKind } from '../../core/rows/types';

export type ImpSeed = Partial<NewImp> & {
  readonly kind?: ImpKind;
  readonly moveState?: MoveState;
  readonly moveTicketId?: string;
};

// Slot 0 of the default subnet, 10.66.0.0/16, has the guest address 10.66.0.2, so the two
// go together.
export function buildMockNewImp(overrides: ImpSeed = {}): NewImp {
  const { kind, moveState, moveTicketId, ...fields } = overrides;
  const name = overrides.name ?? faker.string.alpha({ length: 8, casing: 'lower' });
  const mark = moveState ?? (kind === 'builder' ? 'builder' : undefined);
  const id = overrides.id ?? (mark === undefined ? undefined : Bun.randomUUIDv7());

  return {
    name,
    imageName: faker.string.alpha({ length: 8, casing: 'lower' }),
    imageArtifactId: null,
    imageDigest: `sha256:${faker.string.hexadecimal({ length: 64, casing: 'lower', prefix: '' })}`,
    vcpus: faker.number.int({ min: 1, max: 4 }),
    memoryMib: faker.helpers.arrayElement([256, 512, 1024, 2048]),
    slot: 0,
    ip: '10.66.0.2',
    ...fields,
    ...(mark !== undefined &&
      id !== undefined && {
        id,
        claimColumns: buildSeedClaimColumns(id, name, mark, moveTicketId),
      }),
  };
}
