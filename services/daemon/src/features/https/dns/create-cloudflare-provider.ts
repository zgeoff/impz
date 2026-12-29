import type { Clock } from '@zgeoff/std';
import * as z from 'zod';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { DnsProvider } from './dns-provider';
import { waitForTxt } from './wait-for-txt';
import type { WaitForTxtOptions } from './wait-for-txt';

const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
const TXT_TTL_S = 60;
const A_TTL_S = 300;
const PAGE_SIZE = 500;
const ApiErrorSchema = z.object({ code: z.number().optional(), message: z.string() });

const EnvelopeSchema = z.object({
  success: z.boolean(),
  errors: z.array(ApiErrorSchema).default([]),
  result: z.unknown().optional(),

  result_info: z.object({ page: z.number(), total_pages: z.number() }).optional(),
});

type Envelope = z.infer<typeof EnvelopeSchema>;

const ZoneSchema = z.object({
  id: z.string(),
  name: z.string(),
  name_servers: z.array(z.string()),
});

const RecordSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  type: z.string().optional(),
  content: z.string(),
  proxied: z.boolean().optional(),
  comment: z.string().nullable().optional(),
});

// on every A record impd writes: a record without it is someone else's, such
// as a website's at the zone apex, and impd never changes it
const MANAGED_COMMENT = 'managed by impd';

const ADDRESS_TYPES = new Set(['A', 'AAAA', 'CNAME']);

const ZoneListSchema = z.array(ZoneSchema);
const RecordListSchema = z.array(RecordSchema);

type Zone = z.infer<typeof ZoneSchema>;

export type CloudflareZone = z.input<typeof ZoneSchema>;

export type CloudflareRecord = z.input<typeof RecordSchema>;

type CloudflareFetch = (url: string, init: RequestInit) => Promise<Response>;

interface CloudflareOptions {
  readonly readToken: () => Promise<string>;
  readonly apiUrl?: string;

  // the deadline of a TXT wait and the pause between its checks, on one clock
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly propagation?: Omit<WaitForTxtOptions, 'now' | 'wait'>;
  readonly fetch: CloudflareFetch;
}

