import { describe, expect, it, vi } from 'vitest';

import type { IFileSystem } from '../../../src/backend/core/fileSystem';
import { PreferencesController } from '../../../src/backend/preferences';
import { TelemetryController } from '../../../src/main/telemetry';

async function settle() {
  for (let index = 0; index < 16; index++) await Promise.resolve();
}
function persistedConsent(
  files: Map<string, string>,
  field: 'usageReporting' | 'errorReporting'
): boolean {
  const text = files.get('/profile/preferences.json');
  if (text === undefined) throw new Error('Expected persisted preferences');
  const value: unknown = JSON.parse(text);
  if (
    !value ||
    typeof value !== 'object' ||
    !('usageReporting' in value) ||
    !('errorReporting' in value) ||
    typeof value[field] !== 'boolean'
  )
    throw new Error('Expected persisted boolean consent');
  return value[field];
}
function setup() {
  const files = new Map<string, string>();
  let beforeWrite = () => Promise.resolve();
  const filesystem: IFileSystem = {
    exists: (file) => Promise.resolve(files.has(file)),
    readFile: (file) => Promise.resolve(files.get(file) ?? '{}'),
    mkdir: () => Promise.resolve(),
    writeFile: async (file, contents) => {
      await beforeWrite();
      files.set(file, contents);
    },
    rename: (from, to) => {
      const contents = files.get(from);
      if (contents === undefined) return Promise.reject(new Error('Missing temporary preferences'));
      files.set(to, contents);
      files.delete(from);
      return Promise.resolve();
    },
    rm: (file) => {
      files.delete(file);
      return Promise.resolve();
    },
    rmRecursive: () => {
      files.clear();
      return Promise.resolve();
    },
  };
  const usage = { send: vi.fn(), stop: vi.fn() };
  const errors = { send: vi.fn(), stop: vi.fn() };
  const usageFactory = vi.fn(() => Promise.resolve(usage));
  const errorFactory = vi.fn(() => Promise.resolve(errors));
  const telemetry = new TelemetryController({
    usage: usageFactory,
    errors: errorFactory,
    loadUsage: () => Promise.resolve(null),
    saveUsage: () => Promise.resolve(),
  });
  const notifications = vi.fn((): void => {
    telemetry.configure(preferences.getState());
  });
  const preferences = new PreferencesController(
    filesystem,
    '/profile/preferences.json',
    {
      isMac: false,
      register: () => true,
      unregister: vi.fn<(shortcut: string) => void>(),
      loginSupported: false,
      getLogin: () => false,
      setLogin: vi.fn<(enabled: boolean) => void>(),
    },
    { usage: true, errors: true },
    notifications
  );
  return {
    preferences,
    notifications,
    usage,
    errors,
    usageFactory,
    errorFactory,
    telemetry,
    files,
    blockWrites: (operation: () => Promise<void>) => {
      beforeWrite = operation;
    },
  };
}
describe('fail-closed reporting withdrawal', () => {
  it.each(['usageReporting', 'errorReporting'] as const)(
    'stops %s before blocked storage and keeps it off on rejection without stopping the other stream',
    async (field) => {
      const h = setup();
      await h.preferences.initialize();
      await h.preferences.change({ usageReporting: true });
      await h.preferences.change({ errorReporting: true });
      await settle();
      let reject!: (reason: Error) => void;
      const blocked = new Promise<void>((_resolve, fail) => {
        reject = fail;
      });
      h.blockWrites(() => blocked);
      const result = h.preferences.change({ [field]: false });
      const other = field === 'usageReporting' ? 'errorReporting' : 'usageReporting';
      const stopped = field === 'usageReporting' ? h.usage : h.errors;
      const intact = field === 'usageReporting' ? h.errors : h.usage;
      expect(h.preferences.getState()[field]).toBe(false);
      expect(h.preferences.getState()[other]).toBe(true);
      expect(stopped.stop).toHaveBeenCalledOnce();
      expect(intact.stop).not.toHaveBeenCalled();
      await settle();
      reject(new Error('Read-only disk'));
      const response = await result;
      expect(response.preferences[field]).toBe(false);
      expect(response.preferences[other]).toBe(true);
      expect(response.error).toContain('off for this run');
      expect(response.error).toContain('may still be enabled after restart');
      expect(persistedConsent(h.files, field)).toBe(true);
      h.telemetry.shutdown();
    }
  );
  it('does not enable before successful persistence or resurrect a pending enable after withdrawal', async () => {
    const h = setup();
    await h.preferences.initialize();
    await h.preferences.change({ errorReporting: true });
    await settle();
    let resolve!: () => void;
    const blocked = new Promise<void>((done) => {
      resolve = done;
    });
    h.blockWrites(() => blocked);
    const enabling = h.preferences.change({ usageReporting: true });
    await settle();
    expect(h.preferences.getState().usageReporting).toBe(false);
    expect(h.usageFactory).not.toHaveBeenCalled();
    const withdrawal = h.preferences.change({ usageReporting: false });
    expect(h.preferences.getState()).toMatchObject({ usageReporting: false, errorReporting: true });
    resolve();
    await Promise.all([enabling, withdrawal]);
    await settle();
    expect(h.usageFactory).not.toHaveBeenCalled();
    expect(h.errors.stop).not.toHaveBeenCalled();
    expect(h.preferences.getState().usageReporting).toBe(false);
    expect(persistedConsent(h.files, 'usageReporting')).toBe(false);
    h.blockWrites(() => Promise.reject(new Error('Disk full')));
    expect((await h.preferences.change({ usageReporting: true })).error).not.toBeNull();
    expect(h.preferences.getState().usageReporting).toBe(false);
    expect(h.usageFactory).not.toHaveBeenCalled();
    h.telemetry.shutdown();
  });
});
