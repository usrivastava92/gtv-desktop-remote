import { EventEmitter } from 'node:events';
import type { ClientRequest } from 'node:http';
import https from 'node:https';

import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import {
  createErrorAdapter,
  createUsageAdapter,
  MemoryTransport,
  sentryEndpoint,
  sentryPayload,
  usageEndpoint,
  usagePayload,
} from '../../../src/main/telemetryAdapters';
import { sanitizeError } from '../../../src/shared/telemetry';

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('Expected telemetry fixture value');
  return value;
}
interface TestRequest extends EventEmitter {
  end: Mock<(body: string) => void>;
  destroy: Mock<() => TestRequest>;
}
function requestBody(requests: TestRequest[], index: number): string {
  return required(required(requests[index]).end.mock.calls[0])[0];
}
interface TestOptions {
  integrations: unknown[];
  sendClientReports: boolean;
  enableMetrics: boolean;
  enableLogs: boolean;
  transport: () => {
    send: (envelope: [object, [{ type: string }, unknown][]]) => Promise<unknown>;
  };
}
const sdk = vi.hoisted(() => ({
  options: null as TestOptions | null,
  init: vi.fn(),
  close: vi.fn(),
  capture: vi.fn(),
}));
vi.mock('@sentry/electron/main', () => ({
  NodeClient: class {
    constructor(options: TestOptions) {
      sdk.options = options;
    }
    init = sdk.init;
    close = () => {
      sdk.close();
      return Promise.resolve(true);
    };
    captureEvent = (event: unknown) => {
      sdk.capture(event);
      const options = sdk.options;
      if (!options) throw new Error('SDK client options were not initialized');
      void options.transport().send([{}, [[{ type: 'event' }, event]]]);
    };
  },
}));
const config = {
  posthogProjectKey: 'phc_test123',
  sentryDsn: 'https://public@o1.ingest.sentry.io/123',
  releaseChannel: 'unknown',
};
const metadata = { version: '3.0.0', os: 'Linux' as const };
function intercept() {
  const requests: TestRequest[] = [];
  const request = vi.spyOn(https, 'request').mockImplementation(() => {
    const pending: TestRequest = Object.assign(new EventEmitter(), {
      end: vi.fn<(body: string) => void>(),
      destroy: vi.fn<() => TestRequest>(),
    });
    pending.destroy.mockImplementation(() => {
      pending.emit('close');
      return pending;
    });
    requests.push(pending);
    return pending as unknown as ClientRequest;
  });
  return { requests, request };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe('memory-only vendor adapters', () => {
  it('allows only public hosted endpoints and minimizes exact protocol fields', () => {
    expect(usageEndpoint('phc_test123')).toBe('https://eu.i.posthog.com/i/v1/analytics/events');
    expect(usageEndpoint('invalid')).toBeNull();
    expect(sentryEndpoint('https://public@attacker.example/123')).toBeNull();
    expect(sentryEndpoint('http://public@sentry.io/123')).toBeNull();
    expect(sentryEndpoint('https://public:SECRET@sentry.io/123')).toBeNull();
    const payload = usagePayload(
      { name: 'provider_used_day', family: 'fire_tv' },
      metadata,
      'untrusted acquisition',
      'ephemeral'
    );
    expect(payload).toMatchObject({
      batch: [
        {
          event: 'provider_used_day',
          distinct_id: 'ephemeral',
          options: { process_person_profile: false },
          properties: {
            schema: 1,
            channel: 'unknown',
            family: 'fire_tv',
            app_version: '3.0.0',
            os: 'Linux',
            $geoip_disable: true,
          },
        },
      ],
    });
    const json = JSON.stringify(payload);
    for (const forbidden of [
      'locale',
      'osVersion',
      'engineVersion',
      'deviceId',
      'model',
      'untrusted acquisition',
    ])
      expect(json).not.toContain(forbidden);
  });
  it('bounds in-flight requests to two, drops excess without queue, times out without retries, aborts on withdrawal', async () => {
    vi.useFakeTimers();
    const h = intercept();
    const transport = new MemoryTransport();
    const promises = Array.from({ length: 1000 }, () =>
      transport.post('https://eu.i.posthog.com/i/v1/analytics/events', {}, '{}')
    );
    expect(h.request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all(promises);
    expect(h.requests.every((request) => request.destroy.mock.calls.length === 1)).toBe(true);
    expect(h.request).toHaveBeenCalledTimes(2);
    const pending = transport.post('https://eu.i.posthog.com/i/v1/analytics/events', {}, '{}');
    transport.stop();
    await pending;
    await transport.post('https://eu.i.posthog.com/i/v1/analytics/events', {}, '{}');
    expect(h.request).toHaveBeenCalledTimes(3);
    expect(required(h.requests[2]).destroy).toHaveBeenCalledOnce();
  });
  it('observes offline and synchronous request failures without rejection', async () => {
    const h = intercept();
    const transport = new MemoryTransport();
    const pending = transport.post('https://eu.i.posthog.com/i/v1/analytics/events', {}, '{}');
    required(h.requests[0]).emit('error', new Error('offline SECRET'));
    await expect(pending).resolves.toBeUndefined();
    h.request.mockImplementationOnce(() => {
      throw new Error('request failure');
    });
    await expect(
      transport.post('https://eu.i.posthog.com/i/v1/analytics/events', {}, '{}')
    ).resolves.toBeUndefined();
    transport.stop();
  });
  it('sends PostHog v1 payload and stops without replay after re-opt-in', async () => {
    const h = intercept();
    const installationId = 'stable-installation-id';
    const adapter = await createUsageAdapter(config, metadata, installationId);
    const pending = adapter.send({ name: 'activity_day' });
    expect(required(h.request.mock.calls[0])[0]).toBe(
      'https://eu.i.posthog.com/i/v1/analytics/events'
    );
    const first = JSON.parse(requestBody(h.requests, 0)) as {
      batch: { distinct_id: string; options: object; properties: object }[];
    };
    const firstEvent = required(first.batch[0]);
    expect(firstEvent.distinct_id).toBe(installationId);
    expect(firstEvent.options).toEqual({ process_person_profile: false });
    expect(firstEvent.properties).toMatchObject({ $geoip_disable: true });
    await adapter.stop();
    await pending;
    await adapter.send({ name: 'activity_day' });
    expect(h.request).toHaveBeenCalledOnce();
    const next = await createUsageAdapter(config, metadata, installationId);
    const nextSend = next.send({ name: 'activity_day' });
    const nextPayload = JSON.parse(requestBody(h.requests, 1)) as typeof first;
    expect(required(nextPayload.batch[0]).distinct_id).toBe(installationId);
    await next.stop();
    await nextSend;
  });
  it('limits pending reporting-disabled notifications to one across rapid adapter restarts', async () => {
    vi.useFakeTimers();
    const h = intercept();
    const installationId = 'stable-installation-id';
    const first = await createUsageAdapter(config, metadata, installationId);
    const ordinary = first.send({ name: 'activity_day' });
    const final = first.stop({ name: 'reporting_disabled' });
    expect(required(h.requests[0]).destroy).toHaveBeenCalledOnce();
    expect(h.request).toHaveBeenCalledTimes(2);
    const body = JSON.parse(requestBody(h.requests, 1)) as {
      batch: { event: string; distinct_id: string }[];
    };
    const finalEvent = required(body.batch[0]);
    expect(finalEvent.event).toBe('reporting_disabled');
    expect(finalEvent.distinct_id).toBe(installationId);

    await ordinary;
    await first.send({ name: 'activity_day' });
    await first.stop({ name: 'reporting_disabled' });
    expect(h.request).toHaveBeenCalledTimes(2);
    const second = await createUsageAdapter(config, metadata, installationId);
    const secondFinal = second.stop({ name: 'reporting_disabled' });
    expect(h.request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    await final;
    await secondFinal;
    expect(h.request).toHaveBeenCalledTimes(2);

    const third = await createUsageAdapter(config, metadata, installationId);
    const thirdFinal = third.stop({ name: 'reporting_disabled' });
    expect(h.request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5000);
    await thirdFinal;
    expect(h.request).toHaveBeenCalledTimes(3);
  });
  it('uses isolated Sentry SDK client and reprojects only error envelopes at the final transport boundary', async () => {
    const h = intercept();
    const adapter = await createErrorAdapter(config, metadata);
    expect(sdk.options).toMatchObject({
      integrations: [],
      sendClientReports: false,
      enableMetrics: false,
      enableLogs: false,
    });
    const transport = required(sdk.options).transport();
    for (const type of [
      'session',
      'sessions',
      'attachment',
      'transaction',
      'profile',
      'log',
      'metric',
      'client_report',
      'replay_event',
    ])
      await transport.send([{}, [[{ type }, { SECRET: 'secret' }]]]);
    expect(h.request).not.toHaveBeenCalled();
    const pending = transport.send([
      { SECRET: 'envelope secret' },
      [
        [
          { type: 'event' },
          {
            user: { ip_address: '10.0.0.8' },
            breadcrumbs: ['PAIRING_SECRET'],
            contexts: { gpu: 'PRIVATE' },
            tags: { process: 'renderer', secret: 'SECRET' },
            exception: {
              values: [
                {
                  type: 'TypeError',
                  value: 'TYPED_SECRET',
                  stacktrace: {
                    frames: [
                      {
                        filename: '/Users/PRIVATE/main.ts',
                        lineno: 12,
                        colno: 4,
                        vars: { pin: 'SECRET' },
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      ],
    ]);
    expect(h.request).toHaveBeenCalledOnce();
    const json = requestBody(h.requests, 0);
    for (const canary of [
      'SECRET',
      'PRIVATE',
      '10.0.0.8',
      'breadcrumbs',
      'contexts',
      'user',
      'vars',
    ])
      expect(json).not.toContain(canary);
    expect(json).toContain('app:///main.ts');
    expect(json).toContain('gtv-desktop-remote@3.0.0');
    await adapter.stop();
    await pending;
    await transport.send([
      {},
      [
        [
          { type: 'event' },
          { tags: { process: 'main' }, exception: { values: [{ type: 'Error' }] } },
        ],
      ],
    ]);
    expect(h.request).toHaveBeenCalledOnce();
    expect(
      sentryPayload(
        {
          category: 'RendererExit',
          process: 'renderer',
          frames: [],
          exitReason: 'oom',
          secret: 'SECRET',
        },
        'release'
      )
    ).toMatchObject({ tags: { process: 'renderer', exit_reason: 'oom' } });
  });
});

it('isolates SDK initialization failure before any request and permits a fresh adapter', async () => {
  const h = intercept();
  sdk.init.mockImplementationOnce(() => {
    throw new Error('SDK initialization failed');
  });
  await expect(createErrorAdapter(config, metadata)).rejects.toThrow('SDK initialization failed');
  expect(h.request).not.toHaveBeenCalled();
  const adapter = await createErrorAdapter(config, metadata);
  await adapter.stop();
  expect(h.request).not.toHaveBeenCalled();
});

it('preserves sanitized oldest-to-newest frames through SDK and final envelope with a matching event ID', async () => {
  const h = intercept();
  const adapter = await createErrorAdapter(config, metadata);
  const error = new TypeError('PRIVATE MESSAGE');
  error.stack =
    'TypeError: PRIVATE MESSAGE\n at newest (/Users/PRIVATE/main.ts:20:4)\n at oldest (/Users/PRIVATE/preload.ts:10:2)';
  const safe = sanitizeError(error, 'main');
  expect(safe.frames.map((frame) => frame.lineno)).toEqual([10, 20]);
  await adapter.send(safe);
  const body = requestBody(h.requests, 0);
  const lines = body.split('\n');
  const header = JSON.parse(required(lines[0])) as { event_id: string };
  const payload = JSON.parse(required(lines[2])) as {
    event_id: string;
    exception: { values: { stacktrace: { frames: { lineno: number }[] } }[] };
  };
  expect(header.event_id).toMatch(/^[a-f0-9]{32}$/);
  expect(payload.event_id).toBe(header.event_id);
  expect(
    required(payload.exception.values[0]).stacktrace.frames.map((frame) => frame.lineno)
  ).toEqual([10, 20]);
  expect(body).not.toContain('PRIVATE');
  await adapter.stop();
});

it('keeps only the newest eight approved raw frames before reversing', () => {
  const error = new Error('SECRET');
  error.stack = `Error: SECRET\n at ignored (/SECRET/unapproved.js:1:1)\n${Array.from({ length: 10 }, (_, index) => ` at frame (/PRIVATE/main.ts:${(index + 1).toString()}:1)`).join('\n')}`;
  expect(sanitizeError(error, 'main').frames.map((frame) => frame.lineno)).toEqual([
    8, 7, 6, 5, 4, 3, 2, 1,
  ]);
});
