import { randomUUID } from 'node:crypto';
import type { ClientRequest } from 'node:http';
import https from 'node:https';

import type { NodeClient } from '@sentry/electron/main';

import { validateSafeError, type SafeError } from '../shared/telemetry';

import type { ReportingAdapter, UsageEvent } from './telemetry';

export interface PublicReportingConfig {
  posthogProjectKey: string;
  sentryDsn: string;
  releaseChannel: string;
}
export interface ReportingMetadata {
  version: string;
  os: 'macOS' | 'Windows' | 'Linux' | 'unknown';
}
export function usageEndpoint(key: string): string | null {
  return /^phc_[A-Za-z0-9_-]+$/.test(key) ? 'https://eu.i.posthog.com/i/v1/analytics/events' : null;
}
export function sentryEndpoint(dsn: string): { url: string; key: string } | null {
  try {
    const url = new URL(dsn);
    if (
      url.protocol !== 'https:' ||
      !/^[a-zA-Z0-9]+$/.test(url.username) ||
      url.password ||
      !/^\/[0-9]+$/.test(url.pathname) ||
      url.search ||
      url.hash ||
      !/(^|\.)sentry\.io$/.test(url.hostname)
    )
      return null;
    return { url: `https://${url.host}/api${url.pathname}/envelope/`, key: url.username };
  } catch {
    return null;
  }
}
/** No disk, retries or waiting queue. At most two 5-second HTTPS requests per stream. */
export class MemoryTransport {
  private stopped = false;
  private readonly requests = new Set<ClientRequest>();
  post(url: string, headers: Record<string, string>, body: string): Promise<void> {
    if (this.stopped || this.requests.size >= 2 || body.length > 16384) return Promise.resolve();
    // ES2022 build libraries do not expose Promise.withResolvers.
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    let request: ClientRequest | undefined;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      clearTimeout(timer);
      if (request) this.requests.delete(request);
      resolve();
    };
    try {
      request = https.request(url, { method: 'POST', headers, agent: false }, (response) => {
        response.resume();
        response.once('end', finish);
        response.once('error', finish);
      });
      this.requests.add(request);
      request.once('error', finish);
      request.once('close', finish);
      timer = setTimeout(() => {
        request?.destroy();
        finish();
      }, 5000);
      timer.unref();
      request.end(body);
    } catch {
      request?.destroy();
      finish();
    }
    return promise;
  }
  stop(): void {
    this.stopped = true;
    for (const request of this.requests) request.destroy();
    this.requests.clear();
  }
}
export function usagePayload(
  event: UsageEvent,
  metadata: ReportingMetadata,
  channel: string,
  installationId: string
): object | null {
  if (
    !['first_activation', 'activity_day', 'provider_used_day', 'reporting_disabled'].includes(
      event.name
    )
  )
    return null;
  if (
    event.name === 'provider_used_day' &&
    !['google_tv', 'apple_tv', 'fire_tv'].includes(event.family ?? '')
  )
    return null;
  const timestamp = new Date().toISOString();
  return {
    created_at: timestamp,
    batch: [
      {
        event: event.name,
        uuid: randomUUID(),
        distinct_id: installationId,
        timestamp,
        options: { process_person_profile: false },
        properties: {
          schema: 1,
          channel: ['stable', 'beta'].includes(channel) ? channel : 'unknown',
          app_version: metadata.version,
          os: metadata.os,
          // The project must ALSO discard IP data; this skips location enrichment.
          $geoip_disable: true,
          ...(event.name === 'provider_used_day' ? { family: event.family } : {}),
        },
      },
    ],
  };
}
let finalUsageNotificationPending = false;

