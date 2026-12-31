import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChildTests } from '@impz/shared/test-utils/run-child-tests';
import { startOtlpExport } from './start-otlp-export';

// A started export sets the global meter and tracer providers, which the
// run's preload holds, so each case runs as a child `bun test` with no preload.
async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'otlp-export-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return {
    directoryPath: directory,
    exportPath: JSON.stringify(join(import.meta.dir, 'start-otlp-export.ts')),
    apiPath: JSON.stringify(Bun.resolveSync('@opentelemetry/api', import.meta.dir)),
    updateEnvPath: JSON.stringify(Bun.resolveSync('@zgeoff/testing', import.meta.dir)),
    invariantPath: JSON.stringify(Bun.resolveSync('tiny-invariant', import.meta.dir)),

    matchersPath: JSON.stringify(Bun.resolveSync('@zgeoff/bun-test-extended', import.meta.dir)),
  };
}

test('it starts nothing without an endpoint', async () => {
  const started = await startOtlpExport({}, '0.0.0');

  expect(started).toBeNull();
});

test('it starts nothing with an empty endpoint', async () => {
  const started = await startOtlpExport({ OTEL_EXPORTER_OTLP_ENDPOINT: '' }, '0.0.0');

  expect(started).toBeNull();
});

test('it loads no exporter without an endpoint', async () => {
  const ctx = await setupTest();

  const run = runChildTests(
    ctx.directoryPath,
    `import { expect, onTestFinished, test } from 'bun:test';
import { startOtlpExport } from ${ctx.exportPath};
import invariant from ${ctx.invariantPath};
import ${ctx.matchersPath};

// every package of the library but the API, which each instrument needs
function listExporters() {
  return Object.keys(require.cache).filter((path) => /\\/@opentelemetry\\/(?!api\\/)/u.test(path));
}

test('it loads them only with an endpoint', async () => {
  await startOtlpExport({}, '0.3.0');

  const before = listExporters();
  const started = await startOtlpExport({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1' }, '0.3.0');

  onTestFinished(() => Promise.allSettled([started?.stop()]));
  invariant(started);

  expect(before).toStrictEqual([]);
  expect(listExporters()).not.toBeEmpty();
});
`,
  );

  expect(run.output).toInclude(' 1 pass');
  expect(run.exitCode).toBe(0);
});

test('it sends metrics and spans to the collector at the endpoint', async () => {
  const ctx = await setupTest();

  const run = runChildTests(
    ctx.directoryPath,
    `import { expect, onTestFinished, test } from 'bun:test';
import { metrics, trace } from ${ctx.apiPath};
import { startOtlpExport } from ${ctx.exportPath};
import { updateEnv } from ${ctx.updateEnvPath};
import invariant from ${ctx.invariantPath};
import ${ctx.matchersPath};

test('it sends', async () => {
  const received: { path: string; contentType: string | null; bodyBytes: number }[] = [];
  const collector = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const body = await request.arrayBuffer();

      received.push({
        path: new URL(request.url).pathname,
        contentType: request.headers.get('content-type'),
        bodyBytes: body.byteLength,
      });

      return new Response(null, { status: 200 });
    },
  });
  onTestFinished(() => collector.stop(true));

  // the exporters read it from the process environment, not the argument
  updateEnv('OTEL_EXPORTER_OTLP_ENDPOINT', \`http://127.0.0.1:\${String(collector.port)}\`);

  const started = await startOtlpExport(process.env, '0.3.0');
  onTestFinished(() => started?.stop());

  metrics.getMeter('impd').createCounter('imp.test').add(1);
  trace.getTracer('impd').startSpan('imp.test').end();
  invariant(started);
  await started.stop();
  await collector.stop(true);

  const sorted = received.toSorted((a, b) => a.path.localeCompare(b.path));

  expect(sorted.map((each) => [each.path, each.contentType])).toStrictEqual([
    ['/v1/metrics', 'application/x-protobuf'],
    ['/v1/traces', 'application/x-protobuf'],
  ]);
  expect(sorted).toSatisfyAll((each: { bodyBytes: number }) => each.bodyBytes > 0);
});
`,
  );

  expect(run.output).toInclude(' 1 pass');
  expect(run.exitCode).toBe(0);
});

