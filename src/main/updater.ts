import { promises as fs } from 'node:fs';
import path from 'node:path';

import { app, BrowserWindow, shell } from 'electron';

import { getRuntimeConfig } from '../backend/core/runtimeConfig';
import {
  applyUpdaterEvent,
  createInitialUpdaterStatus,
  type UpdaterEvent,
} from '../backend/updater/updaterStatus';
import {
  compareVersions,
  findBestMacAsset,
  formatMinutesUntil,
  isDmgAsset,
  normalizeVersion,
} from '../backend/updater/version';
import { manualUpdateAssetSuffix } from '../shared/desktopPolicy';
import type { UpdaterStatus } from '../shared/types';

import {
  assertIntegrationPath,
  assertLoopbackUrl,
  integrationEnvironment,
  relaunchUpdatedApp,
  runNativeCommand,
  showMessageBox,
  updaterTemporaryDirectory,
  updaterVersion,
} from './integrationEnvironment';
import { getAppDataPath, logError, logInfo } from './logger';

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

interface ReleasePayload {
  tag_name: string;
  html_url: string;
  assets: ReleaseAsset[];
}

interface UpdateState {
  skippedVersion?: string;
  rollbackVersion?: string;
  rollbackCreatedAt?: string;
  rollbackBundleName?: string;
}

const RELEASE_OWNER = 'usrivastava92';
const RELEASE_REPO = 'gtv-desktop-remote';
const CHECK_TIMEOUT_MS = 15_000;
const BACKGROUND_CHECK_DEBOUNCE_MS = 15 * 60 * 1_000;
const ROLLBACK_DIR_NAME = 'rollback';

let cachedRelease: ReleasePayload | undefined;
let cachedAsset: ReleaseAsset | undefined;
let activeBackgroundCheck: Promise<void> | undefined;

const updaterStatus: UpdaterStatus = createInitialUpdaterStatus(updaterVersion());

/**
 * Subscribers receive a fresh snapshot of `UpdaterStatus` every time the
 * status changes. Registered by `subscribeUpdaterStatus` and called
 * synchronously from `setUpdaterStatus`. QW-2 uses this to push the status
 * to the renderer over IPC, replacing the previous 1.5s polling loop.
 */
type UpdaterStatusListener = (status: UpdaterStatus) => void;
const updaterStatusListeners = new Set<UpdaterStatusListener>();

/** Snapshot the current status. Defensive copy so callers cannot mutate. */
function snapshotUpdaterStatus(): UpdaterStatus {
  return { ...updaterStatus };
}

/**
 * Subscribe to updater status changes. Returns an unsubscribe function.
 * Listeners receive a defensive copy of the status on every change.
 */
export function subscribeUpdaterStatus(listener: UpdaterStatusListener): () => void {
  updaterStatusListeners.add(listener);
  return () => {
    updaterStatusListeners.delete(listener);
  };
}

/**
 * setUpdaterStatus() has been fully retired - all 16 original call
 * sites have been migrated to dispatchUpdaterEvent() across PRs 6a–6h.
 * The function has been deleted. All status transitions now go through the
 * pure UpdaterEvent reducer in src/backend/updater/updaterStatus.ts.
 *
 * dispatch a typed `UpdaterEvent` and let `applyUpdaterEvent` (the
 * pure reducer in src/backend/updater/updaterStatus.ts) compute the new
 * status. Identical listener fan-out as the now-deleted `setUpdaterStatus`.
 *
 * This is the migration target for the 16+ inline `setUpdaterStatus({...})`
 * call sites. Migration is per-site and can land incrementally; both code
 * paths produce byte-identical output via the same reducer.
 */
function dispatchUpdaterEvent(event: UpdaterEvent) {
  const next = applyUpdaterEvent(updaterStatus, event, updaterVersion());
  Object.assign(updaterStatus, next);
  publishUpdaterStatus();
}

/** Shared fan-out used by both `setUpdaterStatus` and `dispatchUpdaterEvent`. */
function publishUpdaterStatus() {
  const snapshot = snapshotUpdaterStatus();
  for (const listener of updaterStatusListeners) {
    try {
      listener(snapshot);
    } catch (error) {
      // Listener errors must never affect the update flow. We log and move on.
      void logError('updater', 'Updater status listener threw', { error });
    }
  }
}

