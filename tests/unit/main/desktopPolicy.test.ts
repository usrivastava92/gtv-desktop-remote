import { describe, expect, it } from 'vitest';

import {
  isMacDesktop,
  manualUpdateAssetSuffix,
  microphonePermissionHelp,
} from '../../../src/shared/desktopPolicy';

describe('bounded desktop platform policy', () => {
  it.each(['darwin', 'MacIntel', 'MacARM'])(
    'preserves Mac permission guidance for %s',
    (platform) => {
      expect(isMacDesktop(platform)).toBe(true);
      expect(microphonePermissionHelp(platform)).toContain('System Settings → Privacy & Security');
    }
  );
  it('uses native Windows and Linux microphone guidance', () => {
    expect(microphonePermissionHelp('Win32')).toContain('desktop apps in Windows Settings');
    expect(microphonePermissionHelp('Linux x86_64')).toContain('desktop privacy/audio settings');
    expect(microphonePermissionHelp('Linux x86_64')).not.toContain('System Settings');
  });
  it('offers only supported native manual installers', () => {
    expect(manualUpdateAssetSuffix('win32', 'x64')).toBe('-win-x64.exe');
    expect(manualUpdateAssetSuffix('linux', 'x64')).toBe('-linux-x64.deb');
    expect(manualUpdateAssetSuffix('linux', 'arm64')).toBeUndefined();
    expect(manualUpdateAssetSuffix('win32', 'ia32')).toBeUndefined();
    expect(manualUpdateAssetSuffix('darwin', 'arm64')).toBeUndefined();
  });
});
