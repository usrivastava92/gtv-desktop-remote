/** Chromium platform strings and Node platform names are accepted at the UI boundary. */
export function isMacDesktop(platform: string): boolean {
  return platform === 'darwin' || /mac/i.test(platform);
}

export function microphonePermissionHelp(platform: string): string {
  if (isMacDesktop(platform)) {
    return 'Microphone access denied. Enable it in System Settings → Privacy & Security → Microphone.';
  }
  if (/win/i.test(platform)) {
    return 'Microphone access denied. Enable microphone access for desktop apps in Windows Settings → Privacy & security → Microphone.';
  }
  return 'Microphone access denied. Allow microphone access in your desktop privacy/audio settings and any permission prompt, then try again.';
}

export function manualUpdateAssetSuffix(
  platform: string,
  architecture: string
): string | undefined {
  if (architecture !== 'x64') return undefined;
  if (platform === 'win32') return '-win-x64.exe';
  if (platform === 'linux') return '-linux-x64.deb';
  return undefined;
}