function getDialogParentWindow(): Electron.BrowserWindow | undefined {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) {
    return focused;
  }

  const visible = BrowserWindow.getAllWindows().find(
    (window) => !window.isDestroyed() && window.isVisible()
  );
  if (visible) {
    return visible;
  }

  const anyWindow = BrowserWindow.getAllWindows().find((window) => !window.isDestroyed());
  return anyWindow;
}

async function showUpdaterDialog(
  options: Electron.MessageBoxOptions
): Promise<Electron.MessageBoxReturnValue> {
  const parent = getDialogParentWindow();
  if (parent) {
    // Bring window forward so the user actually sees the modal even when the dock is hidden.
    if (!parent.isVisible()) {
      parent.show();
    }
    parent.focus();
    return await showMessageBox(options, parent);
  }

  return await showMessageBox(options);
}

// normalizeVersion + compareVersions extracted to src/backend/updater/version.ts.

async function readUpdateState(): Promise<UpdateState> {
  const statePath = getAppDataPath('updater-state.json');
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    return JSON.parse(raw) as UpdateState;
  } catch {
    return {};
  }
}

async function writeUpdateState(state: UpdateState) {
  const statePath = getAppDataPath('updater-state.json');
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, JSON.stringify(state, null, 2), 'utf8');
}

function getRollbackDirPath() {
  return getAppDataPath(ROLLBACK_DIR_NAME);
}

function getRollbackBundlePath(state: UpdateState) {
  if (!state.rollbackBundleName) {
    return undefined;
  }

  const bundlePath = path.join(getRollbackDirPath(), state.rollbackBundleName);
  assertIntegrationPath(bundlePath);
  return bundlePath;
}

