import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  shell,
  Tray,
} from 'electron';

import { showOnboardingOnce } from '../backend/app/onboarding';
import { createNodeFileSystem } from '../backend/core/fileSystem';
import { PreferencesController } from '../backend/preferences';
import { EVENT_CHANNELS, INVOKE_CHANNELS } from '../shared/ipcContract';
import { REPORTING_PRIVACY_POLICY_URL } from '../shared/telemetry';
import type {
  CommandDispatchRequest,
  CommandDropReport,
  DeviceDraft,
  PairingRequest,
  UpdaterStatus,
} from '../shared/types';

import { captureIpc, closeCapture, initCapture } from './capture';
import { AppleTvProvider } from './device/appleTvProvider';
import { FireTvProvider } from './device/fireTvProvider';
import { GoogleTvProvider } from './device/googleTvProvider';
import { TvAdapter } from './device/tvAdapter';
import {
  getLogin,
  integrationEnvironment,
  loginSupported,
  microphoneGranted,
  recordIntegrationTrayMenu,
  setLogin,
  showMessageBox,
} from './integrationEnvironment';
import { getLoggerPath, logError, logInfo } from './logger';
import { commandMetricsStore } from './metrics';
import { TelemetryController, type UsageEvent, type UsageSuppression } from './telemetry';
import {
  createErrorAdapter,
  createUsageAdapter,
  sentryEndpoint,
  usageEndpoint,
} from './telemetryAdapters';
import { telemetryBuildConfig } from './telemetryBuildConfig';
import {
  checkForUpdatesInBackground,
  checkForUpdatesManually,
  getUpdaterStatus,
  installAvailableUpdate,
  rollbackToPreviousVersion,
  subscribeUpdaterStatus,
} from './updater';

declare const _MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined;

let tray: Tray | undefined;
let windowRef: BrowserWindow | undefined;

const adapter = new TvAdapter([
  new GoogleTvProvider(),
  new AppleTvProvider(),
  new FireTvProvider(),
]);
const appName = 'GTV Remote';
const reportingAvailability = {
  usage: !integrationEnvironment && Boolean(usageEndpoint(telemetryBuildConfig.aptabaseAppKey)),
  errors: !integrationEnvironment && Boolean(sentryEndpoint(telemetryBuildConfig.sentryDsn)),
};
const reportingMetadata = {
  version: /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(app.getVersion())
    ? app.getVersion()
    : 'unknown',
  os:
    process.platform === 'darwin'
      ? ('macOS' as const)
      : process.platform === 'win32'
        ? ('Windows' as const)
        : process.platform === 'linux'
          ? ('Linux' as const)
          : ('unknown' as const),
};
const usageStatePath = path.join(app.getPath('userData'), 'telemetry-usage.json');
let usageWrite: Promise<void> = Promise.resolve();
const telemetry = new TelemetryController({
  usage: reportingAvailability.usage
    ? () => createUsageAdapter(telemetryBuildConfig, reportingMetadata)
    : undefined,
  errors: reportingAvailability.errors
    ? () => createErrorAdapter(telemetryBuildConfig, reportingMetadata)
    : undefined,
  loadUsage: async () => {
    try {
      const text = await fs.promises.readFile(usageStatePath, 'utf8');
      if (text.length > 1024) return null;
      const value = JSON.parse(text) as Partial<UsageSuppression>;
      if (
        typeof value.first !== 'boolean' ||
        typeof value.day !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value.day) ||
        !Array.isArray(value.families)
      )
        return null;
      return {
        first: value.first,
        day: value.day,
        families: value.families
          .filter((item) => ['activity', 'google_tv', 'apple_tv', 'fire_tv'].includes(item))
          .slice(0, 4),
      };
    } catch {
      return null;
    }
  },
  saveUsage: (state) => {
    usageWrite = usageWrite
      .catch(() => {
        /* A prior failed write must not poison later suppression writes. */
      })
      .then(async () => {
        await fs.promises.mkdir(path.dirname(usageStatePath), { recursive: true });
        await fs.promises.writeFile(`${usageStatePath}.tmp`, JSON.stringify(state), 'utf8');
        await fs.promises.rename(`${usageStatePath}.tmp`, usageStatePath);
      });
    return usageWrite;
  },
});
let activeReportingFamily: UsageEvent['family'];
function reportConnectedProvider(): void {
  // Detached from connect/pair outcomes: never await reporting or its bookkeeping.
  void adapter
    .getBootstrapState()
    .then((state) => {
      if (state.deviceState.status !== 'connected') return;
      const platform =
        state.devices.find((device) => device.id === state.deviceState.activeDeviceId)?.platform ??
        'google-tv';
      activeReportingFamily =
        platform === 'google-tv'
          ? 'google_tv'
          : platform === 'apple-tv'
            ? 'apple_tv'
            : platform === 'fire-tv'
              ? 'fire_tv'
              : undefined;
      telemetry.activity(activeReportingFamily);
    })
    .catch(() => {
      /* Reporting bookkeeping is detached from connection success. */
    });
}
function updateReportingConsent(): void {
  try {
    const state = preferences.getState();
    telemetry.configure(state);
    if (windowRef && !windowRef.webContents.isDestroyed()) {
      windowRef.webContents.send(
        EVENT_CHANNELS.telemetryConsent,
        state.errorReporting && state.errorReportingAvailable
      );
    }
  } catch {
    /* A closed renderer/optional reporting must not reject a preference change. */
  }
}
const preferences = new PreferencesController(
  createNodeFileSystem(),
  path.join(app.getPath('userData'), 'preferences.json'),
  {
    isMac: process.platform === 'darwin',
    register: (shortcut) =>
      globalShortcut.register(shortcut, () => {
        void toggleWindow();
      }),
    unregister: (shortcut) => {
      globalShortcut.unregister(shortcut);
    },
    loginSupported: loginSupported(),
    getLogin,
    setLogin,
  },
  reportingAvailability,
  updateReportingConsent
);
const hasSingleInstanceLock = app.requestSingleInstanceLock();

