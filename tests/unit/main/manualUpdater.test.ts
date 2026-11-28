import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as UpdaterModule from '../../../src/main/updater';

const native = vi.hoisted(() => ({
  openExternal: vi.fn().mockResolvedValue(undefined),
  command: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { isPackaged: true },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { openExternal: native.openExternal },
}));
vi.mock('../../../src/main/integrationEnvironment', () => ({
  integrationEnvironment: undefined,
  updaterVersion: () => '2.2.0',
  runNativeCommand: native.command,
  assertIntegrationPath: vi.fn(),
  assertLoopbackUrl: vi.fn(),
  relaunchUpdatedApp: vi.fn(),
  showMessageBox: vi.fn(),
  updaterTemporaryDirectory: vi.fn(),
}));
vi.mock('../../../src/main/logger', () => ({
  getAppDataPath: () => '/unused-updater-test-profile/updater-state.json',
  logError: vi.fn(),
  logInfo: vi.fn(),
}));
vi.mock('../../../src/backend/core/runtimeConfig', () => ({
  getRuntimeConfig: () => ({ devUpdaterEnabled: false }),
}));
vi.mock('node:fs', () => ({
  promises: { readFile: vi.fn().mockRejectedValue(new Error('absent')) },
}));

const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const architecture = Object.getOwnPropertyDescriptor(process, 'arch');
if (!platform || !architecture) throw new Error('Missing Node platform descriptors');
beforeEach(() => {
  vi.resetModules();
  native.openExternal.mockClear();
  native.command.mockClear();
  Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
});
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  Object.defineProperty(process, 'arch', architecture);
  vi.unstubAllGlobals();
});

describe('non-Mac manual updates', () => {
  it.each([
    ['win32', 'exe', 'win'],
    ['linux', 'deb', 'linux'],
  ])(
    'opens only the matching %s installer without Mac install/rollback commands',
    async (os, extension, artifactOs) => {
      Object.defineProperty(process, 'platform', { value: os, configurable: true });
      const url = `https://github.com/example/release/GTV-Remote-3.0.0-${artifactOs}-x64.${extension}`;
      const fetchRelease = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            tag_name: 'v3.0.0',
            html_url: 'https://github.com/example/release',
            assets: [
              {
                name: 'GTV-Remote-3.0.0-mac-x64.zip',
                browser_download_url: 'https://github.com/example/mac',
                size: 1,
              },
              {
                name: `GTV-Remote-3.0.0-${artifactOs}-x64.${extension}`,
                browser_download_url: url,
                size: 1,
              },
            ],
          }),
          { status: 200 }
        )
      );
      vi.stubGlobal('fetch', fetchRelease);
      // Module initialization intentionally runs after platform replacement: status is module-local.
      const updater = await vi.importActual<typeof UpdaterModule>('../../../src/main/updater');
      const status = await updater.checkForUpdatesManually();
      expect(status.updateInstallable).toBe(true);
      expect(status.message).toContain('manually');
      expect(status.rollbackAvailable).toBe(false);
      await updater.installAvailableUpdate();
      expect(native.openExternal).toHaveBeenCalledExactlyOnceWith(url);
      expect(fetchRelease).toHaveBeenCalledOnce();
      expect((await updater.rollbackToPreviousVersion()).message).toContain(
        'only available on macOS'
      );
      expect(native.command).not.toHaveBeenCalled();
    }
  );

  it('does not offer a macOS asset to an unsupported desktop architecture', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            tag_name: 'v3.0.0',
            assets: [
              {
                name: 'GTV-Remote-3.0.0-mac-arm64.zip',
                browser_download_url: 'https://github.com/example/mac',
                size: 1,
              },
            ],
          }),
          { status: 200 }
        )
      )
    );
    // Separate module state is necessary to test the architecture-specific selection boundary.
    const updater = await vi.importActual<typeof UpdaterModule>('../../../src/main/updater');
    expect((await updater.checkForUpdatesManually()).updateInstallable).toBe(false);
    await updater.installAvailableUpdate();
    expect(native.openExternal).not.toHaveBeenCalled();
    expect(native.command).not.toHaveBeenCalled();
  });
});
