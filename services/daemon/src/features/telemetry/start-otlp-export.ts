import { metrics, trace } from '@opentelemetry/api';

interface OtlpExport {
  // sends every span that waits
  readonly flushSpans: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

export async function startOtlpExport(
  env: Readonly<Record<string, string | undefined>>,
  version: string,
): Promise<OtlpExport | null> {
  if ((env['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? '') === '') {
    return null;
  }

  const [metricsExporter, traceExporter, resources, sdkMetrics, sdkTrace] = await Promise.all([
    import('@opentelemetry/exporter-metrics-otlp-proto'),
    import('@opentelemetry/exporter-trace-otlp-proto'),
    import('@opentelemetry/resources'),
    import('@opentelemetry/sdk-metrics'),
    import('@opentelemetry/sdk-trace-base'),
  ]);

  const resource = resources.resourceFromAttributes({
    'service.name': env['OTEL_SERVICE_NAME'] ?? 'impd',
    'service.version': version,
  });

  const exporter = new metricsExporter.OTLPMetricExporter();

  const readTemporality = exporter.selectAggregationTemporality.bind(exporter);

  // OTLP gives a gauge no temporality, but the SDK sends the last value of a cumulative one again
  // when a read of it failed.
  exporter.selectAggregationTemporality = (instrument) =>
    instrument === sdkMetrics.InstrumentType.OBSERVABLE_GAUGE
      ? sdkMetrics.AggregationTemporality.DELTA
      : readTemporality(instrument);

  const meterProvider = new sdkMetrics.MeterProvider({
    resource,
    readers: [new sdkMetrics.PeriodicExportingMetricReader({ exporter })],
  });

  const tracerProvider = new sdkTrace.BasicTracerProvider({
    resource,
    spanProcessors: [new sdkTrace.BatchSpanProcessor(new traceExporter.OTLPTraceExporter())],
  });

  metrics.setGlobalMeterProvider(meterProvider);
  trace.setGlobalTracerProvider(tracerProvider);

  return {
    flushSpans: () => tracerProvider.forceFlush(),
    stop: async () => {
      await Promise.all([meterProvider.shutdown(), tracerProvider.shutdown()]);
    },
  };
}