function getAssetPath(...parts: string[]) {
  return path.join(app.getAppPath(), 'assets', 'icons', ...parts);
}

function getRendererEntryPath() {
  return path.join(app.getAppPath(), 'dist', 'index.html');
}

function _loadSvgIcon(size: number) {
  const svg = fs.readFileSync(getAssetPath('gtv-remote-icon.svg'), 'utf8');
  const image = nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
  );

  return image.resize({ width: size, height: size });
}

function loadPngIcon(size: number) {
  const iconPath = getAssetPath('taskbar-icon.png');
  const image = nativeImage.createFromPath(iconPath);

  return image.resize({ width: size, height: size, quality: 'best' });
}

function loadMenubarIcon(size: number) {
  const image = nativeImage.createFromPath(getAssetPath('menubar-icon-white.png'));

  return image.resize({ height: size, quality: 'best' });
}

function createTrayImage() {
  const trayImage = process.platform === 'darwin' ? loadMenubarIcon(18) : loadPngIcon(32);

  if (process.platform === 'darwin') {
    trayImage.setTemplateImage(true);
  }

  return trayImage;
}

function applyApplicationIcon() {
  const iconImage = loadPngIcon(256);

  if (process.platform === 'darwin') {
    app.dock?.setIcon(iconImage);
  }

  return iconImage;
}

function attachWindowDiagnostics(window: BrowserWindow) {
  window.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame) void preferences.setShortcutCapture(false);
      void logError('renderer', 'Window failed to load', {
        errorCode,
        errorDescription,
        validatedURL,
        isMainFrame,
      });
    }
  );
  window.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
    if (isMainFrame) void preferences.setShortcutCapture(false);
  });
  window.webContents.on('destroyed', () => {
    void preferences.setShortcutCapture(false);
  });

  window.webContents.on('render-process-gone', (_event, details) => {
    activeReportingFamily = undefined;
    if (!['clean-exit', 'killed'].includes(details.reason)) {
      telemetry.report({
        category: 'RendererExit',
        process: 'renderer',
        frames: [],
        exitReason: details.reason,
      });
    }
    void preferences.setShortcutCapture(false);
    void logError('renderer', 'Render process exited unexpectedly', details);
  });
  window.webContents.on('preload-error', (_event, _preloadPath, error) => {
    telemetry.error(error, 'preload');
  });
  window.webContents.on('did-finish-load', () => {
    updateReportingConsent();
  });

  window.webContents.on('unresponsive', () => {
    void preferences.setShortcutCapture(false);
    void logError('renderer', 'Window became unresponsive');
  });

  window.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    const logger = level >= 2 ? logError : logInfo;
    void logger('renderer-console', message, { level, line, sourceId });
  });
}