export function createUsageAdapter(
  config: PublicReportingConfig,
  metadata: ReportingMetadata,
  installationId: string
): Promise<ReportingAdapter<UsageEvent>> {
  const endpoint = usageEndpoint(config.posthogProjectKey);
  if (!endpoint) return Promise.reject(new Error('Usage reporting not configured'));
  const transport = new MemoryTransport();
  let stopped = false;
  const post = (target: MemoryTransport, event: UsageEvent) => {
    const payload = usagePayload(event, metadata, config.releaseChannel, installationId);
    return payload
      ? target.post(
          endpoint,
          {
            Authorization: `Bearer ${config.posthogProjectKey}`,
            'Content-Type': 'application/json',
            'User-Agent': 'gtv-desktop-remote',
            'PostHog-Sdk-Info': 'gtv-direct/1',
            'PostHog-Request-Id': randomUUID(),
            'PostHog-Attempt': '1',
            'PostHog-Request-Timestamp': new Date().toISOString(),
          },
          JSON.stringify(payload)
        )
      : undefined;
  };
  return Promise.resolve({
    send(event: UsageEvent) {
      if (!stopped) return post(transport, event);
    },
    stop(finalEvent?: UsageEvent) {
      if (stopped) return;
      stopped = true;
      transport.stop();
      // Exactly one best-effort final send, isolated from ordinary transport stop.
      // No saved payload, retry, or later upload; the same five-second bound applies.
      if (finalEvent?.name === 'reporting_disabled' && !finalUsageNotificationPending) {
        finalUsageNotificationPending = true;
        const finalTransport = new MemoryTransport();
        try {
          return Promise.resolve(post(finalTransport, finalEvent)).finally(() => {
            finalTransport.stop();
            finalUsageNotificationPending = false;
          });
        } catch {
          finalTransport.stop();
          finalUsageNotificationPending = false;
        }
      }
    },
  });
}
export function sentryPayload(input: unknown, release: string) {
  const safe = validateSafeError(input);
  if (!safe) return null;
  return {
    event_id: randomUUID().replaceAll('-', ''),
    platform: 'javascript',
    level: 'error',
    release: /^gtv-desktop-remote@(?:[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?|unknown)$/.test(
      release
    )
      ? release
      : 'gtv-desktop-remote@unknown',
    tags: { process: safe.process, ...(safe.exitReason ? { exit_reason: safe.exitReason } : {}) },
    exception: {
      values: [{ type: safe.category, value: safe.category, stacktrace: { frames: safe.frames } }],
    },
  };
}
export async function createErrorAdapter(
  config: PublicReportingConfig,
  metadata: ReportingMetadata
): Promise<ReportingAdapter<SafeError>> {
  const endpoint = sentryEndpoint(config.sentryDsn);
  if (!endpoint) throw new Error('Error reporting not configured');
  // Load vendor code only while error reporting is enabled.
  const sdk = await import('@sentry/electron/main');
  const transport = new MemoryTransport();
  let active = true;
  const release = `gtv-desktop-remote@${metadata.version}`;
  let client: NodeClient;
  try {
    // Isolated client, not sdk.init: no global handlers, Electron IPC, utilityProcess
    // monkeypatch, native crash collection or OpenTelemetry setup.
    client = new sdk.NodeClient({
      dsn: config.sentryDsn,
      release,
      stackParser: () => [],
      integrations: [],
      sendDefaultPii: false,
      sendClientReports: false,
      maxBreadcrumbs: 0,
      enableLogs: false,
      enableMetrics: false,
      tracesSampleRate: 0,
      includeLocalVariables: false,
      registerEsmLoaderHooks: false,
      includeServerName: false,
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpHeaders: { request: false, response: false },
        httpBodies: [],
        queryParams: false,
        genAI: { inputs: false, outputs: false },
        stackFrameVariables: false,
        frameContextLines: 0,
      },
      beforeSend: (event) => (active ? event : null),
      transport: () => ({
        flush: () => Promise.resolve(true),
        send(envelope) {
          if (!active) return Promise.resolve({});
          // Do not serialize SDK envelopes: re-project the sole approved error event again.
          for (const [header, payload] of envelope[1]) {
            if (header.type !== 'event' || !payload || typeof payload !== 'object') continue;
            const event = payload as {
              tags?: { process?: unknown; exit_reason?: unknown };
              exception?: { values?: { type?: unknown; stacktrace?: { frames?: unknown } }[] };
            };
            const exception = event.exception?.values?.[0];
            const projected = sentryPayload(
              {
                category: exception?.type,
                process: event.tags?.process,
                frames: exception?.stacktrace?.frames ?? [],
                exitReason: event.tags?.exit_reason,
              },
              release
            );
            if (!projected) continue;
            const body = `${JSON.stringify({ event_id: projected.event_id })}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(projected)}`;
            return transport
              .post(
                endpoint.url,
                {
                  'Content-Type': 'application/x-sentry-envelope',
                  'X-Sentry-Auth': `Sentry sentry_version=7,sentry_key=${endpoint.key}`,
                },
                body
              )
              .then(() => ({}));
          }
          return Promise.resolve({});
        },
      }),
    });
    client.init();
  } catch (error) {
    active = false;
    transport.stop();
    throw error;
  }
  return {
    send(input) {
      if (!active) return;
      const payload = sentryPayload(input, release);
      if (payload) client.captureEvent(payload as Parameters<NodeClient['captureEvent']>[0]);
    },
    stop() {
      active = false;
      transport.stop();
      return Promise.resolve(client.close(0)).then(() => {
        /* SDK close result is not application state. */
      });
    },
  };
}
