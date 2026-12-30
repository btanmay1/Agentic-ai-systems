import { SpanStatusCode, trace, type Attributes } from '@opentelemetry/api';
import pino from 'pino';
import client from 'prom-client';

export const createLogger = (service: string) =>
  pino({
    level: process.env.LOG_LEVEL ?? 'info',
    base: { service },
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.token', '*.secret', '*.apiKey'],
      censor: '[redacted]',
    },
  });

/** Starts OpenTelemetry when OTEL_EXPORTER_OTLP_ENDPOINT is set. Otherwise spans cost nothing. */
export async function startTracing(serviceName: string): Promise<void> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return;
  const { NodeSDK } = await import('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http');
  new NodeSDK({ serviceName, traceExporter: new OTLPTraceExporter() }).start();
}

export async function withSpan<T>(name: string, attributes: Attributes, fn: () => Promise<T>): Promise<T> {
  return trace.getTracer('agent-platform').startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn();
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.name : 'error' });
      throw err;
    } finally {
      span.end();
    }
  });
}

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });
const registers = [registry];

export const metrics = {
  httpDuration: new client.Histogram({
    name: 'ap_http_request_duration_seconds', help: 'API request duration', labelNames: ['method', 'route', 'status'],
    buckets: [0.005, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5], registers,
  }),
  executions: new client.Counter({ name: 'ap_executions_finished_total', help: 'Finished executions', labelNames: ['status'], registers }),
  executionDuration: new client.Histogram({
    name: 'ap_execution_active_seconds', help: 'Active time per execution', buckets: [0.5, 1, 2, 5, 10, 30, 60, 300, 900, 3600], registers,
  }),
  retries: new client.Counter({ name: 'ap_execution_retries_total', help: 'Automatic retries', registers }),
  modelCalls: new client.Counter({ name: 'ap_model_calls_total', help: 'Model calls', labelNames: ['provider', 'result'], registers }),
  tokens: new client.Counter({ name: 'ap_tokens_total', help: 'Tokens', labelNames: ['provider', 'direction'], registers }),
  toolCalls: new client.Counter({ name: 'ap_tool_calls_total', help: 'Tool calls', labelNames: ['tool', 'result'], registers }),
  queueDepth: new client.Gauge({ name: 'ap_executions_open', help: 'Executions by open status', labelNames: ['status'], registers }),
  runtimes: new client.Gauge({ name: 'ap_runtimes', help: 'Agent runtimes', labelNames: ['status'], registers }),
};

