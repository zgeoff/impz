import { ExecError, createImpClient, isDefinedError, safe, waitForOperation } from '@impz/client';
import type { Imp } from '@impz/client';

const imp = createImpClient({ url: 'http://localhost:7070', token: 'token' });

export async function runReadmeExample(): Promise<Imp> {
  const created = await imp.imps.create({ name: 'dev', memoryMib: 2048 });

  if (created.operationID !== null) {
    await waitForOperation(imp, created.operationID);
  }

  await imp.checkpoints.create({ name: 'dev', label: 'clean', waitSeconds: 25 });
  await imp.imps.fork({ source: 'dev', name: 'dev-2', checkpoint: 'clean', waitSeconds: 25 });

  const [startError, started] = await safe(imp.imps.start({ name: 'dev', waitSeconds: 25 }));

  if (isDefinedError(startError) && startError.code === 'RAM_BUDGET_EXCEEDED') {
    throw new Error(`needs ${String(startError.data.requestedMib)} MiB`);
  }

  if (started?.error) {
    throw new Error(`${started.error.code}: ${started.error.message}`);
  }

  const check = await imp.checkServer({ signal: AbortSignal.timeout(5000) });
  const result = await imp.run('dev', ['uname', '-a'], { stdin: 'hi' });
  const shell = await imp.openConsole('dev', { cols: 80, rows: 24 });

  await shell.write('exit\n');

  shell.resize(100, 30);

  const exit = await shell.exit.catch((error: unknown) => {
    if (error instanceof ExecError && error.code === 'RESTARTING') {
      return { code: null, signal: null };
    }

    throw error;
  });

  if (result.code !== 0 || exit.code !== 0 || result.stdout.byteLength === 0) {
    throw new Error('unexpected');
  }

  return check.compatible && started?.result ? started.result : imp.requireAwake('dev');
}
