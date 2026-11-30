import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { test, expect, type AppHarness } from './app-harness';
import { AppleTvReceiver } from './emulator/apple-tv-receiver';

async function useReceiver(h: AppHarness, receiver: AppleTvReceiver) {
  const config = JSON.parse(await readFile(h.configPath, 'utf8'));
  config.discoveryPlatforms = ['apple-tv'];
  config.nativeDiscovery = { mdnsPort: receiver.mdnsPort, ssdpPort: receiver.mdnsPort };
  await writeFile(h.configPath, JSON.stringify(config));
  await h.restart();
}
async function save(h: AppHarness, receiver: AppleTvReceiver) {
  const devices = await h.api('saveDevice', {
    name: receiver.name,
    host: '127.0.0.1',
    adbPort: 5555,
    platform: 'apple-tv',
    providerData: { identifier: receiver.identifier },
  });
  const device = devices.find((d) => d.providerData?.identifier === receiver.identifier);
  if (!device) throw new Error('Apple receiver not saved');
  return device;
}
async function pair(
  h: AppHarness,
  receiver: AppleTvReceiver,
  device: { id: string; host: string }
) {
  await h.api('startPairing', device.id);
  await h.api('pair', { deviceId: device.id, host: device.host, code: receiver.airplayPin });
  await h.api('pair', { deviceId: device.id, host: device.host, code: receiver.companionPin });
}