async function createWindow(): Promise<BrowserWindow> {
  const iconImage = applyApplicationIcon();
  const window = new BrowserWindow({
    width: 360,
    height: 720,
    useContentSize: true,
    show: false,
    resizable: false,
    title: appName,
    icon: iconImage,
    backgroundColor: '#0b0b0b',
    titleBarStyle: process.platform === 'darwin' ? 'hidden' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 16 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  // Renderer bootstrap IPC can arrive while loadFile is still pending.
  windowRef = window;

  if (process.platform === 'darwin') {
    window.setWindowButtonVisibility(false);
  }
  window.setSkipTaskbar(process.platform === 'darwin');

  attachWindowDiagnostics(window);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url === REPORTING_PRIVACY_POLICY_URL) {
      void shell.openExternal(url).catch(() => {
        // Intentionally drop failures; opening this optional external policy must not disrupt the app.
      });
    }
    return { action: 'deny' };
  });

  const unsubscribeUpdater = subscribeUpdaterStatus((status) => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) {
      return;
    }
    window.webContents.send('updater:statusChanged', status);
  });

  if (app.isPackaged || integrationEnvironment) {
    await window.loadFile(getRendererEntryPath());
  } else {
    await window.loadURL('http://localhost:5173');
  }

  window.on('blur', () => {
    void preferences.setShortcutCapture(false);
  });

  window.on('closed', () => {
    void preferences.setShortcutCapture(false);
    unsubscribeUpdater();
    if (windowRef === window) {
      windowRef = undefined;
    }
  });

  return window;
}

async function ensureWindow(): Promise<BrowserWindow> {
  if (windowRef && !windowRef.isDestroyed()) {
    return windowRef;
  }

  windowRef = await createWindow();
  return windowRef;
}

async function showWindow() {
  const window = await ensureWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  }
  window.focus();
}

function hideWindow() {
  if (!windowRef || windowRef.isDestroyed()) {
    return;
  }

  if (process.platform === 'darwin') windowRef.hide();
  else windowRef.minimize();
}

async function toggleWindow() {
  const window = await ensureWindow();

  if (window.isVisible() && !window.isMinimized()) {
    hideWindow();
    return;
  }

  await showWindow();
}

function buildContextMenu() {
  return Menu.buildFromTemplate([
    {
      id: 'show-remote',
      label: 'Show Remote',
      click: () => {
        void showWindow();
      },
    },
    {
      id: 'hide-remote',
      label: 'Hide Remote',
      click: () => {
        hideWindow();
      },
    },
    { type: 'separator' },
    {
      id: 'check-updates',
      label: 'Check for Updates…',
      click: () => {
        void handleManualUpdateCheckFromMenu();
      },
    },
    { type: 'separator' },
    {
      id: 'quit',
      label: 'Quit',
      click: () => {
        app.quit();
      },
    },
  ]);
}

function buildApplicationMenu() {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: 'File',
          submenu: [
            {
              label: 'Check for Updates…',
              click: () => {
                void handleManualUpdateCheckFromMenu();
              },
            },
            { type: 'separator' },
            { label: 'Quit GTV Remote', role: 'quit' },
          ],
        },
        {
          label: 'Edit',
          submenu: [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'selectAll' },
          ],
        },
      ])
    );
    return;
  }

  const appMenu = Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        {
          label: 'About GTV Remote',
          role: 'about',
        },
        { type: 'separator' },
        {
          label: 'Check for Updates…',
          click: () => {
            void handleManualUpdateCheckFromMenu();
          },
        },
        { type: 'separator' },
        {
          label: 'Hide GTV Remote',
          role: 'hide',
        },
        {
          label: 'Hide Others',
          role: 'hideOthers',
        },
        { type: 'separator' },
        {
          label: 'Quit GTV Remote',
          role: 'quit',
        },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
  ]);

  Menu.setApplicationMenu(appMenu);
}

