import { ignoreRejection } from '@zgeoff/std';

interface BackupProxyState {
  gate: PromiseWithResolvers<void> | null;
  isWaiting: boolean;
  deniesRetention: boolean;
  refusedDeletes: number;
  lastUploadedSnapshotID: string | null;
}

const state: BackupProxyState = {
  gate: null,
  isWaiting: false,
  deniesRetention: false,
  refusedDeletes: 0,
  lastUploadedSnapshotID: null,
};

Bun.serve({
  hostname: '127.0.0.1',
  port: 9000,
  idleTimeout: 0,
  async fetch(request, server) {
    const url = new URL(request.url);

    const path = url.pathname;

    if (request.method === 'POST' && path.startsWith('/__backup_test__/')) {
      const action = path.slice('/__backup_test__/'.length);

      if (action === 'hold') {
        state.gate = Promise.withResolvers<void>();
      } else if (action === 'release') {
        state.gate?.resolve();
        state.gate = null;
      } else if (action === 'deny-retention' || action === 'allow-retention') {
        state.deniesRetention = action === 'deny-retention';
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
        refusedDeletes: state.refusedDeletes,
        lastUploadedSnapshotID: state.lastUploadedSnapshotID,
      });
    }

    const snapshotID =
      request.method === 'PUT' && path.startsWith('/imp-e2e/snapshots/')
        ? path.slice('/imp-e2e/snapshots/'.length)
        : null;

    if (snapshotID !== null && state.gate !== null) {
      state.isWaiting = true;

      await state.gate.promise;

      state.isWaiting = false;
    }

    const deletesSnapshot = request.method === 'DELETE' && path.startsWith('/imp-e2e/snapshots/');

    const bulkDelete =
      state.deniesRetention && request.method === 'POST' && url.searchParams.has('delete')
        ? await request.clone().text()
        : '';

    if (state.deniesRetention && (deletesSnapshot || bulkDelete.includes('<Key>snapshots/'))) {
      state.refusedDeletes += 1;

      return new Response(
        '<Error><Code>AccessDenied</Code><Message>Retention denied</Message></Error>',
        {
          status: 403,
          headers: { 'Content-Type': 'application/xml' },
        },
      );
    }

    // Keep the signed Host header while forwarding to SeaweedFS's private port.
    url.port = '19000';

    const response = await fetch(url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: 'manual',
    });

    if (snapshotID !== null && response.ok) {
      state.lastUploadedSnapshotID = snapshotID;
    }

    return response;
  },
});
