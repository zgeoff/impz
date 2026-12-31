import { getErrorMessage } from '@impz/shared';
import type { Log } from '../../../core/tables/types';
import type { HttpsInfo } from '../types';
import type { CertStore, Certificate } from './cert-store';
import type { IssueCertificate } from './create-acme-issuer';
import type { CertificateInfo } from './plan-renewal';
import { planRenewal, readBackoffMs } from './plan-renewal';
import { readCertificateInfo } from './read-certificate-info';

export interface CertManager {
  readonly load: () => Certificate | null;

  readonly renew: () => Promise<Certificate | null>;
  readonly readStatus: () => HttpsInfo['certificate'];
}

interface CertManagerOptions {
  readonly domain: string;
  readonly store: CertStore;
  readonly issue: IssueCertificate;
  readonly now: () => number;
  readonly log: Log;
}

export function createCertManager(options: CertManagerOptions): CertManager {
  const domain = options.domain;
  const log = options.log;
  const store = options.store;
  let running: Promise<Certificate | null> | null = null;
  let loggedWaitUntil: number | null = null;

  const tryRenewal = async (): Promise<Certificate | null> => {
    const attempts = store.readAttempts();
    const now = options.now();

    const decision = planRenewal({
      info: readInfo(store.readCertificate(), log),
      domain,
      attempts,
      now,
    });

    if (decision.kind === 'keep') {
      return null;
    }

    if (decision.kind === 'wait') {
      if (loggedWaitUntil !== decision.until) {
        loggedWaitUntil = decision.until;

        log.info('{reason}; the next try is after {until}', {
          reason: decision.reason,
          until: new Date(decision.until).toISOString(),
        });
      }

      return null;
    }

    log.info('asking for a certificate for {domain} and *.{domain}: {reason}', {
      domain,
      reason: decision.reason,
    });

    const failures = attempts.failures + 1;

    store.writeAttempts({ failures, lastAttemptAt: now, lastError: attempts.lastError });

    let certificate: Certificate;

    try {
      certificate = await options.issue(domain, store.writeCertificate);
    } catch (error) {
      const reason = getErrorMessage(error);

      const retryAt = new Date(now + readBackoffMs(failures)).toISOString();

      store.writeAttempts({ failures, lastAttemptAt: now, lastError: reason });

      loggedWaitUntil = now + readBackoffMs(failures);

      log.warn('no certificate for {domain}: {reason}; the next try is after {retryAt}', {
        domain,
        reason,
        retryAt,
      });

      return null;
    }

    try {
      store.writeAttempts({ failures: 0, lastAttemptAt: now, lastError: null });
    } catch (error) {
      log.warn('cannot reset certificate attempts for {domain}: {error}', {
        domain,
        error: getErrorMessage(error),
      });
    }

    const info = readInfo(certificate, log);
    const tookMs = options.now() - now;

    log.info('got a certificate for {domain}, expiring {notAfter}, in {tookMs}ms', {
      domain,
      notAfter: info?.notAfter.toISOString() ?? 'at an unknown time',
      tookMs: String(tookMs),
    });

    return certificate;
  };

  const runRenewal = async (): Promise<Certificate | null> => {
    try {
      return await tryRenewal();
    } catch (error) {
      log.warn('renewal failed: {error}', { error: getErrorMessage(error) });

      return null;
    } finally {
      running = null;
    }
  };

  return {
    load: () => {
      const certificate = store.readCertificate();
      const info = readInfo(certificate, log);

      if (certificate === null || info === null) {
        return null;
      }

      if (info.notAfter.getTime() <= options.now()) {
        log.info('the stored certificate expired {notAfter}; serving it until a renewal succeeds', {
          notAfter: info.notAfter.toISOString(),
        });
      }

      return certificate;
    },
    renew: () => {
      running ??= runRenewal();

      return running;
    },
    readStatus: () => {
      const info = readInfo(store.readCertificate(), log);
      const attempts = store.readAttempts();
      const decision = planRenewal({ info, domain, attempts, now: options.now() });

      return {
        expiresAt: info?.notAfter ?? null,
        lastError: decision.kind === 'keep' ? null : attempts.lastError,
        nextTryAt: decision.kind === 'wait' && running === null ? new Date(decision.until) : null,
      };
    },
  };
}

function readInfo(certificate: Certificate | null, log: Log): CertificateInfo | null {
  if (certificate === null) {
    return null;
  }

  try {
    return readCertificateInfo(certificate.chainPem);
  } catch (error) {
    log.warn('cannot read the stored certificate: {error}', { error: getErrorMessage(error) });

    return null;
  }
}