async function rollbackBundleExists(state: UpdateState) {
  const rollbackBundlePath = getRollbackBundlePath(state);
  if (!rollbackBundlePath) {
    return false;
  }

  try {
    const stats = await fs.stat(rollbackBundlePath);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

function withoutRollbackState(state: UpdateState): UpdateState {
  const nextState = { ...state };
  delete nextState.rollbackVersion;
  delete nextState.rollbackCreatedAt;
  delete nextState.rollbackBundleName;
  return nextState;
}

async function clearRollbackBackup(state?: UpdateState) {
  const stateToPersist = state ?? (await readUpdateState());
  await removePathRecursive(getRollbackDirPath()).catch(() => {
    // best-effort
  });
  await writeUpdateState(withoutRollbackState(stateToPersist));
  dispatchUpdaterEvent({ type: 'rollback-availability-changed', available: false });
}

/**
 * Look for a stray rollback bundle on disk that isn't referenced by update-state.json
 * and recover its metadata. This heals state when a previous install partially
 * cleared metadata (older buggy code paths) while leaving a perfectly good backup
 * on disk, so the user doesn't lose access to the rollback action.
 */
async function recoverOrphanedRollbackState(state: UpdateState): Promise<UpdateState> {
  const rollbackDir = getRollbackDirPath();
  let entries: string[];
  try {
    entries = await fs.readdir(rollbackDir);
  } catch {
    return state;
  }

  const bundle = entries.find((name) => name.toLowerCase().endsWith('.app'));
  if (!bundle) {
    return state;
  }

  const bundlePath = path.join(rollbackDir, bundle);
  try {
    const stats = await fs.stat(bundlePath);
    if (!stats.isDirectory()) {
      return state;
    }

    let recoveredVersion: string | undefined;
    try {
      const infoPlist = await fs.readFile(path.join(bundlePath, 'Contents', 'Info.plist'), 'utf-8');
      const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(
        infoPlist
      );
      const version = match?.[1];
      if (version !== undefined) {
        recoveredVersion = normalizeVersion(version);
      }
    } catch {
      // ignore, fall through to mtime/unknown
    }

    const recoveredState: UpdateState = {
      ...state,
      rollbackBundleName: bundle,
      rollbackVersion: recoveredVersion ?? state.rollbackVersion ?? 'unknown',
      rollbackCreatedAt: state.rollbackCreatedAt ?? stats.mtime.toISOString(),
    };

    await writeUpdateState(recoveredState).catch(() => {
      // ignore - we'll still surface the rollback in-memory
    });
    await logInfo('updater', 'Recovered orphaned rollback backup', {
      bundlePath,
      version: recoveredState.rollbackVersion,
    });
    return recoveredState;
  } catch {
    return state;
  }
}

async function syncRollbackStatus() {
  let state = await readUpdateState();

  if (!state.rollbackVersion || !state.rollbackBundleName) {
    state = await recoverOrphanedRollbackState(state);
  }

  const available =
    Boolean(state.rollbackVersion && state.rollbackCreatedAt) &&
    (await rollbackBundleExists(state));

  if (!available) {
    // no rollback bundle found -> clear metadata
    dispatchUpdaterEvent({ type: 'rollback-availability-changed', available: false });
    return state;
  }

  // rollback bundle confirmed -> announce availability
  dispatchUpdaterEvent({
    type: 'rollback-availability-changed',
    available: true,
    version: state.rollbackVersion,
    createdAt: state.rollbackCreatedAt,
  });
  return state;
}

// formatMinutesUntil extracted to src/backend/updater/version.ts.

async function requestJson<T>(url: string): Promise<T> {
  const controller = new AbortController();
  if (integrationEnvironment) assertLoopbackUrl(url);
  const timeout = setTimeout(() => {
    controller.abort();
  }, CHECK_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'gtv-desktop-remote-updater',
      },
      ...(integrationEnvironment ? { redirect: 'error' as const } : {}),
      signal: controller.signal,
    });

    if (!response.ok) {
      const remaining = response.headers.get('x-ratelimit-remaining');
      const resetHeader = response.headers.get('x-ratelimit-reset');
      const retryAfter = response.headers.get('retry-after');

      if (response.status === 403 && remaining === '0') {
        const resetSeconds = Number.parseInt(resetHeader ?? '', 10);
        const when = Number.isFinite(resetSeconds)
          ? formatMinutesUntil(resetSeconds)
          : retryAfter
            ? `in about ${retryAfter} seconds`
            : 'shortly';
        throw new Error(
          `GitHub API rate limit reached for this network. Please try again ${when}.`
        );
      }

      throw new Error(`GitHub API failed: ${String(response.status)} ${response.statusText}`);
    }

    return (await response.json()) as T;
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw new Error('Update check timed out. Check your internet connection and try again.', {
        cause: error,
      });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// isDmgAsset + findBestMacAsset extracted to src/backend/updater/version.ts.

function getBundlePathFromExecPath() {
  return (
    integrationEnvironment?.updater?.installedBundlePath ??
    path.resolve(process.execPath, '..', '..', '..')
  );
}

/**
 * Best-effort recursive delete that works reliably for macOS .app bundles
 * (Node's fs.rm({ recursive: true }) intermittently throws ENOTEMPTY on Resources
 * directories that contain symlinks, framework hard links, etc.). We try the
 * native API first and fall back to shelling out to `rm -rf`.
 */
async function removePathRecursive(target: string): Promise<void> {
  try {
    await fs.rm(target, { force: true, recursive: true });
    return;
  } catch (primaryError) {
    try {
      await runNativeCommand('rm', ['-rf', target]);
    } catch {
      // Re-throw the original Node error so callers see the real reason.
      throw primaryError;
    }
  }
}

async function createRollbackBackup(targetBundle: string) {
  const state = await readUpdateState();
  const rollbackDir = getRollbackDirPath();
  const rollbackBundleName = path.basename(targetBundle);
  const rollbackBundlePath = path.join(rollbackDir, rollbackBundleName);
  const rollbackVersion = normalizeVersion(updaterVersion());
  const rollbackCreatedAt = new Date().toISOString();

  await logInfo('updater', 'Creating rollback backup', {
    sourceBundle: targetBundle,
    rollbackBundlePath,
    rollbackVersion,
  });

  const stagingDir = `${rollbackDir}.new-${String(Date.now())}`;
  const stagingBundlePath = path.join(stagingDir, rollbackBundleName);
  const previousRollbackDir = `${rollbackDir}.prev-${String(Date.now())}`;

  try {
    await removePathRecursive(stagingDir);
    await fs.mkdir(stagingDir, { recursive: true });
    await runNativeCommand('ditto', [targetBundle, stagingBundlePath]);
  } catch (error) {
    await logError(
      'updater',
      'Failed to stage rollback backup; preserving previous rollback (if any) and continuing install',
      error
    );
    await removePathRecursive(stagingDir).catch(() => {
      // ignore staging cleanup failure
    });
    await syncRollbackStatus();
    return;
  }

  // Atomically swap the staged backup in place of the existing one.
  try {
    let movedExisting = false;
    try {
      await fs.rename(rollbackDir, previousRollbackDir);
      movedExisting = true;
    } catch (error) {
      // ENOENT just means there was no previous rollback dir - fine to proceed.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    try {
      await fs.rename(stagingDir, rollbackDir);
    } catch (swapError) {
      // Restore previous rollback if the swap-in failed.
      if (movedExisting) {
        await fs.rename(previousRollbackDir, rollbackDir).catch(() => {
          // best-effort restore
        });
      }
      throw swapError;
    }

    if (movedExisting) {
      await removePathRecursive(previousRollbackDir).catch(() => {
        // ignore deletion of the now-superseded prior backup
      });
    }

    await writeUpdateState({
      ...state,
      rollbackVersion,
      rollbackCreatedAt,
      rollbackBundleName,
    });
    // rollback bundle created, announce availability
    dispatchUpdaterEvent({
      type: 'rollback-availability-changed',
      available: true,
      version: rollbackVersion,
      createdAt: rollbackCreatedAt,
    });
  } catch (error) {
    await logError(
      'updater',
      'Failed to swap in new rollback backup; existing rollback (if any) preserved',
      error
    );
    await removePathRecursive(stagingDir).catch(() => {
      // ignore
    });
    await syncRollbackStatus();
  }
}

async function installMacUpdateFromZip(zipPath: string) {
  const unpackDir = path.join(
    updaterTemporaryDirectory(),
    `gtv-update-unpack-${String(Date.now())}`
  );
  assertIntegrationPath(unpackDir);
  await fs.mkdir(unpackDir, { recursive: true });

  await runNativeCommand('ditto', ['-x', '-k', zipPath, unpackDir]);

  const entries = await fs.readdir(unpackDir, { withFileTypes: true });
  const appDir = entries.find((entry) => entry.isDirectory() && entry.name.endsWith('.app'));
  if (!appDir) {
    throw new Error('Downloaded archive did not contain an .app bundle');
  }

  const sourceBundle = path.join(unpackDir, appDir.name);
  const targetBundle = getBundlePathFromExecPath();

  await logInfo('updater', 'Installing update bundle', { sourceBundle, targetBundle });

  if (!integrationEnvironment && getRuntimeConfig().devUpdaterEnabled && !app.isPackaged) {
    await logInfo('updater', 'Dev mode update install skipped', { sourceBundle, targetBundle });
    return;
  }

  await createRollbackBackup(targetBundle);
  await runNativeCommand('ditto', [sourceBundle, targetBundle]);
  await runNativeCommand('xattr', ['-dr', 'com.apple.quarantine', targetBundle]);
}

export async function downloadFile(
  url: string,
  destinationPath: string,
  onProgress: (downloadedBytes: number, totalBytes: number) => void
) {
  if (integrationEnvironment) assertLoopbackUrl(url);
  assertIntegrationPath(destinationPath);
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'gtv-desktop-remote-updater',
      Accept: 'application/octet-stream',
    },
    ...(integrationEnvironment ? { redirect: 'error' as const } : {}),
  });

  if (!response.ok || !response.body) {
    throw new Error(`Failed to download update: ${String(response.status)} ${response.statusText}`);
  }

  const totalBytes = Number.parseInt(response.headers.get('content-length') ?? '0', 10) || 0;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let downloadedBytes = 0;

  for (;;) {
    const nextChunk = await reader.read();
    if (nextChunk.done) break;

    const value = nextChunk.value;
    chunks.push(value);
    downloadedBytes += value.byteLength;
    onProgress(downloadedBytes, totalBytes);
  }

  assertIntegrationPath(destinationPath);
  await fs.writeFile(destinationPath, Buffer.concat(chunks));
}