export function createCloudflareProvider(options: CloudflareOptions): DnsProvider {
  const base = options.apiUrl ?? CLOUDFLARE_API;
  const send = options.fetch;

  const zones = new Map<string, Zone>();

  let zonesToken: string | null = null;

  const readToken = async (): Promise<string> => {
    const token = await options.readToken();

    if (token !== zonesToken) {
      zones.clear();

      zonesToken = token;
    }

    return token;
  };

  const sendEnvelope = async (
    method: string,
    path: string,
    body?: unknown,
    missingIsOk = false,
  ): Promise<{ envelope: Envelope; token: string }> => {
    const token = await readToken();

    const json = body === undefined ? null : JSON.stringify(body);

    const response = await sendFetch(send, token, { url: `${base}${path}`, method, body: json });

    if (missingIsOk && response.status === 404) {
      return { envelope: { success: true, errors: [] }, token };
    }

    const text = await response.text();

    const parsed = EnvelopeSchema.safeParse(parseJsonOrNull(text));

    if (!response.ok || !parsed.success || !parsed.data.success) {
      const reasons = parsed.success
        ? parsed.data.errors.map((error) => error.message.replaceAll(token, '<token>')).join('; ')
        : 'no Cloudflare answer';

      throw new Error(
        `Cloudflare ${method} ${path.split('?')[0] ?? path}: ${String(response.status)} ${reasons}`,
      );
    }

    return { envelope: parsed.data, token };
  };

  const sendRequest = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const sent = await sendEnvelope(method, path, body);

    return sent.envelope.result;
  };

  const readRecordPage = async (zoneID: string, query: string, page: number) => {
    const pagedQuery = `${query}&per_page=${String(PAGE_SIZE)}&page=${String(page)}`;

    const sent = await sendEnvelope('GET', `/zones/${zoneID}/dns_records?${pagedQuery}`);

    return {
      records: RecordListSchema.parse(sent.envelope.result),
      totalPages: sent.envelope.result_info?.total_pages,
    };
  };

  const readZone = async (fqdn: string): Promise<Zone> => {
    const cached = zones.get(fqdn);

    if (cached !== undefined) {
      return cached;
    }

    const labels = fqdn.split('.');
    const first = labels[0] === '*' ? 1 : 0;

    for (let index = first; index < labels.length - 1; index += 1) {
      const candidate = labels.slice(index).join('.');

      const sent = await sendEnvelope('GET', `/zones?name=${encodeURIComponent(candidate)}`);

      const found = ZoneListSchema.parse(sent.envelope.result);
      const zone = found.find((item) => item.name === candidate);

      if (zone !== undefined) {
        if (sent.token === zonesToken) {
          zones.set(fqdn, zone);
        }

        return zone;
      }
    }

    throw new Error(`Cloudflare: no zone this token can see holds ${fqdn}`);
  };

  const readOwnA = async (zoneId: string, fqdn: string, owner: string) => {
    const query = `type=A&name=${encodeURIComponent(fqdn)}`;

    const result = await sendRequest('GET', `/zones/${zoneId}/dns_records?${query}`);

    return RecordListSchema.parse(result).filter((item) => item.comment === owner);
  };

  const readTxtZone = async (fqdn: string, scope?: string): Promise<Zone> => {
    await readToken();

    const zone = await readZone(fqdn);

    if (scope !== undefined && scope !== buildTxtScope(base, zone.id, fqdn)) {
      throw new Error(`Cloudflare: the DNS zone for ${fqdn} changed during the ACME order`);
    }

    return zone;
  };

  return {
    readTxtScope: async (fqdn) => {
      const zone = await readTxtZone(fqdn);

      return buildTxtScope(base, zone.id, fqdn);
    },
    addTxt: async (fqdn, value, scope) => {
      const zone = await readTxtZone(fqdn, scope);

      const result = await sendRequest('POST', `/zones/${zone.id}/dns_records`, {
        type: 'TXT',
        name: fqdn,
        content: value,
        ttl: TXT_TTL_S,
      });

      const created = RecordSchema.parse(result);

      return { fqdn, value, id: `${zone.id}/${created.id}` };
    },
    removeTxt: async (record) => {
      const [knownZone, knownID] = record.id?.split('/') ?? [];

      if (knownZone !== undefined && knownID !== undefined) {
        await sendEnvelope(
          'DELETE',
          `/zones/${encodeURIComponent(knownZone)}/dns_records/${encodeURIComponent(knownID)}`,
          undefined,
          true,
        );

        return;
      }

      const zone = await readTxtZone(record.fqdn, record.scope);

      const query = `type=TXT&name=${encodeURIComponent(record.fqdn)}`;

      const matchingIDs = new Set<string>();

      for (let page = 1; ; page += 1) {
        const listing = await readRecordPage(zone.id, query, page);

        for (const item of listing.records) {
          if (
            item.type === 'TXT' &&
            item.name === record.fqdn &&
            (item.content === record.value || item.content === `"${record.value}"`)
          ) {
            matchingIDs.add(item.id);
          }
        }

        const isLast =
          listing.totalPages === undefined
            ? listing.records.length === 0
            : page >= listing.totalPages;

        if (isLast) {
          break;
        }
      }

      // Deleting before the scan ends shifts the records on later pages.
      for (const id of matchingIDs) {
        await sendEnvelope('DELETE', `/zones/${zone.id}/dns_records/${id}`, undefined, true);
      }
    },
    waitForTxt: async (fqdn, values) => {
      const zone = await readZone(fqdn);

      await waitForTxt(zone.name_servers, fqdn, values, {
        ...options.propagation,
        now: options.clock.now,
        wait: options.clock.sleep,
      });
    },
    setA: async (fqdn, ip, owner = MANAGED_COMMENT) => {
      const zone = await readZone(fqdn);

      const query = `name=${encodeURIComponent(fqdn)}`;

      const result = await sendRequest('GET', `/zones/${zone.id}/dns_records?${query}`);

      const existing = RecordListSchema.parse(result).filter((item) =>
        ADDRESS_TYPES.has(item.type ?? ''),
      );

      const foreign = existing.find((item) => item.comment !== owner);

      if (foreign !== undefined) {
        throw new Error(
          `Cloudflare: ${fqdn} already has a record impd did not make (${foreign.type ?? ''} ${foreign.content}); remove it; when it is the bare IMP_DOMAIN, set IMP_API_HOST to put the API on a name of its own`,
        );
      }

      if (existing.length > 1) {
        getImpdLogger('https').warning(
          '{fqdn} has {length} A records impd made; it updates only the first',
          { fqdn, length: String(existing.length) },
        );
      }

      const record = {
        type: 'A',
        name: fqdn,
        content: ip,
        ttl: A_TTL_S,

        // a proxied record sends clients to Cloudflare's edge, which cannot reach a tailnet address
        proxied: false,
        comment: owner,
      };

      const [current] = existing;

      if (current === undefined) {
        await sendRequest('POST', `/zones/${zone.id}/dns_records`, record);
      } else if (current.content !== ip || current.proxied === true) {
        await sendRequest('PUT', `/zones/${zone.id}/dns_records/${current.id}`, record);
      }
    },
    listA: async (domain, owner) => {
      const zone = await readZone(domain);

      const found = new Map<string, string>();

      const query = `type=A&name.endswith=${encodeURIComponent(`.${domain}`)}`;

      // `name.endswith` and `per_page` up to 5,000,000 are in Cloudflare's
      // list-records docs. A page can hold fewer than asked for, so
      // result_info's page count, when it comes, wins over a short page.
      for (let page = 1; ; page += 1) {
        const listing = await readRecordPage(zone.id, query, page);

        for (const record of listing.records) {
          const name = record.name ?? '';

          if (record.comment === owner && name.endsWith(`.${domain}`)) {
            found.set(name, record.content);
          }
        }

        const isLast =
          listing.totalPages === undefined
            ? listing.records.length < PAGE_SIZE
            : page >= listing.totalPages;

        if (listing.records.length === 0 || isLast) {
          return found;
        }
      }
    },
    removeA: async (fqdn, owner) => {
      const zone = await readZone(fqdn);
      const records = await readOwnA(zone.id, fqdn, owner);

      for (const record of records) {
        await sendRequest('DELETE', `/zones/${zone.id}/dns_records/${record.id}`);
      }
    },
  };
}

// an older Bun names a header value it refuses in its error, and the error
// reaches the log and system info
async function sendFetch(
  send: CloudflareFetch,
  token: string,
  request: Readonly<{ url: string; method: string; body: string | null }>,
): Promise<Response> {
  try {
    return await send(request.url, {
      method: request.method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(request.body !== null && { 'content-type': 'application/json' }),
      },
      ...(request.body !== null && { body: request.body }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    // oxlint-disable-next-line preserve-caught-error -- the cause holds the token
    throw new Error(message.replaceAll(token, '<token>'));
  }
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function buildTxtScope(base: string, zoneID: string, fqdn: string): string {
  return new Bun.CryptoHasher('sha256').update(JSON.stringify([base, zoneID, fqdn])).digest('hex');
}
