import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { _electron, expect } from '@playwright/test';

// Returning-profile boot only: the ordinary acknowledged onboarding record avoids
// a native first-run modal. No integration configuration or app state is injected.
const executablePath = process.argv[2];
assert.ok(executablePath, 'Pass the installed executable, not an unpacked build');
assert.ok(['win32', 'linux'].includes(process.platform));
const profile = await mkdtemp(path.join(tmpdir(), 'gtv-installed-'));
let app;
try {
  await writeFile(path.join(profile, 'onboarding.json'), '{"acknowledged":true}');
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GTV_') || key === 'ELECTRON_RUN_AS_NODE') delete env[key];
  }
  app = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`],
    env,
    timeout: 20_000,
  });
  const page = await app.firstWindow();
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
  assert.equal(new URL(page.url()).protocol, 'file:');
  const native = await app.evaluate(async ({ app, BrowserWindow, safeStorage }) => {
    const encryption = await safeStorage.isAsyncEncryptionAvailable();
    const window = BrowserWindow.getAllWindows()[0];
    const handle = window.getNativeWindowHandle();
    return {
      packaged: app.isPackaged,
      appPath: app.getAppPath(),
      userData: app.getPath('userData'),
      visible: window.isVisible(),
      minimized: window.isMinimized(),
      // X11 window IDs can be 32-bit even on a 64-bit host.
      handle:
        handle.length === 4
          ? handle.readUInt32LE().toString()
          : handle.readBigUInt64LE().toString(),
      backend: process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : null,
      encryption,
      integrationConfig: process.env.GTV_INTEGRATION_CONFIG ?? null,
      security: {
        contextIsolation: window.webContents.getLastWebPreferences().contextIsolation,
        nodeIntegration: window.webContents.getLastWebPreferences().nodeIntegration,
      },
    };
  });
  assert.equal(native.packaged, true);
  assert.match(native.appPath, /app\.asar$/);
  assert.equal(path.resolve(native.userData), path.resolve(profile));
  assert.equal(native.visible, true);
  assert.equal(native.minimized, false);
  assert.equal(native.integrationConfig, null);
  assert.deepEqual(native.security, { contextIsolation: true, nodeIntegration: false });
  assert.equal(native.encryption, true);
  if (process.platform === 'linux') {
    assert.equal(native.backend, 'gnome_libsecret');
    const desktop = await readFile(
      '/usr/share/applications/com.utkarsh.gtvdesktopremote.desktop',
      'utf8'
    );
    assert.match(desktop, /^Exec=.*gtv-desktop-remote/m);
    assert.doesNotMatch(desktop, /^NoDisplay=true/m);
    execFileSync('desktop-file-validate', [
      '/usr/share/applications/com.utkarsh.gtvdesktopremote.desktop',
    ]);
    const state = execFileSync('xprop', ['-id', native.handle, '_NET_WM_STATE'], {
      encoding: 'utf8',
    });
    assert.ok(
      !state.includes('_NET_WM_STATE_SKIP_TASKBAR'),
      'Installed Linux window must not request taskbar suppression'
    );
  } else {
    const result = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `
      Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class WindowPolicy { [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int index); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); }';
      $h = [IntPtr]::new([long]${native.handle});
      $style = [WindowPolicy]::GetWindowLongPtr($h, -20).ToInt64();
      if (($style -band 0x80) -ne 0 -or -not [WindowPolicy]::IsWindowVisible($h)) { throw 'Window is hidden or has tool-window-only policy' }
      Write-Output 'native-window-policy';
    `,
      ],
      { encoding: 'utf8' }
    );
    assert.match(result, /native-window-policy/);
  }
  const credentials = await app.evaluate(async ({ app, safeStorage }) => {
    const { createHash } = process.getBuiltinModule('crypto');
    const { readFile } = process.getBuiltinModule('fs/promises');
    const { createRequire } = process.getBuiltinModule('module');
    const { join } = process.getBuiltinModule('path');
    const require = createRequire(join(app.getAppPath(), 'package.json'));
    const { providerCredentials } = require('./dist-electron/main/device/providerCredentials.js');
    const deviceId = 'native-installed-smoke';
    const probe = { clientToken: 'non-secret installed native credential probe' };
    const file = join(
      app.getPath('userData'),
      'provider-credentials',
      `fire-tv-${createHash('sha256').update(deviceId).digest('hex')}.enc`
    );
    try {
      await providerCredentials.write('fire-tv', deviceId, probe);
      const encrypted = await readFile(file);
      const decrypted = JSON.parse((await safeStorage.decryptStringAsync(encrypted)).result);
      const restored = await providerCredentials.read('fire-tv', deviceId);
      return {
        encrypted:
          !encrypted.includes(Buffer.from(probe.clientToken)) &&
          !encrypted.includes(Buffer.from(JSON.stringify(probe))),
        nativeRoundTrip: decrypted.clientToken === probe.clientToken,
        storedRoundTrip: restored?.clientToken === probe.clientToken,
      };
    } finally {
      await providerCredentials.remove('fire-tv', deviceId);
    }
  });
  assert.deepEqual(credentials, {
    encrypted: true,
    nativeRoundTrip: true,
    storedRoundTrip: true,
  });
  // Native minimize/restore must preserve a reachable window without a tray fixture.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized()))
    .toBe(true);
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.restore();
    window.show();
    window.focus();
  });
  await expect
    .poll(() =>
      app.evaluate(
        ({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].isVisible() &&
          !BrowserWindow.getAllWindows()[0].isMinimized()
      )
    )
    .toBe(true);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const preferences = await page.evaluate(() => globalThis.gtvRemote.getPreferences());
  assert.equal(preferences.usageReporting, true);
  assert.equal(preferences.errorReporting, true);
  assert.equal(preferences.usageReportingAvailable, false);
  assert.equal(preferences.errorReportingAvailable, false);
  assert.equal(preferences.launchAtLoginSupported, false);
  for (const name of ['Share basic usage statistics', 'Share JavaScript error reports']) {
    const control = page.getByRole('checkbox', { name, exact: true });
    await control.scrollIntoViewIfNeeded();
    await expect(control).toBeVisible();
    await expect(control).toBeChecked();
  }
  const policy = page.getByRole('link', { name: 'Privacy policy', exact: true });
  await policy.scrollIntoViewIfNeeded();
  await expect(policy).toBeInViewport();
  assert.match(await policy.getAttribute('href'), /^https:\/\//);
  console.log(
    `Installed ${process.platform} returning-profile boot: window/minimize/restore, native window policy and launcher entry, settings, encrypted storage, reporting defaults on but unavailable; interactive OS-shell, microphone and physical-TV acceptance remain separate`
  );
} finally {
  await app?.close();
  await rm(profile, { recursive: true, force: true });
}