test('it sends no old value of a gauge that it could not read again', async () => {
  const ctx = await setupTest();

  const run = runChildTests(
    ctx.directoryPath,
    `import { expect, onTestFinished, test } from 'bun:test';
import { metrics } from ${ctx.apiPath};
import { startOtlpExport } from ${ctx.exportPath};
import { updateEnv } from ${ctx.updateEnvPath};
import invariant from ${ctx.invariantPath};

test('it leaves the gauge out', async () => {
  const bodies: string[] = [];
  const collector = Bun.serve({
    port: 0,
    fetch: async (request) => {
      bodies.push(await request.text());

      return new Response(null, { status: 200 });
    },
  });
  onTestFinished(() => collector.stop(true));

  updateEnv('OTEL_EXPORTER_OTLP_ENDPOINT', \`http://127.0.0.1:\${String(collector.port)}\`);

  const started = await startOtlpExport(process.env, '0.3.0');
  onTestFinished(() => started?.stop());

  const readings = [600];
  const meter = metrics.getMeter('impd');

  const counter = meter.createCounter('imp.counted');

  counter.add(1);
  meter.createObservableGauge('imp.gauged').addCallback((result) => {
    const reading = readings.shift();

    if (reading !== undefined) {
      result.observe(reading);
    }
  });

  invariant(started);
  await metrics.getMeterProvider().forceFlush();
  counter.add(1);
  await started.stop();
  await collector.stop(true);

  expect(
    bodies.map((body) => ['imp.counted', 'imp.gauged'].filter((name) => body.includes(name))),
  ).toStrictEqual([['imp.counted', 'imp.gauged'], ['imp.counted']]);
});
`,
  );

  expect(run.output).toInclude(' 1 pass');
  expect(run.exitCode).toBe(0);
});

test('it loses no span of a long backlog that is flushed a page at a time', async () => {
  const ctx = await setupTest();

  const run = runChildTests(
    ctx.directoryPath,
    `import { expect, onTestFinished, test } from 'bun:test';
import { trace } from ${ctx.apiPath};
import { startOtlpExport } from ${ctx.exportPath};
import { updateEnv } from ${ctx.updateEnvPath};
import invariant from ${ctx.invariantPath};

test('it sends each span', async () => {
  let sent = 0;
  const collector = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const body = await request.text();

      sent += body.split('imp.test').length - 1;

      return new Response(null, { status: 200 });
    },
  });
  onTestFinished(() => collector.stop(true));

  updateEnv('OTEL_EXPORTER_OTLP_ENDPOINT', \`http://127.0.0.1:\${String(collector.port)}\`);

  const started = await startOtlpExport(process.env, '0.3.0');
  onTestFinished(() => started?.stop());
  invariant(started);

  for (let page = 0; page < 3; page += 1) {
    for (let span = 0; span < 2000; span += 1) {
      trace.getTracer('impd').startSpan('imp.test').end();
    }

    await started.flushSpans();
  }

  expect(sent).toBe(6000);
});
`,
  );

  expect(run.output).toInclude(' 1 pass');
  expect(run.exitCode).toBe(0);
});