async function checkForPlatformUpdate() {
  dispatchUpdaterEvent({ type: 'check-started' });

  const updatesAllowed = integrationEnvironment
    ? Boolean(integrationEnvironment.updater)
    : app.isPackaged || getRuntimeConfig().devUpdaterEnabled;

  if (!updatesAllowed) {
    await logInfo('updater', 'Skipping updater in development mode');
    // use 'message' event (already in reducer) for simple text updates
    dispatchUpdaterEvent({
      type: 'message',
      message: 'Update checks are disabled in development mode. Set GTV_UPDATER_DEV=1 to test.',
    });
    return;
  }

  const release = await requestJson<ReleasePayload>(
    integrationEnvironment?.updater?.releaseApiUrl ??
      `https://api.github.com/repos/${RELEASE_OWNER}/${RELEASE_REPO}/releases/latest`
  );

  const latestVersion = normalizeVersion(release.tag_name);
  const currentVersion = normalizeVersion(updaterVersion());

  if (compareVersions(latestVersion, currentVersion) <= 0) {
    cachedRelease = undefined;
    cachedAsset = undefined;
    dispatchUpdaterEvent({
      type: 'check-completed-no-update',
      latestVersion,
      lastCheckedAt: updaterStatus.lastCheckedAt ?? new Date().toISOString(),
      message: `You're up to date (${currentVersion}).`,
    });
    return;
  }

  const state = await readUpdateState();
  if (state.skippedVersion && normalizeVersion(state.skippedVersion) === latestVersion) {
    cachedRelease = undefined;
    cachedAsset = undefined;
    dispatchUpdaterEvent({
      type: 'check-completed-no-update',
      latestVersion,
      lastCheckedAt: updaterStatus.lastCheckedAt ?? new Date().toISOString(),
      message: `Update ${latestVersion} was skipped.`,
    });
    return;
  }

  const manualSuffix = manualUpdateAssetSuffix(process.platform, process.arch);
  const selectedAsset =
    process.platform === 'darwin' || integrationEnvironment?.updater
      ? findBestMacAsset(release.assets)
      : release.assets.find((asset) => manualSuffix && asset.name.endsWith(manualSuffix));
  if (!selectedAsset) {
    cachedRelease = undefined;
    cachedAsset = undefined;
    dispatchUpdaterEvent({
      type: 'check-completed-no-asset',
      latestVersion,
      message:
        process.platform === 'darwin' || integrationEnvironment?.updater
          ? `Release ${latestVersion} has no compatible macOS asset.`
          : `Release ${latestVersion} has no compatible ${process.platform}/${process.arch} installer.`,
    });
    return;
  }

  cachedRelease = release;
  cachedAsset = selectedAsset;
  dispatchUpdaterEvent({
    type: 'check-completed-update-available',
    latestVersion,
    lastCheckedAt: new Date().toISOString(),
    installable: true,
    message:
      process.platform === 'darwin' || integrationEnvironment?.updater
        ? `Update ${latestVersion} is available.`
        : `Update ${latestVersion} is available. Download the installer, quit the app, then install it manually. Saved devices and preferences are retained; automatic installation and rollback are unavailable.`,
  });
}

