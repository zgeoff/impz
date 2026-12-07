import { faker } from '@faker-js/faker';
import type { CliConfig } from '../config/cli-config';
import type { SavedTarget } from '../hosts/run-on-hosts';

interface SavedTargetOverrides {
  readonly host?: string;
  readonly config?: Partial<CliConfig>;
}

export function buildMockSavedTarget(overrides: SavedTargetOverrides = {}): SavedTarget {
  const host = overrides.host ?? faker.helpers.fromRegExp(/[a-z][a-z0-9-]{2,12}/u);

  const config: CliConfig = {
    url: faker.internet.url({ appendSlash: false }),
    token: faker.string.alphanumeric(24),
    host,
    savedName: host,
  };

  return { host, config: { ...config, ...overrides.config } };
}