async function showUpdaterResultDialog(status: UpdaterStatus) {
  if (status.stage === 'failed') {
    await showMessageBox({
      type: 'warning',
      buttons: ['OK'],
      defaultId: 0,
      title: 'Update Check',
      message: status.message,
    });
    return;
  }

  if (status.updateInstallable) {
    const choice = await showMessageBox({
      type: 'info',
      buttons: [
        process.platform === 'darwin' || integrationEnvironment?.updater
          ? 'Update now'
          : 'Download update',
        'Later',
      ],
      defaultId: 0,
      cancelId: 1,
      icon: loadPngIcon(128),
      title: 'Update Available',
      message: `Version ${status.latestVersion ?? 'unknown'} is available.`,
      detail:
        process.platform === 'darwin' || integrationEnvironment?.updater
          ? 'Install now or update later.'
          : 'Download the installer in your browser, quit GTV Remote, then install it to upgrade. Saved devices and preferences are retained. Automatic installation and rollback are unavailable.',
    });

    if (choice.response === 0) {
      await installAvailableUpdate();
    }

    return;
  }

  await showMessageBox({
    type: 'info',
    buttons: ['OK'],
    defaultId: 0,
    title: 'Update Check',
    message: status.message,
  });
}

async function handleManualUpdateCheckFromMenu() {
  const status = await checkForUpdatesManually();
  await showUpdaterResultDialog(status);
}

async function showFirstLaunchHint(activeShortcut: string | null) {
  try {
    await showOnboardingOnce(
      createNodeFileSystem(),
      path.join(app.getPath('userData'), 'onboarding.json'),
      async () => {
        // App-modal hint remains usable independently of remote-window focus.
        if (process.platform === 'darwin') {
          app.focus({ steal: true });
        }
        const result = await showMessageBox({
          type: 'info',
          title: 'Welcome to GTV Remote',
          message:
            process.platform === 'darwin'
              ? 'Your remote lives in the menu bar'
              : 'Your desktop remote is ready',
          detail: (process.platform === 'darwin'
            ? [
                'Look for the GTV Remote icon in the menu bar at the top of your screen. The app does not stay in the Dock.',
                'Click the menu-bar icon to show or hide the remote. Right-click it for Show Remote, Hide Remote, and Quit.',
                'The remote stays visible when you switch apps. Use the menu-bar icon or shortcut to hide it without quitting.',
                activeShortcut
                  ? `Global shortcut: ${activeShortcut} shows or hides the remote from any app.`
                  : 'The global shortcut is unavailable; use the menu-bar icon to show or hide the remote.',
                'To exit completely, right-click the menu-bar icon and choose Quit.',
              ]
            : [
                'Open GTV Remote from the Windows Start Menu/taskbar or Linux application launcher. The tray icon is optional.',
                'Hide Remote minimizes the window. Closing the last window quits the app; use File → Quit to exit explicitly.',
                activeShortcut
                  ? `Global shortcut: ${activeShortcut} shows or minimizes the remote.`
                  : 'The global shortcut is unavailable. Open the remote from the taskbar or application launcher; Wayland shortcuts are best-effort.',
                'Updates are downloaded and installed manually. Launch at login is not supported on this platform.',
              ]
          ).join('\n\n'),
          buttons: ['Got it'],
          defaultId: 0,
          cancelId: 0,
          icon: loadPngIcon(128),
        });
        return result.response === 0;
      }
    );
  } catch (error) {
    await logError('main', 'Could not show or save first-launch hint', error);
  }
}

