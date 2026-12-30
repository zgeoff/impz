import type { ServicesList } from '@impz/agent-protocol';
import type { ServiceDef } from '@impz/api';
import type { ServiceCalls } from './types';

export function requireServiceAuthority(
  guest: ServiceCalls,
  listed: ServicesList,
  def: Readonly<ServiceDef>,
  replace: boolean,
): void {
  if (def.user !== undefined && def.user !== listed.imageUser) {
    throw guest.buildFailure(
      'FORBIDDEN',
      `service ${def.name} runs as ${def.user}, not the image's user: that needs the manage scope`,
    );
  }

  const user = listed.imageUser.split(':', 1)[0] ?? '';

  if (user === '' || user === 'root' || /^0+$/u.test(user)) {
    throw guest.buildFailure(
      'FORBIDDEN',
      `service ${def.name} runs as root: adding it needs the manage scope`,
    );
  }

  const old = listed.services.find((entry) => entry.name === def.name);

  if (replace && old !== undefined && old.root !== false) {
    throw guest.buildFailure(
      'FORBIDDEN',
      `service ${def.name} runs as root: replacing it needs the manage scope`,
    );
  }
}

export function requireNotRoot(
  guest: ServiceCalls,
  listed: ServicesList,
  service: string,
  action: 'remove' | 'restart',
): void {
  const found = listed.services.find((entry) => entry.name === service);

  if (found?.root === false) {
    return;
  }

  const why = found === undefined ? 'is not running yet' : 'runs as root';

  throw guest.buildFailure(
    'FORBIDDEN',
    `service ${service} ${why}: to ${action} it needs the manage scope`,
  );
}
