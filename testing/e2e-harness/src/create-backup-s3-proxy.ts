import { ignoreRejection } from '@zgeoff/std';

interface BackupS3ProxyDeps {
  readonly upstreamPort: number;
  readonly now: () => number;
  readonly readCommittedSnapshotID: () => string | null;
}

interface RetentionObservation {
  readonly snapshotID: string;
  readonly committedSnapshotID: string | null;
  readonly atMs: number;
}

export function createBackupS3Proxy(deps: Readonly<BackupS3ProxyDeps>) {
  const snapshots = new Set<string>();

  const state: {
    gate: PromiseWithResolvers<void> | null;
    isWaiting: boolean;
    retention: 'allowed' | 'denied' | 'next-upload';
    lastUploadedSnapshotID: string | null;
    permittedSnapshotID: string | null;
    refusal: RetentionObservation | null;
    retained: RetentionObservation | null;
  } = {
    gate: null,
    isWaiting: false,
    retention: 'allowed',
    lastUploadedSnapshotID: null,
    permittedSnapshotID: null,
    refusal: null,
    retained: null,
  };

  const observeRetention = (snapshotID: string): RetentionObservation => {
    const recorded = deps.readCommittedSnapshotID();

    // Restic's summary can give the short ID. Resolve it only when it names one upload.
    const matches =
      recorded === null || !/^[0-9a-f]{8,64}$/u.test(recorded)
        ? []
        : [...snapshots].filter((id) => id.startsWith(recorded));

    return {
      snapshotID,
      committedSnapshotID: matches.length === 1 ? (matches[0] ?? null) : null,
      atMs: deps.now(),
    };
  };

  return async (request: Request, server: Pick<Bun.Server<undefined>, 'stop'>) => {
    const url = new URL(request.url);

    const path = url.pathname;

    if (request.method === 'POST' && path.startsWith('/__backup_test__/')) {
      const action = path.slice('/__backup_test__/'.length);

      if (action === 'hold') {
        state.gate = Promise.withResolvers<void>();
      } else if (action === 'release') {
        state.gate?.resolve();
        state.gate = null;
      } else if (action === 'deny-retention') {
        state.retention = 'denied';
        state.refusal = null;
      } else if (action === 'allow-retention-on-next-upload') {
        state.retention = 'next-upload';
        state.permittedSnapshotID = null;
        state.retained = null;
        state.gate = Promise.withResolvers<void>();
      } else if (action === 'stop') {
        state.gate?.resolve();

        ignoreRejection(
          server.stop(),
          'the fixture sends its stop response before the server drains',
        );
      } else if (action !== 'status') {
        return new Response(null, { status: 404 });
      }

      return Response.json({
        isWaiting: state.isWaiting,
        lastUploadedSnapshotID: state.lastUploadedSnapshotID,
        refusal: state.refusal,
        retained: state.retained,
      });
    }

    const snapshotID =
      request.method === 'PUT' && path.startsWith('/imp-e2e/snapshots/')
        ? path.slice('/imp-e2e/snapshots/'.length)
        : null;

    // Let the retention upload through, then keep the next upload out of the list until release.
    if (
      snapshotID !== null &&
      state.gate !== null &&
      (state.retention !== 'next-upload' || state.permittedSnapshotID !== null)
    ) {
      state.isWaiting = true;

      await state.gate.promise;

      state.isWaiting = false;
    }

    const deletesSnapshot = request.method === 'DELETE' && path.startsWith('/imp-e2e/snapshots/');

    const bulkDelete =
      state.retention !== 'allowed' && request.method === 'POST' && url.searchParams.has('delete')
        ? await request.clone().text()
        : '';

    const removesSnapshot = deletesSnapshot || bulkDelete.includes('<Key>snapshots/');
    const uploaded = state.lastUploadedSnapshotID;

    const permitsRetention =
      state.retention === 'allowed' ||
      (state.retention === 'next-upload' &&
        uploaded !== null &&
        uploaded === state.permittedSnapshotID);

    if (removesSnapshot && !permitsRetention) {
      if (state.retention === 'denied' && uploaded !== null) {
        state.refusal ??= observeRetention(uploaded);
      }

      return new Response(
        '<Error><Code>AccessDenied</Code><Message>Retention denied</Message></Error>',
        {
          status: 403,
          headers: { 'Content-Type': 'application/xml' },
        },
      );
    }

    const retained =
      removesSnapshot &&
      state.retention === 'next-upload' &&
      state.retained === null &&
      uploaded !== null
        ? observeRetention(uploaded)
        : null;

    // Keep the signed Host header while forwarding to SeaweedFS's private port.
    url.port = String(deps.upstreamPort);

    const response = await fetch(url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: 'manual',
    });

    if (snapshotID !== null && response.ok) {
      snapshots.add(snapshotID);

      state.lastUploadedSnapshotID = snapshotID;

      if (state.retention === 'next-upload') {
        state.permittedSnapshotID ??= snapshotID;
      }
    }

    if (retained !== null && response.ok) {
      state.retained ??= retained;
    }

    return response;
  };
}
