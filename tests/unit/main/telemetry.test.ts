import { describe, expect, it, vi } from 'vitest';

import {
  parseUsageSuppression,
  TelemetryController,
  type ReportingAdapter,
  type UsageEvent,
  type UsageSuppression,
} from '../../../src/main/telemetry';
import { sanitizeError, type SafeError } from '../../../src/shared/telemetry';

async function settle() {
  for (let index = 0; index < 12; index++) await Promise.resolve();
}
function setup() {
  const usage = {
    send: vi.fn<(event: UsageEvent) => void | Promise<void>>(),
    stop: vi.fn<(finalEvent?: UsageEvent) => void>(),
  };
  const errors = {
    send: vi.fn<(event: SafeError) => void | Promise<void>>(),
    stop: vi.fn<() => void>(),
  };
  let now = Date.UTC(2026, 0, 1);
  let saved: UsageSuppression | null = null;
  const options = {
    usage: vi.fn<(installationId: string) => Promise<ReportingAdapter<UsageEvent>>>(() =>
      Promise.resolve(usage)
    ),
    errors: vi.fn((): Promise<ReportingAdapter<SafeError>> => Promise.resolve(errors)),
    loadUsage: vi.fn(() => Promise.resolve(saved)),
    saveUsage: vi.fn((state: UsageSuppression) => {
      saved = state;
      return Promise.resolve();
    }),
    now: () => now,
  };
  const controller = new TelemetryController(options);
  return {
    controller,
    options,
    usage,
    errors,
    nextDay: () => {
      now += 86400000;
    },
  };
}
describe('main-owned optional reporting', () => {
  it('does not initialize or replay pre-consent activity/errors; independent switches stop/drop immediately', async () => {
    const h = setup();
    h.controller.activity('google_tv');
    h.controller.error(new Error('PRECONSENT_SECRET'));
    await settle();
    expect(h.options.usage).not.toHaveBeenCalled();
    expect(h.options.errors).not.toHaveBeenCalled();
    h.controller.configure({ usageReporting: true, errorReporting: false });
    await settle();
    expect(h.usage.send.mock.calls.map(([event]) => event.name)).toEqual([
      'first_activation',
      'activity_day',
    ]);
    expect(h.options.errors).not.toHaveBeenCalled();
    h.controller.configure({ usageReporting: true, errorReporting: true });
    await settle();
    expect(h.errors.send).not.toHaveBeenCalled();
    h.controller.error(new TypeError('SECRET'));
    expect(h.errors.send).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'TypeError', process: 'main' })
    );
    h.controller.configure({ usageReporting: false, errorReporting: true });
    expect(h.usage.stop).toHaveBeenCalledOnce();
    expect(h.errors.stop).not.toHaveBeenCalled();
    h.controller.shutdown();
    expect(h.errors.stop).toHaveBeenCalledOnce();
  });
  it('parses legacy suppression fields and retains only valid installation UUIDs', () => {
    const legacy = { first: true, day: '2026-01-02', families: ['activity', 'google_tv'] };
    expect(parseUsageSuppression(legacy)).toEqual(legacy);
    const installationId = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';
    expect(parseUsageSuppression({ ...legacy, installationId })).toEqual({
      ...legacy,
      installationId,
    });
    expect(parseUsageSuppression({ ...legacy, installationId: 'not-a-uuid' })).toEqual(legacy);
  });
  it('starts a fresh suppression ledger for legacy state without an installation identity', async () => {
    const h = setup();
    h.options.loadUsage.mockResolvedValue({
      first: true,
      day: '2026-01-01',
      families: ['activity', 'google_tv'],
    });
    h.controller.configure({ usageReporting: true, errorReporting: false });
    await settle();
    expect(h.usage.send.mock.calls.map(([event]) => event.name)).toEqual([
      'first_activation',
      'activity_day',
    ]);
    h.controller.shutdown();
  });
  it('persists one stable installation UUID across controller restarts and isolates profiles', async () => {
    const h = setup();
    h.controller.configure({ usageReporting: true, errorReporting: false });
    await settle();
    const firstId = h.options.usage.mock.calls[0]?.[0];
    expect(firstId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    h.controller.shutdown();
    const restarted = new TelemetryController(h.options);
    restarted.configure({ usageReporting: true, errorReporting: false });
    await settle();
    expect(h.options.usage.mock.calls[1]?.[0]).toBe(firstId);
    restarted.shutdown();

    let freshState: UsageSuppression | null = null;
    const freshOptions = {
      ...h.options,
      usage: vi.fn(h.options.usage.getMockImplementation()),
      loadUsage: vi.fn(() => Promise.resolve(freshState)),
      saveUsage: vi.fn((state: UsageSuppression) => {
        freshState = state;
        return Promise.resolve();
      }),
    };
    const freshProfile = new TelemetryController(freshOptions);
    freshProfile.configure({ usageReporting: true, errorReporting: false });
    await settle();
    expect(freshOptions.usage.mock.calls[0]?.[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(freshOptions.usage.mock.calls[0]?.[0]).not.toBe(firstId);
    freshProfile.shutdown();
  });
  it('sends an explicit withdrawal only once per transition and never on shutdown', async () => {
    const h = setup();
    h.controller.configure({ usageReporting: true, errorReporting: false });
    await settle();
    h.usage.send.mockClear();
    h.controller.configure({ usageReporting: false, errorReporting: false });
    expect(h.usage.stop).toHaveBeenCalledOnce();
    expect(h.usage.stop).toHaveBeenCalledWith({ name: 'reporting_disabled' });
    h.controller.activity('fire_tv');
    h.controller.configure({ usageReporting: false, errorReporting: false });
    h.controller.shutdown();
    expect(h.usage.send).not.toHaveBeenCalled();
    expect(h.usage.stop).toHaveBeenCalledOnce();
  });
  it('stops an initialized usage adapter after consent is withdrawn during initialization', async () => {
    const h = setup();
    let resolve!: (adapter: ReportingAdapter<UsageEvent>) => void;
    const pending = new Promise<ReportingAdapter<UsageEvent>>((done) => {
      resolve = done;
    });
    h.options.usage.mockReturnValueOnce(pending);
    h.controller.configure({ usageReporting: true, errorReporting: false });
    await settle();
    const activityBeforeInit = h.usage.send.mock.calls.length;
    h.controller.configure({ usageReporting: false, errorReporting: false });
    const stale = { send: vi.fn(), stop: vi.fn() };
    resolve(stale);
    await settle();
    expect(stale.stop).toHaveBeenCalledOnce();
    expect(stale.stop.mock.calls[0]?.[0]).toBeUndefined();
    expect(stale.send).not.toHaveBeenCalled();
    expect(h.usage.send).toHaveBeenCalledTimes(activityBeforeInit);
    h.controller.configure({ usageReporting: true, errorReporting: false });
    await settle();
    expect(h.options.usage.mock.calls.at(-1)?.[0]).toBe(h.options.usage.mock.calls[0]?.[0]);
  });
  it('suppresses first activation across restart and activity/provider use per UTC day', async () => {
    const h = setup();
    h.controller.configure({ usageReporting: true, errorReporting: false });
    await settle();
    for (let index = 0; index < 100; index++) h.controller.activity('google_tv');
    h.controller.activity('apple_tv');
    await settle();
    expect(h.usage.send).toHaveBeenCalledTimes(4);
    h.controller.shutdown();
    const restarted = new TelemetryController(h.options);
    restarted.configure({ usageReporting: true, errorReporting: false });
    await settle();
    restarted.activity('google_tv');
    await settle();
    expect(h.usage.send).toHaveBeenCalledTimes(4);
    h.nextDay();
    restarted.activity('fire_tv');
    await settle();
    expect(h.usage.send.mock.calls.slice(-2).map(([event]) => event.name)).toEqual([
      'activity_day',
      'provider_used_day',
    ]);
    expect(JSON.stringify(h.options.saveUsage.mock.calls)).not.toContain('session');
  });
  it('drops events during init, disables during init, and restarts only a fresh consent generation', async () => {
    const h = setup();
    // Project tests target ES2022, before Promise.withResolvers.
    let resolve!: (adapter: ReportingAdapter<SafeError>) => void;
    const pending = new Promise<ReportingAdapter<SafeError>>((done) => {
      resolve = done;
    });
    h.options.errors.mockReturnValueOnce(pending);
    h.controller.configure({ usageReporting: false, errorReporting: true });
    await settle();
    h.controller.error(new Error('not queued'));
    h.controller.configure({ usageReporting: false, errorReporting: false });
    h.controller.configure({ usageReporting: false, errorReporting: true });
    const stale = { send: vi.fn(), stop: vi.fn() };
    resolve(stale);
    await settle();
    expect(stale.stop).toHaveBeenCalledOnce();
    expect(stale.send).not.toHaveBeenCalled();
    expect(h.options.errors).toHaveBeenCalledTimes(2);
    h.controller.error(new Error('current'));
    expect(h.errors.send).toHaveBeenCalledOnce();
  });
  it('does not send a final usage event during normal shutdown', async () => {
    const h = setup();
    h.controller.configure({ usageReporting: true, errorReporting: false });
    await settle();
    h.usage.stop.mockClear();
    h.controller.shutdown();
    expect(h.usage.stop).toHaveBeenCalledOnce();
    expect(h.usage.stop.mock.calls[0]?.[0]).toBeUndefined();
  });
  it('isolates sync throws, init rejection, storage failure, rejected sends and shutdown failure', async () => {
    const h = setup();
    h.options.usage.mockImplementationOnce(() => {
      throw new Error('offline');
    });
    h.options.errors.mockRejectedValueOnce(new Error('init failure'));
    expect(() => {
      h.controller.configure({ usageReporting: true, errorReporting: true });
    }).not.toThrow();
    await settle();
    h.controller.shutdown();
    h.errors.send.mockImplementation(() => Promise.reject(new Error('send failed')));
    h.errors.stop.mockImplementation(() => {
      throw new Error('stop failed');
    });
    h.controller.configure({ usageReporting: false, errorReporting: true });
    await settle();
    expect(() => {
      h.controller.error(new Error('application action'));
    }).not.toThrow();
    h.controller.shutdown();
    await settle();
    expect(h.errors.send).toHaveBeenCalledOnce();
    const failedStorage = setup();
    failedStorage.options.saveUsage.mockRejectedValue(new Error('disk full'));
    failedStorage.controller.configure({ usageReporting: true, errorReporting: false });
    await settle();
    expect(failedStorage.usage.send).not.toHaveBeenCalled();
  });
  it('caps error storms and rejects arbitrary IPC metadata with privacy canaries', async () => {
    const h = setup();
    h.controller.configure({ usageReporting: false, errorReporting: true });
    await settle();
    const error = new TypeError('PAIRING_PIN_ABC123 typed text audio TV_SECRET');
    error.stack =
      'TypeError: SECRET\n at fn (/Users/PRIVATE/TV_SECRET/main.ts:12:4)\n at x (https://10.0.0.8/secret.js:4:2)';
    for (let index = 0; index < 1000; index++) h.controller.error(error);
    expect(h.errors.send).toHaveBeenCalledTimes(10);
    const json = JSON.stringify(h.errors.send.mock.calls);
    for (const canary of ['SECRET', 'PRIVATE', '10.0.0.8', 'ABC123', 'typed text', 'audio'])
      expect(json).not.toContain(canary);
    expect(json).toContain('app:///main.ts');
    h.nextDay();
    h.controller.report({ category: 'secret category', process: 'renderer', frames: [] });
    expect(h.errors.send).toHaveBeenCalledTimes(10);
    const projected = sanitizeError(error, 'renderer');
    expect(projected.frames).toEqual([{ filename: 'app:///main.ts', lineno: 12, colno: 4 }]);
  });
});

it('bounds pending usage bookkeeping even across clock jumps and drops it on withdrawal', async () => {
  const h = setup();
  let resolve!: () => void;
  const blocked = new Promise<void>((done) => {
    resolve = done;
  });
  h.controller.configure({ usageReporting: true, errorReporting: false });
  await settle();
  expect(h.options.saveUsage.mock.calls[0]?.[0]?.first).toBe(false);
  expect(h.options.saveUsage.mock.calls[0]?.[0]?.installationId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  );
  h.usage.send.mockClear();
  h.options.saveUsage.mockClear();
  h.options.saveUsage.mockImplementation(() => blocked);
  for (let index = 0; index < 1000; index++) {
    h.nextDay();
    h.controller.activity('fire_tv');
  }
  await settle();
  expect(h.options.saveUsage).toHaveBeenCalledTimes(4);
  h.controller.shutdown();
  resolve();
  await settle();
  expect(h.usage.send).not.toHaveBeenCalled();
});

it('does not touch exception getters before consent, during init, or without a configured adapter', async () => {
  const read = vi.fn(() => {
    throw new Error('Getter must not execute');
  });
  const error = new Error('SECRET');
  Object.defineProperty(error, 'stack', { get: read });
  Object.defineProperty(error, 'name', { get: read });
  const h = setup();
  h.controller.error(error);
  h.controller.configure({ usageReporting: false, errorReporting: true });
  h.controller.error(error);
  expect(read).not.toHaveBeenCalled();
  await settle();
  h.controller.shutdown();
  h.controller.error(error);
  const unavailable = new TelemetryController({
    loadUsage: () => Promise.resolve(null),
    saveUsage: () => Promise.resolve(),
  });
  unavailable.configure({ usageReporting: false, errorReporting: true });
  unavailable.error(error);
  expect(read).not.toHaveBeenCalled();
});

it('avoids date serialization and event work on already suppressed same-day activity', async () => {
  const h = setup();
  h.controller.configure({ usageReporting: true, errorReporting: false });
  await settle();
  h.controller.activity('google_tv');
  await settle();
  const calls = h.usage.send.mock.calls.length;
  const writes = h.options.saveUsage.mock.calls.length;
  const serializeDay = vi.spyOn(Date.prototype, 'toISOString');
  try {
    for (let index = 0; index < 1000; index++) h.controller.activity('google_tv');
    expect(serializeDay).not.toHaveBeenCalled();
    expect(h.usage.send).toHaveBeenCalledTimes(calls);
    expect(h.options.saveUsage).toHaveBeenCalledTimes(writes);
    h.nextDay();
    h.controller.activity('google_tv');
    await settle();
    expect(serializeDay).toHaveBeenCalledOnce();
    expect(h.usage.send).toHaveBeenCalledTimes(calls + 2);
  } finally {
    serializeDay.mockRestore();
    h.controller.shutdown();
  }
});
