import { parseNslookupAddresses } from './parse-nslookup-addresses';
import { runShellInImp } from './run-imp';
import { waitFor } from './wait-for';

// A public resolver sometimes drops a query from a CI runner, so the imp asks again until a server
// answers; the IPv4 addresses it answered with, none included
export function waitForNslookupAnswer(
  imp: string,
  host: string,
  server: string,
): Promise<readonly string[]> {
  return waitFor(
    `${imp} to get an answer for ${host} from ${server}`,
    async () => {
      // one query, for the A record, so a lost IPv4 reply can't hide behind an empty IPv6 one
      const output = await runShellInImp(imp, `nslookup -type=a ${host} ${server} || true`);

      const addresses = parseNslookupAddresses(output);

      if (addresses === null) {
        throw new Error(output);
      }

      return addresses;
    },
    { intervalMs: 2000, timeoutMs: 15_000 },
  );
}
