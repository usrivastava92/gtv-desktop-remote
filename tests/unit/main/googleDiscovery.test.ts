import { createHash } from 'node:crypto';
import type { EventEmitter } from 'node:events';

import type { Service } from 'bonjour-service';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const state = vi.hoisted(() => ({
  browsers: new Map<string, EventEmitter & { stop: Mock<() => void> }>(),
  destroy: vi.fn(),
  fail: undefined as (() => void) | undefined,
}));
vi.mock('bonjour-service', async () => {
  const { EventEmitter } = await import('node:events');
  // The mock factory is hoisted, so its EventEmitter dependency must load inside the factory.
  return {
    Bonjour: class {
      constructor(_options: unknown, onError: () => void) {
        state.fail = onError;
      }
      find(options: { type: string }, callback: (service: Service) => void) {
        const browser = Object.assign(new EventEmitter(), { stop: vi.fn() });
        browser.on('up', callback);
        state.browsers.set(options.type, browser);
        return browser;
      }
      destroy = state.destroy;
    },
  };
});
vi.mock('../../../src/main/integrationEnvironment', () => ({ integrationEnvironment: undefined }));
vi.mock('../../../src/main/capture', () => ({ record: vi.fn() }));

import { discoverGoogleTvDevices } from '../../../src/main/device/discovery';

function browser(type: string) {
  const found = state.browsers.get(type);
  if (!found) throw new Error(`Missing test browser: ${type}`);
  return found;
}

function advertise(type: string, overrides: Partial<Service> = {}) {
  const service = {
    name: 'Living Room',
    type,
    protocol: 'tcp',
    port: 6466,
    host: 'living-room.local',
    addresses: ['fe80::1', '192.0.2.20'],
    fqdn: `Living Room._${type}._tcp.local`,
    txt: {},
    ...overrides,
  };
  browser(type).emit('up', service);
  return service;
}
async function complete(pending: Promise<unknown>) {
  await vi.advanceTimersByTimeAsync(3000);
  return await pending;
}
beforeEach(() => {
  vi.useFakeTimers();
  state.browsers.clear();
  state.destroy.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('portable Google mDNS discovery', () => {
  it('keeps instance/TXT identities literal, advertised ports and historical saved-id inputs', async () => {
    const pending = discoverGoogleTvDevices();
    const name = 'Dan\'s. TV "A" \\ café 世界';
    advertise('androidtvremote2', {
      name: 'library truncation is not the identity',
      fqdn: `${name}._androidtvremote2._tcp.local`,
      port: 7646,
      txt: { bt: '02:00:00:00:00:01' },
    });
    advertise('googlecast', {
      txt: { fn: 'Cast friendly name', id: 'stable-cast-id', md: String.raw`Model\x09` },
    });
    expect(await complete(pending)).toEqual([
      expect.objectContaining({
        id: createHash('sha1').update(`192.0.2.20:${name}`).digest('hex').slice(0, 12),
        name,
        host: '192.0.2.20',
        remotePort: 7646,
        pairingPort: 6467,
        networkHostName: 'living-room.local.',
        macAddress: '02:00:00:00:00:01',
        castDeviceId: 'stable-cast-id',
        model: String.raw`Model\x09`,
        source: 'androidtvremote',
      }),
    ]);
    expect(state.destroy).toHaveBeenCalledOnce();
    for (const browser of state.browsers.values()) expect(browser.stop).toHaveBeenCalledOnce();
  });

  it.each(['55" Neo QLED', 'Televize v\u00a0obýváku', String.raw`a\032b`, 'abc md=X'])(
    'preserves raw TXT value %s',
    async (name) => {
      const pending = discoverGoogleTvDevices();
      advertise('googlecast', { txt: { fn: name, md: 'Smart TV Pro', id: 'cast-id' } });
      expect(await complete(pending)).toEqual([
        expect.objectContaining({ name, model: 'Smart TV Pro', castDeviceId: 'cast-id' }),
      ]);
    }
  );

  it('deduplicates advertisements and merges Cast/ADB ports without assuming remote readiness', async () => {
    const pending = discoverGoogleTvDevices();
    advertise('googlecast', { txt: { fn: 'Cast TV', md: 'Model' } });
    advertise('googlecast', { txt: { fn: 'Cast TV', md: 'Model' } });
    advertise('adb-tls-connect', { port: 5559 });
    advertise('adb-tls-pairing', { port: 7779 });
    const result = await complete(pending);
    expect(result).toEqual([
      expect.objectContaining({
        name: 'Cast TV',
        adbPort: 5559,
        pairingPort: 7779,
        source: 'adb',
        remotePort: undefined,
      }),
    ]);
  });

  it('accepts TXT updates, drops goodbye records and ignores unresolved/IPv6-only records', async () => {
    const pending = discoverGoogleTvDevices();
    const service = advertise('googlecast', { txt: { fn: 'Before' } });
    browser('googlecast').emit('txt-update', { ...service, txt: { fn: 'After' } });
    const vanished = advertise('androidtvremote2', { addresses: ['192.0.2.21'] });
    browser('androidtvremote2').emit('down', vanished);
    advertise('androidtvremote2', { addresses: ['fe80::1'] });
    expect(await complete(pending)).toEqual([expect.objectContaining({ name: 'After' })]);
  });

  it('closes browsers/socket immediately on cancellation or collector error', async () => {
    const controller = new AbortController();
    const pending = discoverGoogleTvDevices(controller.signal);
    controller.abort();
    expect(await pending).toEqual([]);
    expect(state.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    state.destroy.mockClear();
    const failed = discoverGoogleTvDevices();
    const fail = state.fail;
    if (!fail) throw new Error('Missing collector error callback');
    fail();
    expect(await failed).toEqual([]);
    expect(state.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not open a collector for an already cancelled scan', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await discoverGoogleTvDevices(controller.signal)).toEqual([]);
    expect(state.browsers.size).toBe(0);
  });
});

it('keeps the latest advertised remote port when the collector emits an SRV update', async () => {
  const pending = discoverGoogleTvDevices();
  const service = advertise('androidtvremote2', { port: 6466 });
  browser('androidtvremote2').emit('srv-update', { ...service, port: 7646 });
  expect(await complete(pending)).toEqual([expect.objectContaining({ remotePort: 7646 })]);
});
