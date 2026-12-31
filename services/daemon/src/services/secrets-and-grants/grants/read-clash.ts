import type { ImpID, Trx } from '../../../core/tables/types';
import { listGrantedHosts } from '../storage/list-granted-hosts';
import type { GrantedHost } from '../storage/list-granted-hosts';
import type { SecretRecord, SecretTables } from '../storage/types';

// Another secret's grant for a host that this secret serves. Two would leave the header ambiguous,
// so an imp has one credential for each host.
export async function readClash(
  storage: SecretTables,
  trx: Trx,
  impID: ImpID,
  secret: Readonly<Pick<SecretRecord, 'name' | 'rules'>>,
): Promise<GrantedHost | undefined> {
  const granted = await listGrantedHosts(storage, impID, trx);

  return granted.find(
    (other) =>
      other.secretName !== secret.name && secret.rules.some((rule) => rule.host === other.host),
  );
}
