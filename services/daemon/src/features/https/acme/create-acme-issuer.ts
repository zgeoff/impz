import { Agent } from 'node:https';
import { getErrorMessage } from '@impz/shared';
import type * as AcmeClient from 'acme-client';
import type { Challenge } from 'acme-client/types/rfc8555';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { DnsProvider, TxtValue } from '../dns/dns-provider';
import type { CertStore, Certificate } from './cert-store';
import { listCertificateNames } from './plan-renewal';

interface AcmePollOptions {
  readonly backoffAttempts: number;
  readonly backoffMin: number;
  readonly backoffMax: number;
}

export interface AcmeIssuerOptions {
  readonly directoryUrl: string;
  readonly email: string | null;

  readonly caPem: string | null;
  readonly store: CertStore;
  readonly dns: DnsProvider;
  readonly fetch: typeof fetch;

  readonly poll?: AcmePollOptions;
  readonly requestTimeoutMs?: number;
}

interface PendingChallenge extends TxtValue {
  readonly challenge: Challenge;
}

export type IssueCertificate = (domain: string) => Promise<Certificate>;

export function createAcmeIssuer(options: AcmeIssuerOptions): IssueCertificate {
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const loading: { promise: Promise<typeof AcmeClient> | null } = { promise: null };

  const loadAcme = (): Promise<typeof AcmeClient> => {
    loading.promise ??= readAcmeClient(options.caPem, requestTimeoutMs);

    return loading.promise;
  };

  // a key that has an account but lost its URL is never registered again:
  // acme-client then sends an account update that strict CAs such as Pebble
  // refuse
  const openClient = async (acme: typeof AcmeClient): Promise<AcmeClient.Client> => {
    const stored = options.store.readAccount(options.directoryUrl);

    if (stored !== null) {
      return new acme.Client({
        directoryUrl: options.directoryUrl,
        accountKey: stored.keyPem,
        accountUrl: stored.url,
        ...options.poll,
      });
    }

    const key = await acme.crypto.createPrivateEcdsaKey();

    const keyPem = key.toString();

    const client = new acme.Client({
      directoryUrl: options.directoryUrl,
      accountKey: keyPem,
      ...options.poll,
    });

    await client.createAccount({
      termsOfServiceAgreed: true,
      ...(options.email !== null && { contact: [`mailto:${options.email}`] }),
    });

    options.store.writeAccount({
      directoryUrl: options.directoryUrl,
      url: client.getAccountUrl(),
      keyPem,
    });

    return client;
  };

  const runOrder = async (domain: string): Promise<Certificate> => {
    await checkDirectory(options, requestTimeoutMs);

    const acme = await loadAcme();
    const client = await openClient(acme);

    const names = listCertificateNames(domain);

    const order = await client.createOrder({
      identifiers: names.map((name) => ({ type: 'dns', value: name })),
    });

    const authorizations = await client.getAuthorizations(order);

    const pending: PendingChallenge[] = [];

    try {
      for (const authorization of authorizations) {
        if (authorization.status === 'valid') {
          continue;
        }

        const name = authorization.identifier.value;
        const challenge = authorization.challenges.find((item) => item.type === 'dns-01');

        if (challenge === undefined) {
          throw new Error(`the CA offers no dns-01 challenge for ${name}`);
        }

        const fqdn = `_acme-challenge.${name}`;

        const value = await client.getChallengeKeyAuthorization(challenge);

        pending.push({ challenge, fqdn, value });
      }

      if (pending.length > 0) {
        options.store.writePendingTxt(
          pending.map((record) => ({ fqdn: record.fqdn, value: record.value })),
        );
      }

      for (const record of pending) {
        await options.dns.addTxt(record.fqdn, record.value);
      }

      // `<domain>` and `*.<domain>` share one challenge name, so both values
      // reach every nameserver before the CA is told to look at either
      for (const fqdn of new Set(pending.map((item) => item.fqdn))) {
        const values = pending.filter((item) => item.fqdn === fqdn).map((item) => item.value);

        await options.dns.waitForTxt(fqdn, values);
      }

      for (const item of pending) {
        await client.completeChallenge(item.challenge);
        await client.waitForValidStatus(item.challenge);
      }

      const certificateKey = await acme.crypto.createPrivateEcdsaKey();

      const [key, csr] = await acme.crypto.createCsr(
        { commonName: domain, altNames: [...names] },
        certificateKey,
      );

      const finalized = await client.finalizeOrder(order, csr);
      const chainPem = await client.getCertificate(finalized);

      return { keyPem: key.toString(), chainPem };
    } finally {
      await removePendingTxt(options);
    }
  };

  return async (domain) => {
    try {
      if (!(await removePendingTxt(options))) {
        throw new Error('could not remove the TXT values from the previous ACME order');
      }

      return await runOrder(domain);
    } catch (error) {
      throw new Error(formatAcmeError(error), { cause: error });
    }
  };
}

// acme-client loads on the first order, so an impd with HTTPS off never loads it, and
// @impz/testing leaves it out of the dependencies of a consumer that boots impd without HTTPS
async function readAcmeClient(
  caPem: string | null,
  requestTimeoutMs: number,
): Promise<typeof AcmeClient> {
  const acme = await import('acme-client');

  // acme-client sets no time limit of its own, so an unanswered request would hang every renewal
  acme.axios.defaults.timeout = requestTimeoutMs;

  if (caPem !== null) {
    acme.axios.defaults.httpsAgent = new Agent({ ca: caPem });
  }

  return acme;
}

// Under Bun a failed TLS handshake inside acme-client reads only `undefined
// is not an object (evaluating 'response.config')`. Asking the directory
// first, with fetch, gives the real reason.
async function checkDirectory(options: AcmeIssuerOptions, requestTimeoutMs: number): Promise<void> {
  const directoryUrl = options.directoryUrl;

  try {
    const response = await options.fetch(directoryUrl, {
      ...(options.caPem !== null && { tls: { ca: options.caPem } }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${String(response.status)}`);
    }
  } catch (error) {
    throw new Error(`cannot reach the ACME server at ${directoryUrl}: ${getErrorMessage(error)}`, {
      cause: error,
    });
  }
}

async function removePendingTxt(options: AcmeIssuerOptions): Promise<boolean> {
  const records = options.store.readPendingTxt();
  const remaining: TxtValue[] = [];

  const messages = new Map<string, string>();

  for (const record of records) {
    try {
      await options.dns.removeTxt(record);
    } catch (error) {
      remaining.push(record);
      messages.set(record.fqdn, getErrorMessage(error));
    }
  }

  for (const [fqdn, reason] of messages) {
    getImpdLogger('https').warning('could not remove the TXT record {fqdn}: {reason}', {
      fqdn,
      reason,
    });
  }

  if (records.length !== remaining.length) {
    options.store.writePendingTxt(remaining);
  }

  return remaining.length === 0;
}

function formatAcmeError(error: unknown): string {
  const message = getErrorMessage(error);

  if (error instanceof TypeError && message.includes('response.config')) {
    return 'the ACME server did not answer (a connection or TLS failure)';
  }

  return message;
}
