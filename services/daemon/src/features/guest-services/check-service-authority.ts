import type { ServicesList } from '@impz/agent-protocol';
import type { ServiceDef } from '@impz/api';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

export function checkServiceAuthority(
  listed: ServicesList,
  def: Readonly<ServiceDef>,
  replace: boolean,
): Refused | null {
  if (def.user !== undefined && def.user !== listed.imageUser) {
    return buildRefused(
      'FORBIDDEN',
      `service ${def.name} runs as ${def.user}, not the image's user: that needs the manage scope`,
    );
  }

  const user = listed.imageUser.split(':', 1)[0] ?? '';

  if (user === '' || user === 'root' || /^0+$/u.test(user)) {
    return buildRefused(
      'FORBIDDEN',
      `service ${def.name} runs as root: adding it needs the manage scope`,
    );
  }

  const old = listed.services.find((entry) => entry.name === def.name);

  if (replace && old !== undefined && old.root !== false) {
    return buildRefused(
      'FORBIDDEN',
      `service ${def.name} runs as root: replacing it needs the manage scope`,
    );
  }

  return null;
}

export function checkNotRoot(
  listed: ServicesList,
  service: string,
  action: 'remove' | 'restart',
): Refused | null {
  const found = listed.services.find((entry) => entry.name === service);

  if (found?.root === false) {
    return null;
  }

  const why = found === undefined ? 'is not running yet' : 'runs as root';

  return buildRefused(
    'FORBIDDEN',
    `service ${service} ${why}: to ${action} it needs the manage scope`,
  );
}