test('APPLE-SUCCESS: both UI PINs, encrypted identity, authenticated restart, controls, RTI text and forget', async ({
  harness: h,
}) => {
  const receiver = new AppleTvReceiver();
  await receiver.start();
  try {
    await useReceiver(h, receiver);
    await h.page.getByRole('button', { name: "Don't see your device?", exact: true }).click();
    const card = h.page.locator('.ui-found-row').filter({ hasText: receiver.name });
    await expect(card).toBeVisible();
    await card.locator('.ui-found-main').click();
    const input = h.page.getByRole('textbox', { name: 'Pairing code', exact: true });
    const submit = h.page.getByRole('button', { name: 'Continue', exact: true });
    await input.fill(receiver.airplayPin);
    await submit.click();
    await expect(input).toHaveValue('');
    expect(receiver.pairingCounts).toEqual({ airplay: 1, companion: 1 });
    const directory = path.join(h.profile, 'provider-credentials');
    expect(await readdir(directory).catch(() => [])).toEqual([]);
    await input.fill(receiver.companionPin);
    await submit.click();
    await expect(h.page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
    const device = (await h.api('bootstrap')).devices.find(
      (d) => d.providerData?.identifier === receiver.identifier
    );
    if (!device) throw new Error('Paired Apple device missing');
    expect(device.isPaired).toBe(true);
    const file = path.join(
      directory,
      `apple-tv-${createHash('sha256').update(device.id).digest('hex')}.enc`
    );
    const encrypted = await readFile(file);
    // Inspect only booleans across the Electron boundary: never expose private keys.
    const stored = await h.app.evaluate(async ({ app, safeStorage }, encoded) => {
      const { readFileSync } = process.getBuiltinModule('fs');
      const { join } = process.getBuiltinModule('path');
      const encrypted = Buffer.from(encoded, 'base64');
      const credentials: unknown = JSON.parse(
        (await safeStorage.decryptStringAsync(encrypted)).result
      );
      if (
        !credentials ||
        typeof credentials !== 'object' ||
        !('airplay' in credentials) ||
        typeof credentials.airplay !== 'string' ||
        !('companion' in credentials) ||
        typeof credentials.companion !== 'string'
      )
        return { encrypted: false, both: false, distinct: false, leaked: true };
      const values = [credentials.airplay, credentials.companion];
      // Serializer layout: ltpk:ltsk:atvId:clientId. Only ltsk is private.
      const privateKeys = values.map((value) => value.split(':')[1]);
      const devices = readFileSync(join(app.getPath('userData'), 'devices.json'), 'utf8');
      return {
        encrypted: values.every((value) => !encrypted.includes(Buffer.from(value))),
        both: values.every((value) => value.split(':').length === 4),
        distinct: credentials.airplay !== credentials.companion,
        leaked: [...values, ...privateKeys].some(
          (value) => Boolean(value) && devices.includes(value)
        ),
      };
    }, encrypted.toString('base64'));
    expect(stored).toEqual({ encrypted: true, both: true, distinct: true, leaked: false });
    await h.page.getByRole('button', { name: 'Select', exact: true }).click();
    await expect.poll(() => receiver.keys).toEqual(['select']);
    await h.page.getByRole('button', { name: 'Text', exact: true }).click();
    await h.page.getByPlaceholder('Type text to send to the TV').fill('Apple 世界 🎬 é');
    await h.page.getByRole('button', { name: 'Send Text', exact: true }).click();
    await expect.poll(() => receiver.text).toBe('Apple 世界 🎬 é');
    await h.api('disconnect');
    await expect.poll(() => receiver.activeConnections).toBe(0);
    const sessions = receiver.authenticatedSessions;
    await h.restart();
    expect((await h.api('connect', device.id)).status).toBe('connected');
    expect(receiver.authenticatedSessions).toBeGreaterThan(sessions);
    expect(receiver.pairingCounts).toEqual({ airplay: 1, companion: 1 });
    for (const command of [
      'up',
      'down',
      'left',
      'right',
      'home',
      'back',
      'power',
      'play_pause',
      'volume_up',
      'volume_down',
    ] as const)
      await h.api('sendCommand', {
        id: randomUUID(),
        command,
        issuedAt: Date.now(),
        source: 'button',
      });
    expect(receiver.keys).toEqual([
      'select',
      'up',
      'down',
      'left',
      'right',
      'home',
      'back',
      'power',
      'play_pause',
      'volume_up',
      'volume_down',
    ]);
    await h.api('sendText', 'replacement text');
    await expect.poll(() => receiver.text).toBe('replacement text');
    await h.api('removeDevice', device.id);
    expect(await readdir(directory)).toEqual([]);
    await expect.poll(() => receiver.activeConnections).toBe(0);
    expect((await h.api('bootstrap')).devices.some((d) => d.id === device.id)).toBe(false);
    expect(receiver.errors).toEqual([]);
  } finally {
    await receiver.stop();
  }
});

test('APPLE-RETRY: wrong proofs in both stages, cancellation, clean retry and identity ownership', async ({
  harness: h,
}) => {
  const receiver = new AppleTvReceiver();
  await receiver.start();
  try {
    await useReceiver(h, receiver);
    const device = await save(h, receiver);
    await h.api('startPairing', device.id);
    await expect(
      h.api('pair', { deviceId: device.id, host: device.host, code: '0000' })
    ).rejects.toThrow(/airplay pairing failed/);
    expect(receiver.rejectedPins).toBe(1);
    await expect.poll(() => receiver.activeConnections).toBe(0);
    await h.api('startPairing', device.id);
    await h.api('pair', { deviceId: device.id, host: device.host, code: receiver.airplayPin });
    await expect(
      h.api('pair', { deviceId: device.id, host: device.host, code: '0000' })
    ).rejects.toThrow(/companion pairing failed/);
    expect(receiver.rejectedPins).toBe(2);
    expect((await h.api('bootstrap')).devices.find((d) => d.id === device.id)?.isPaired).not.toBe(
      true
    );
    expect(await readdir(path.join(h.profile, 'provider-credentials')).catch(() => [])).toEqual([]);
    await h.api('startPairing', device.id);
    await h.api('pair', { deviceId: device.id, host: device.host, code: receiver.airplayPin });
    await h.api('disconnect');
    await expect.poll(() => receiver.activeConnections).toBe(0);
    await expect(
      h.api('pair', { deviceId: device.id, host: device.host, code: receiver.companionPin })
    ).rejects.toThrow();
    await pair(h, receiver, device);
    expect((await h.api('connect', device.id)).status).toBe('connected');
    await h.api('disconnect');
    // Another saved identity on the same host must not inherit this device's credentials.
    const other = new AppleTvReceiver();
    await other.start();
    try {
      await useReceiver(h, other);
      const second = await save(h, other);
      await expect(h.api('connect', second.id)).rejects.toThrow(/Pair this Apple TV/);
      expect(other.authenticatedSessions).toBe(0);
      await pair(h, other, second);
      expect((await h.api('connect', second.id)).status).toBe('connected');
      await h.api('removeDevice', device.id);
      expect(await readdir(path.join(h.profile, 'provider-credentials'))).toHaveLength(1);
      await h.api('sendCommand', {
        id: randomUUID(),
        command: 'select',
        issuedAt: Date.now(),
        source: 'button',
      });
      expect(other.keys).toEqual(['select']);
      expect(receiver.keys).toEqual([]);
      await h.api('removeDevice', second.id);
      expect(other.errors).toEqual([]);
    } finally {
      await other.stop();
    }
    expect(receiver.errors).toEqual([]);
  } finally {
    await receiver.stop();
  }
});

for (const fault of ['tamper', 'replay', 'counter'] as const) {
  test(`APPLE-AUTH-${fault}: authenticated command response rejection tears down session`, async ({
    harness: h,
  }) => {
    const receiver = new AppleTvReceiver();
    await receiver.start();
    try {
      await useReceiver(h, receiver);
      const device = await save(h, receiver);
      await pair(h, receiver, device);
      await h.api('connect', device.id);
      // A normal command gives replay a valid, already-consumed ciphertext.
      await h.api('sendCommand', {
        id: randomUUID(),
        command: 'up',
        issuedAt: Date.now(),
        source: 'button',
      });
      receiver.fault = fault;
      await expect(
        h.api('sendCommand', {
          id: randomUUID(),
          command: 'select',
          issuedAt: Date.now(),
          source: 'button',
        })
      ).rejects.toThrow();
      await expect.poll(() => receiver.activeConnections).toBe(0);
      expect(receiver.keys).toEqual(['up']); // Down was received; unauthenticated reply cannot advance to key-up.
      await h.api('disconnect');
      expect((await h.api('connect', device.id)).status).toBe('connected');
      await h.api('sendCommand', {
        id: randomUUID(),
        command: 'home',
        issuedAt: Date.now(),
        source: 'button',
      });
      expect(receiver.keys).toEqual(['up', 'home']);
      expect(receiver.pairingCounts).toEqual({ airplay: 1, companion: 1 });
      expect(receiver.errors).toEqual([]);
    } finally {
      await receiver.stop();
    }
  });
}
