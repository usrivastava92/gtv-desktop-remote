/// <reference lib="es2024.promise" />
/** @vitest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DiscoveredDevice } from '../../shared/types';
import { useDeviceScanner } from '../hooks/useDeviceScanner';

const { scan } = vi.hoisted(() => ({ scan: vi.fn<() => Promise<DiscoveredDevice[]>>() }));
vi.mock('../api', () => ({ getDesktopApi: () => ({ scanDevices: scan }) }));

const devices: DiscoveredDevice[] = [
  {
    id: 'google-tv:one',
    name: 'Living room',
    host: '192.0.2.1',
    platform: 'google-tv',
    source: 'androidtvremote',
  },
];

describe('device scan ownership', () => {
  beforeEach(() => {
    scan.mockReset();
  });

  it('coalesces same-turn and rerendered callers until the shared result commits', async () => {
    const gate = Promise.withResolvers<DiscoveredDevice[]>();
    scan.mockReturnValue(gate.promise);
    const { result, rerender } = renderHook(() => useDeviceScanner());
    const originalHandler = result.current.handleScanDevices;
    let first!: Promise<DiscoveredDevice[]>;
    let second!: Promise<DiscoveredDevice[]>;
    act(() => {
      first = originalHandler();
      second = originalHandler();
    });
    expect(second).toBe(first);
    expect(result.current.scanning).toBe(true);
    rerender();
    expect(result.current.handleScanDevices()).toBe(first);
    await act(async () => {
      await Promise.resolve();
    });
    expect(scan).toHaveBeenCalledTimes(1);
    expect(result.current.discoveredDevices).toEqual([]);
    await act(async () => {
      gate.resolve(devices);
      expect(await first).toEqual(devices);
      expect(await second).toEqual(devices);
    });
    expect(result.current.scanning).toBe(false);
    expect(result.current.discoveredDevices).toEqual(devices);
    scan.mockResolvedValue([]);
    await act(async () => {
      expect(await originalHandler()).toEqual([]);
    });
    expect(scan).toHaveBeenCalledTimes(2);
    expect(result.current.discoveredDevices).toEqual([]);
    expect(result.current.scanning).toBe(false);
  });

  it('rejects all overlapping callers, preserves discovered cards and permits one fresh scan', async () => {
    scan.mockResolvedValueOnce(devices);
    const { result } = renderHook(() => useDeviceScanner());
    await act(async () => {
      await result.current.handleScanDevices();
    });
    const gate = Promise.withResolvers<DiscoveredDevice[]>();
    scan.mockReturnValueOnce(gate.promise);
    let failed!: Promise<PromiseSettledResult<DiscoveredDevice[]>[]>;
    act(() => {
      failed = Promise.allSettled([
        result.current.handleScanDevices(),
        result.current.handleScanDevices(),
      ]);
    });
    expect(result.current.scanning).toBe(true);
    const rejection = new Error('Native discovery failed');
    await act(async () => {
      gate.reject(rejection);
      expect(await failed).toEqual([
        { status: 'rejected', reason: rejection },
        { status: 'rejected', reason: rejection },
      ]);
    });
    expect(scan).toHaveBeenCalledTimes(2);
    expect(result.current.scanning).toBe(false);
    expect(result.current.discoveredDevices).toEqual(devices);
    scan.mockResolvedValueOnce([]);
    await act(async () => {
      await result.current.handleScanDevices();
    });
    expect(scan).toHaveBeenCalledTimes(3);
    expect(result.current.scanning).toBe(false);
    expect(result.current.discoveredDevices).toEqual([]);
  });

  it('releases ownership even when the bridge throws before returning a promise', async () => {
    scan.mockImplementationOnce(() => {
      throw new Error('Bridge unavailable');
    });
    const { result } = renderHook(() => useDeviceScanner());
    await act(async () => {
      await expect(result.current.handleScanDevices()).rejects.toThrow('Bridge unavailable');
    });
    expect(result.current.scanning).toBe(false);
    scan.mockResolvedValueOnce(devices);
    await act(async () => {
      await result.current.handleScanDevices();
    });
    expect(scan).toHaveBeenCalledTimes(2);
    expect(result.current.discoveredDevices).toEqual(devices);
    expect(result.current.scanning).toBe(false);
  });
});