export async function checkForUpdatesInBackground() {
  if (activeBackgroundCheck) {
    await activeBackgroundCheck;
    return await getUpdaterStatus();
  }

  const lastCheckedAt = updaterStatus.lastCheckedAt
    ? Date.parse(updaterStatus.lastCheckedAt)
    : Number.NaN;
  const shouldDebounce =
    Number.isFinite(lastCheckedAt) && Date.now() - lastCheckedAt < BACKGROUND_CHECK_DEBOUNCE_MS;

  if (shouldDebounce) {
    return await getUpdaterStatus();
  }

  activeBackgroundCheck = (async () => {
    try {
      await checkForPlatformUpdate();
    } catch (error) {
      await logError('updater', 'Update check failed', error);
      dispatchUpdaterEvent({
        type: 'check-failed',
        message: (error as Error).message || 'Update check failed. See logs for details.',
      });
    }
  })();

  try {
    await activeBackgroundCheck;
  } finally {
    activeBackgroundCheck = undefined;
  }

  return await getUpdaterStatus();
}

export async function checkForUpdatesManually() {
  if (activeBackgroundCheck) {
    await activeBackgroundCheck;
  }

  try {
    await checkForPlatformUpdate();
  } catch (error) {
    await logError('updater', 'Update check failed', error);
    // check-failed event (already in reducer since /6d)
    dispatchUpdaterEvent({
      type: 'check-failed',
      message: (error as Error).message || 'Update check failed. See logs for details.',
    });
  }

  return await getUpdaterStatus();
}