async function bootstrapApp() {
  buildApplicationMenu();
  if (process.platform === 'darwin') {
    app.dock?.hide();
  }
  const micGranted = await microphoneGranted();
  if (!micGranted) {
    await logInfo('main', 'Microphone access not granted - voice assistant will be unavailable');
  }
  windowRef = await createWindow();
  const trayMenu = buildContextMenu();
  if (integrationEnvironment) recordIntegrationTrayMenu(trayMenu);
  try {
    tray = new Tray(createTrayImage());
    tray.setToolTip(appName);
    tray.setContextMenu(trayMenu);
    tray.on('click', () => {
      void toggleWindow();
    });
  } catch (error) {
    await logError('main', 'Tray unavailable; use the desktop launcher', error);
    if (process.platform === 'darwin') void app.dock?.show();
  }
  await preferences.initialize();
  updateReportingConsent();
  await logInfo('main', 'Application bootstrap complete', {
    shortcut: preferences.getState().activeShortcut,
    logPath: getLoggerPath(),
  });
  await showFirstLaunchHint(preferences.getState().activeShortcut);
  await showWindow();

  setTimeout(() => {
    void checkForUpdatesInBackground();
  }, 5_000);
}

app.setName(appName);
process.title = appName;
if (process.platform === 'win32') app.setAppUserModelId('com.utkarsh.gtvdesktopremote');

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    void showWindow();
  });

  app.on('activate', () => {
    telemetry.activity();
    void checkForUpdatesInBackground();
    void showWindow();
  });
}

