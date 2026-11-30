import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProviderCredentialStore } from '../../../src/main/device/providerCredentials';

const storage = vi.hoisted(() => ({
  directory: '',
  isAsyncEncryptionAvailable: vi.fn<() => Promise<boolean>>(),
  encryptStringAsync: vi.fn<(value: string) => Promise<Buffer>>(),
  decryptStringAsync:
    vi.fn<(value: Buffer) => Promise<{ result: string; shouldReEncrypt: boolean }>>(),
  getSelectedStorageBackend: vi.fn<() => string>(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => storage.directory },
  safeStorage: storage,
}));

const credentials = { clientToken: 'secret-token' };
const encrypted = Buffer.from([0x76, 0x31, 0x30, 0x00, 0xff, 0x80]);
let store: ProviderCredentialStore;

function credentialFile(): string {
  const digest = createHash('sha256').update('device-id').digest('hex');
  return path.join(storage.directory, 'provider-credentials', `fire-tv-${digest}.enc`);
}

beforeEach(async () => {
  storage.directory = await fs.mkdtemp(path.join(tmpdir(), 'provider-credentials-test-'));
  storage.isAsyncEncryptionAvailable.mockReset().mockResolvedValue(true);
  storage.encryptStringAsync.mockReset().mockResolvedValue(encrypted);
  storage.decryptStringAsync.mockReset().mockResolvedValue({
    result: JSON.stringify(credentials),
    shouldReEncrypt: false,
  });
  storage.getSelectedStorageBackend.mockReset().mockReturnValue('gnome_libsecret');
  store = new ProviderCredentialStore();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(storage.directory, { recursive: true, force: true });
});

describe('asynchronous provider credential storage', () => {
  it('persists encryption bytes unchanged and parses the async decryption result', async () => {
    await store.write('fire-tv', 'device-id', credentials);
    expect(await fs.readFile(credentialFile())).toEqual(encrypted);
    expect(storage.encryptStringAsync).toHaveBeenCalledWith(JSON.stringify(credentials));
    await expect(store.read('fire-tv', 'device-id')).resolves.toEqual(credentials);
    expect(storage.decryptStringAsync).toHaveBeenCalledWith(encrypted);
    expect(await fs.readdir(path.dirname(credentialFile()))).toEqual([
      path.basename(credentialFile()),
    ]);
  });

  it('returns undefined only for a missing credential file', async () => {
    await expect(store.read('fire-tv', 'device-id')).resolves.toBeUndefined();
    expect(storage.decryptStringAsync).not.toHaveBeenCalled();
  });

  it('rejects denied storage without encrypting or reporting a successful write', async () => {
    storage.isAsyncEncryptionAvailable.mockResolvedValue(false);
    await expect(store.assertAvailable()).rejects.toThrow(
      'Secure credential storage is unavailable'
    );
    await expect(store.write('fire-tv', 'device-id', credentials)).rejects.toThrow(
      'Secure credential storage is unavailable'
    );
    expect(storage.encryptStringAsync).not.toHaveBeenCalled();
    await expect(fs.stat(credentialFile())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects Linux basic_text even when async encryption reports availability', async () => {
    vi.stubGlobal(
      'process',
      new Proxy(process, {
        get(target, property): unknown {
          return property === 'platform' ? 'linux' : Reflect.get(target, property);
        },
      })
    );
    storage.getSelectedStorageBackend.mockReturnValue('basic_text');
    await expect(store.write('fire-tv', 'device-id', credentials)).rejects.toThrow(
      'Secure credential storage is unavailable'
    );
    expect(storage.encryptStringAsync).not.toHaveBeenCalled();
  });

  it('propagates availability rejection without attempting encryption', async () => {
    const denied = new Error('Keychain access denied');
    storage.isAsyncEncryptionAvailable.mockRejectedValue(denied);
    await expect(store.write('fire-tv', 'device-id', credentials)).rejects.toBe(denied);
    expect(storage.encryptStringAsync).not.toHaveBeenCalled();
  });

  it('preserves saved bytes on encryption rejection and permits the next operation', async () => {
    await store.write('fire-tv', 'device-id', credentials);
    const denied = new Error('Keychain locked');
    storage.encryptStringAsync.mockRejectedValueOnce(denied);
    await expect(store.write('fire-tv', 'device-id', { clientToken: 'replacement' })).rejects.toBe(
      denied
    );
    expect(await fs.readFile(credentialFile())).toEqual(encrypted);
    await expect(store.read('fire-tv', 'device-id')).resolves.toEqual(credentials);
  });

  it('rejects unavailable storage on read before attempting decryption', async () => {
    await store.write('fire-tv', 'device-id', credentials);
    storage.isAsyncEncryptionAvailable.mockResolvedValue(false);
    await expect(store.read('fire-tv', 'device-id')).rejects.toThrow(
      'Secure credential storage is unavailable'
    );
    expect(storage.decryptStringAsync).not.toHaveBeenCalled();
  });

  it('surfaces async decryption rejection with its unavailable-key cause', async () => {
    await store.write('fire-tv', 'device-id', credentials);
    const denied = new Error('Key temporarily unavailable');
    storage.decryptStringAsync.mockRejectedValueOnce(denied);
    const read = store.read('fire-tv', 'device-id');
    await expect(read).rejects.toThrow('Unable to decrypt saved TV credentials');
    await expect(read).rejects.toHaveProperty('cause', denied);
  });

  it('keeps later operations queued until asynchronous encryption and its write finish', async () => {
    let finishEncryption!: (value: Buffer) => void;
    const encryption = new Promise<Buffer>((resolve) => {
      finishEncryption = resolve;
    });
    let encryptionStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      encryptionStarted = resolve;
    });
    storage.encryptStringAsync.mockImplementationOnce(() => {
      encryptionStarted();
      return encryption;
    });
    const write = store.write('fire-tv', 'device-id', credentials);
    await started;
    const read = store.read('fire-tv', 'device-id');
    expect(storage.decryptStringAsync).not.toHaveBeenCalled();
    finishEncryption(encrypted);
    await write;
    await expect(read).resolves.toEqual(credentials);
  });
});
