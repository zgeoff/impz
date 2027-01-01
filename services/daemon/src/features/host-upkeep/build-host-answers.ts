import { SystemInfoSchema, publicParts } from '@impz/api';
import type { SystemInfo } from '@impz/api';
import type { PublicPart } from '@impz/api/public';
import { isOneOf } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ApiPart } from '../../api/types';
import { readShares } from '../../platform/process/read-shares';

const HOST_SECTIONS = [
  'ksm',
  'rebootReason',
  'cpu',
  'defaults',
  'egress',
  'public',
  'https',
  'identity',
  'host',
  'artifacts',
  'proxy',
  'tailnetNames',
  'moves',
] as const satisfies readonly (keyof SystemInfo)[];

type HostReaders = {
  [Key in (typeof HOST_SECTIONS)[number]]?: () => Promise<SystemInfo[Key]>;
};

export function buildHostAnswers(
  parts: readonly ApiPart[],
  clock: Pick<Clock, 'now' | 'schedule'>,
  declarations: Readonly<Record<string, PublicPart>> = publicParts,
) {
  const flags: Record<string, boolean> = {};

  const sections = new Map<string, () => Promise<unknown>>();

  for (const part of parts) {
    const declared = declarations[part.name]?.flags ?? {};

    for (const key of Object.keys(declared)) {
      invariant(Object.hasOwn(part.flags ?? {}, key), `Missing flag: ${key} from ${part.name}`);
    }

    for (const [key, value] of Object.entries(part.flags ?? {})) {
      invariant(Object.hasOwn(declared, key), `Unknown flag: ${key} from ${part.name}`);
      invariant(!Object.hasOwn(flags, key), `Duplicate flag: ${key}`);

      flags[key] = value;
    }

    if (part.readHostInfo) {
      const name = part.hostSection ?? part.name;

      invariant(isOneOf(name, HOST_SECTIONS), `Unknown or reserved host section: ${name}`);
      invariant(!sections.has(name), `Duplicate host section: ${name}`);

      sections.set(name, part.readHostInfo);
    }
  }

  const readInfo = async (legacy: HostReaders) => {
    const readers = new Map([
      ...sections,
      ...Object.entries(legacy).filter(([name]) => !sections.has(name)),
    ]);

    const shares = await readShares(
      clock,
      [...readers].map(([name, read]) => ({
        name,
        read: async () => {
          invariant(isOneOf(name, HOST_SECTIONS));

          const value = await read();

          if (value === undefined) {
            return {};
          }

          return { [name]: await SystemInfoSchema.shape[name].parseAsync(value) };
        },
      })),
    );

    const fields: Partial<SystemInfo> = {};

    for (const value of shares.values) {
      Object.assign(fields, value);
    }

    if (shares.missing.length > 0) {
      fields.missing = shares.missing;
    }

    return fields;
  };

  return { flags, readInfo };
}