function registerIpc() {
  const ch = INVOKE_CHANNELS;
  const handle = <Args extends unknown[], Result>(
    channel: string,
    listener: (event: Electron.IpcMainInvokeEvent, ...args: Args) => Result
  ): ((event: Electron.IpcMainInvokeEvent, ...args: Args) => Result) => {
    const guardedListener = (event: Electron.IpcMainInvokeEvent, ...args: Args): Result => {
      if (
        integrationEnvironment &&
        (event.sender !== windowRef?.webContents ||
          event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame.url !== pathToFileURL(getRendererEntryPath()).href)
      )
        throw new Error('Untrusted integration renderer request');
      return listener(event, ...args);
    };
    ipcMain.handle(channel, guardedListener);
    return guardedListener;
  };
  handle(ch.preferencesGet, (event) => {
    if (event.sender === windowRef?.webContents) telemetry.activity();
    if (event.sender !== windowRef?.webContents) throw new Error('Untrusted preferences request');
    return preferences.refresh();
  });
  handle(ch.preferencesChange, async (event, change: unknown) => {
    if (event.sender !== windowRef?.webContents) throw new Error('Untrusted preferences request');
    const result = await preferences.change(change);
    return result;
  });
  handle(ch.telemetryError, (event, input: unknown) => {
    const expectedUrl =
      app.isPackaged || integrationEnvironment
        ? pathToFileURL(getRendererEntryPath()).href
        : 'http://localhost:5173/';
    if (
      event.sender !== windowRef?.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== expectedUrl
    )
      return;
    telemetry.report(input);
  });
  handle(ch.preferencesShortcutCapture, (event, recording: unknown) => {
    if (event.sender !== windowRef?.webContents) throw new Error('Untrusted preferences request');
    return preferences.setShortcutCapture(recording);
  });
  handle(
    ch.deviceBootstrap,
    captureIpc(ch.deviceBootstrap, async () => adapter.getBootstrapState())
  );
  handle(
    ch.deviceScan,
    captureIpc(ch.deviceScan, async () => adapter.scanForDevices())
  );
  handle(
    ch.deviceSave,
    captureIpc(ch.deviceSave, async (_event: unknown, draft: DeviceDraft) =>
      adapter.saveDevice(draft)
    )
  );
  handle(
    ch.deviceRemove,
    captureIpc(ch.deviceRemove, async (_event: unknown, deviceId: string) =>
      adapter.removeDevice(deviceId)
    )
  );
  handle(
    ch.deviceReset,
    captureIpc(ch.deviceReset, async () => adapter.resetState())
  );
  handle(
    ch.deviceStartPairing,
    captureIpc(ch.deviceStartPairing, async (_event: unknown, deviceId: string) =>
      adapter.startPairing(deviceId)
    )
  );
  handle(
    ch.devicePair,
    captureIpc(ch.devicePair, async (_event: unknown, request: PairingRequest) => {
      await adapter.pair(request);
      reportConnectedProvider();
      return undefined;
    })
  );
  handle(
    ch.deviceConnect,
    captureIpc(ch.deviceConnect, async (_event: unknown, deviceId: string) => {
      const state = await adapter.connect(deviceId);
      reportConnectedProvider();
      return state;
    })
  );
  handle(
    ch.deviceDisconnect,
    captureIpc(ch.deviceDisconnect, async () => {
      const state = await adapter.disconnect();
      activeReportingFamily = undefined;
      return state;
    })
  );
  handle(
    ch.deviceCommand,
    captureIpc(ch.deviceCommand, async (_event: unknown, request: CommandDispatchRequest) => {
      commandMetricsStore.recordIpcReceived(request);
      await adapter.sendCommand(request);
      telemetry.activity(activeReportingFamily);
    })
  );
  handle(
    ch.metricsRendererDrop,
    captureIpc(ch.metricsRendererDrop, (_event: unknown, report: CommandDropReport) => {
      commandMetricsStore.recordRendererDrop(report);
      return Promise.resolve();
    })
  );
  handle(
    ch.metricsSnapshot,
    captureIpc(ch.metricsSnapshot, () => Promise.resolve(commandMetricsStore.getSnapshot()))
  );
  handle(
    ch.deviceText,
    captureIpc(ch.deviceText, async (_event: unknown, text: string) => adapter.sendText(text))
  );
  handle(
    ch.deviceAssistantVoiceStart,
    captureIpc(ch.deviceAssistantVoiceStart, async () => {
      if (integrationEnvironment && !(await microphoneGranted()))
        throw new Error('Microphone access denied');
      return adapter.startAssistantVoice();
    })
  );
  handle(
    ch.deviceAssistantVoiceChunk,
    captureIpc(
      ch.deviceAssistantVoiceChunk,
      async (_event: unknown, sessionId: number, chunkBase64: string) =>
        adapter.sendAssistantVoiceChunk(sessionId, chunkBase64)
    )
  );
  handle(
    ch.deviceAssistantVoiceStop,
    captureIpc(ch.deviceAssistantVoiceStop, async (_event: unknown, sessionId: number) =>
      adapter.stopAssistantVoice(sessionId)
    )
  );
  handle(
    ch.deviceAssistantVoicePending,
    captureIpc(ch.deviceAssistantVoicePending, async () =>
      adapter.hasPendingAssistantVoiceSession()
    )
  );
  handle(
    ch.deviceCapabilities,
    captureIpc(ch.deviceCapabilities, async () => adapter.getCapabilities())
  );
  handle(
    ch.updaterCheck,
    captureIpc(ch.updaterCheck, async () => checkForUpdatesManually())
  );
  handle(
    ch.updaterCheckBackground,
    captureIpc(ch.updaterCheckBackground, async () => checkForUpdatesInBackground())
  );
  handle(
    ch.updaterStatus,
    captureIpc(ch.updaterStatus, async () => getUpdaterStatus())
  );
  handle(
    ch.updaterInstall,
    captureIpc(ch.updaterInstall, async () => installAvailableUpdate())
  );
  handle(
    ch.updaterRollback,
    captureIpc(ch.updaterRollback, async () => rollbackToPreviousVersion())
  );
}

if (hasSingleInstanceLock) {
  void app.whenReady().then(async () => {
    try {
      initCapture(app.isPackaged ? app.getAppPath() : path.resolve(__dirname, '..', '..'));
      registerIpc();
      await bootstrapApp();
    } catch (error) {
      await logError('main', 'Application bootstrap failed', error);
      telemetry.error(error);
      throw error;
    }
  });
}

process.on('uncaughtException', (error) => {
  telemetry.error(error);
  void logError('main', 'Uncaught exception', error);
});

process.on('unhandledRejection', (reason) => {
  telemetry.error(reason);
  void logError('main', 'Unhandled rejection', reason);
});

app.on('will-quit', () => {
  telemetry.shutdown();
  globalShortcut.unregisterAll();
  closeCapture();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