export async function installAvailableUpdate() {
  const installDevModeOverride =
    !integrationEnvironment && getRuntimeConfig().devUpdaterEnabled && !app.isPackaged;

  if (!cachedRelease || !cachedAsset || !updaterStatus.latestVersion) {
    dispatchUpdaterEvent({
      type: 'check-failed',
      message: 'No installable update is currently available.',
    });
    return await getUpdaterStatus();
  }

  // Guard against re-entry - the renderer polls and could fire install twice.
  if (updaterStatus.inProgress) {
    return await getUpdaterStatus();
  }

  const version = updaterStatus.latestVersion;

  if (process.platform !== 'darwin' && !integrationEnvironment?.updater) {
    await shell.openExternal(cachedAsset.browser_download_url);
    dispatchUpdaterEvent({
      type: 'message',
      message:
        'Installer opened in your browser. Quit GTV Remote before running the Windows installer or installing the DEB with apt. Saved devices and preferences are retained. Automatic rollback is unavailable.',
    });
    return await getUpdaterStatus();
  }
  if (isDmgAsset(cachedAsset)) {
    if (integrationEnvironment) {
      assertLoopbackUrl(cachedAsset.browser_download_url);
      await runNativeCommand('open', [cachedAsset.browser_download_url]);
    } else {
      await shell.openExternal(cachedAsset.browser_download_url);
    }
    await showUpdaterDialog({
      type: 'info',
      buttons: ['OK'],
      defaultId: 0,
      title: 'Manual install',
      message: 'DMG opened in your browser.',
      detail:
        'Open the DMG, drag the app to Applications, then if macOS blocks launch use Privacy & Security > Open Anyway.',
    });
    return await getUpdaterStatus();
  }

  const tmpZipPath = path.join(
    updaterTemporaryDirectory(),
    integrationEnvironment ? path.basename(cachedAsset.name) : cachedAsset.name
  );

  try {
    dispatchUpdaterEvent({
      type: 'download-started',
      latestVersion: version,
      message: `Downloading update ${version}...`,
    });

    const downloadStartTime = Date.now();
    await downloadFile(
      cachedAsset.browser_download_url,
      tmpZipPath,
      (downloadedBytes, totalBytes) => {
        const elapsedSeconds = Math.max(1, (Date.now() - downloadStartTime) / 1000);
        const bytesPerSecond = downloadedBytes / elapsedSeconds;
        const remainingBytes = Math.max(0, totalBytes - downloadedBytes);
        const etaSeconds =
          bytesPerSecond > 0 && totalBytes > 0
            ? Math.ceil(remainingBytes / bytesPerSecond)
            : undefined;
        const progressPercent =
          totalBytes > 0
            ? Math.min(100, Math.floor((downloadedBytes / totalBytes) * 100))
            : undefined;

        dispatchUpdaterEvent({
          type: 'download-progress',
          latestVersion: version,
          progressPercent,
          etaSeconds,
        });
      }
    );

    dispatchUpdaterEvent({
      type: 'install-started',
      message: 'Installing update...',
    });

    await installMacUpdateFromZip(tmpZipPath);

    dispatchUpdaterEvent({
      type: 'install-completed',
      latestVersion: version,
      message: installDevModeOverride
        ? 'Dev mode: install step skipped.'
        : `Update ${version} installed.`,
    });

    if (installDevModeOverride) {
      await showUpdaterDialog({
        type: 'info',
        buttons: ['OK'],
        defaultId: 0,
        title: 'Dev updater test',
        message: 'Download/install flow completed in dev mode.',
        detail: 'Relaunch is skipped in development override mode.',
      });
      return await getUpdaterStatus();
    }

    const relaunchChoice = await showUpdaterDialog({
      type: 'info',
      buttons: ['Relaunch now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      title: 'Update installed',
      message: `Version ${version} was installed.`,
      detail: 'Relaunch to start the updated app.',
    });

    if (relaunchChoice.response === 0) {
      relaunchUpdatedApp();
    }
  } catch (error) {
    await logError('updater', 'Automatic update installation failed', error);
    cachedRelease = undefined;
    cachedAsset = undefined;
    dispatchUpdaterEvent({
      type: 'install-failed',
      message: `Update ${version} failed during download or install. Please try again.`,
    });
    await showUpdaterDialog({
      type: 'warning',
      buttons: ['OK'],
      defaultId: 0,
      title: 'Update failed',
      message: `Update ${version} could not be installed.`,
      detail: (error as Error).message || 'See logs for details.',
    });
  } finally {
    await fs.rm(tmpZipPath, { force: true }).catch(() => {
      // ignore cleanup failure
    });
  }

  return await getUpdaterStatus();
}

export async function rollbackToPreviousVersion() {
  if (process.platform !== 'darwin' && !integrationEnvironment?.updater) {
    dispatchUpdaterEvent({
      type: 'message',
      message:
        'Automatic rollback is only available on macOS. Install a previous compatible installer manually if needed.',
    });
    return await getUpdaterStatus();
  }
  if (updaterStatus.inProgress) {
    dispatchUpdaterEvent({
      type: 'message',
      message: 'Cannot roll back while another update operation is in progress.',
    });
    return await getUpdaterStatus();
  }

  const state = await syncRollbackStatus();
  const rollbackBundlePath = getRollbackBundlePath(state);

  if (!state.rollbackVersion || !rollbackBundlePath || !(await rollbackBundleExists(state))) {
    dispatchUpdaterEvent({
      type: 'rollback-unavailable',
      message: 'No previous version backup is available.',
    });
    return await getUpdaterStatus();
  }

  const choice = await showUpdaterDialog({
    type: 'warning',
    buttons: ['Rollback now', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    title: 'Rollback available',
    message: `Roll back to version ${state.rollbackVersion}?`,
    detail:
      'The current app bundle will be replaced with the previous version saved before the last in-app update.',
  });

  if (choice.response === 1) {
    return await getUpdaterStatus();
  }

  const targetBundle = getBundlePathFromExecPath();

  try {
    dispatchUpdaterEvent({
      type: 'rollback-started',
      targetVersion: state.rollbackVersion,
      message: `Rolling back to ${state.rollbackVersion}...`,
      progressPercent: 20,
    });

    await logInfo('updater', 'Restoring rollback backup', {
      rollbackBundlePath,
      targetBundle,
      rollbackVersion: state.rollbackVersion,
    });

    const devModeOverride =
      !integrationEnvironment && getRuntimeConfig().devUpdaterEnabled && !app.isPackaged;

    if (devModeOverride) {
      await logInfo('updater', 'Dev mode rollback restore skipped', {
        rollbackBundlePath,
        targetBundle,
      });
    } else {
      await runNativeCommand('ditto', [rollbackBundlePath, targetBundle]);
      await runNativeCommand('xattr', ['-dr', 'com.apple.quarantine', targetBundle]);
    }

    await clearRollbackBackup(state);
    dispatchUpdaterEvent({
      type: 'rollback-completed',
      message: devModeOverride
        ? 'Dev mode: rollback restore skipped.'
        : `Rolled back to ${state.rollbackVersion}.`,
    });

    if (devModeOverride) {
      await showUpdaterDialog({
        type: 'info',
        buttons: ['OK'],
        defaultId: 0,
        title: 'Dev rollback test',
        message: 'Rollback flow completed in dev mode.',
        detail: 'Restore and relaunch are skipped in development override mode.',
      });
      return await getUpdaterStatus();
    }

    const relaunchChoice = await showUpdaterDialog({
      type: 'info',
      buttons: ['Relaunch now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      title: 'Rollback complete',
      message: `Version ${state.rollbackVersion} was restored.`,
      detail: 'Relaunch to start the restored app.',
    });

    if (relaunchChoice.response === 0) {
      relaunchUpdatedApp();
    }
  } catch (error) {
    await logError('updater', 'Rollback failed', error);
    dispatchUpdaterEvent({
      type: 'rollback-failed',
      message: 'Rollback failed while restoring the previous version.',
    });
  }

  return await getUpdaterStatus();
}

export async function getUpdaterStatus(): Promise<UpdaterStatus> {
  if (process.platform === 'darwin' || integrationEnvironment?.updater) await syncRollbackStatus();
  return { ...updaterStatus, currentVersion: updaterVersion() };
}