test('it names the service and its version in what it sends', async () => {
  const ctx = await setupTest();

  const run = runChildTests(
    ctx.directoryPath,
    `import { expect, onTestFinished, test } from 'bun:test';
import { trace } from ${ctx.apiPath};
import { startOtlpExport } from ${ctx.exportPath};
import { updateEnv } from ${ctx.updateEnvPath};
import invariant from ${ctx.invariantPath};
import ${ctx.matchersPath};

test('it names', async () => {
  const bodies: string[] = [];
  const collector = Bun.serve({
    port: 0,
    fetch: async (request) => {
      bodies.push(await request.text());

      return new Response(null, { status: 200 });
    },
  });
  onTestFinished(() => collector.stop(true));

  updateEnv('OTEL_EXPORTER_OTLP_ENDPOINT', \`http://127.0.0.1:\${String(collector.port)}\`);

  const started = await startOtlpExport(
    { ...process.env, OTEL_SERVICE_NAME: 'impd-staging' },
    '0.3.0',
  );
  onTestFinished(() => started?.stop());

  trace.getTracer('impd').startSpan('imp.test').end();
  invariant(started);
  await started.stop();
  await collector.stop(true);

  expect(bodies).not.toBeEmpty();
  expect(bodies).toSatisfyAll((body: string) => body.includes('impd-staging') && body.includes('0.3.0'));
});
`,
  );

  expect(run.output).toInclude(' 1 pass');
  expect(run.exitCode).toBe(0);
});

test('it rejects its stop when the collector answers with an error', async () => {
  const ctx = await setupTest();

  const run = runChildTests(
    ctx.directoryPath,
    `import { expect, onTestFinished, test } from 'bun:test';
import { trace } from ${ctx.apiPath};
import { startOtlpExport } from ${ctx.exportPath};
import { updateEnv } from ${ctx.updateEnvPath};
import invariant from ${ctx.invariantPath};
import ${ctx.matchersPath};

test('it rejects', async () => {
  const paths: string[] = [];
  const collector = Bun.serve({
    port: 0,
    fetch: (request) => {
      paths.push(new URL(request.url).pathname);

      return new Response('collector down for maintenance', { status: 500 });
    },
  });
  onTestFinished(() => collector.stop(true));

  updateEnv('OTEL_EXPORTER_OTLP_ENDPOINT', \`http://127.0.0.1:\${String(collector.port)}\`);

  const started = await startOtlpExport(process.env, '0.3.0');
  // a second shutdown hands back the span processor's first, rejected, result
  onTestFinished(() => Promise.allSettled([started?.stop()]));

  trace.getTracer('impd').startSpan('imp.test').end();

  invariant(started);

  const stopping = started.stop();

  await expect(stopping).rejects.toThrow();
  await collector.stop(true);
  expect(paths).toContain('/v1/traces');
});
`,
  );

  expect(run.output).toInclude(' 1 pass');
  expect(run.exitCode).toBe(0);
});

test('it rejects its stop when nothing listens at the endpoint', async () => {
  const ctx = await setupTest();

  const run = runChildTests(
    ctx.directoryPath,
    `import { expect, onTestFinished, test } from 'bun:test';
import { trace } from ${ctx.apiPath};
import { startOtlpExport } from ${ctx.exportPath};
import { updateEnv } from ${ctx.updateEnvPath};
import invariant from ${ctx.invariantPath};
import ${ctx.matchersPath};

test('it rejects', async () => {
  const collector = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 200 }) });
  onTestFinished(() => collector.stop(true));
  const deadEndpoint = \`http://127.0.0.1:\${String(collector.port)}\`;

  await collector.stop(true);
  updateEnv('OTEL_EXPORTER_OTLP_ENDPOINT', deadEndpoint);

  // the exporters' own deadline for retrying a refused send; 10 s by default
  updateEnv('OTEL_EXPORTER_OTLP_TIMEOUT', '200');

  const started = await startOtlpExport(process.env, '0.3.0');
  // a second shutdown hands back the span processor's first, rejected, result
  onTestFinished(() => Promise.allSettled([started?.stop()]));

  trace.getTracer('impd').startSpan('imp.test').end();

  invariant(started);

  const stopping = started.stop();

  await expect(stopping).rejects.toThrow();
});
`,
  );

  expect(run.output).toInclude(' 1 pass');
  expect(run.exitCode).toBe(0);
});
