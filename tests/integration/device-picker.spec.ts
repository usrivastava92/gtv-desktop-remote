import { readFile, writeFile, rename, mkdir, rmdir, readdir } from 'node:fs/promises';
import path from 'node:path';

import type { Locator } from '@playwright/test';

import type { SavedDevice } from '../../src/shared/types';

import { test, expect, type AppHarness } from './app-harness';
import { AppleTvReceiver } from './emulator/apple-tv-receiver';
import { FireReceiver } from './emulator/fire-tv-receiver';
import type { DiscoveryRecord } from './emulator/tv-emulator';

const fireName = 'Z Fire target';

async function mixedDiscovery(h: AppHarness, fire: FireReceiver, apple?: AppleTvReceiver) {
  const records: DiscoveryRecord[] = [
    {
      name: 'Synthetic TV',
      host: h.tv.host,
      port: h.tv.remotePort,
      txt: { bt: '02:00:00:00:00:01', fn: 'Synthetic TV' },
    },
    {
      name: fireName,
      service: '_amzn-fireTv._tcp',
      host: '127.0.0.1',
      hostName: 'real-fire.local',
      port: fire.port,
      txt: { friendlyName: fireName },
    },
  ];
  for (let index = 0; index < 3; index++) {
    records.push(
      {
        name: `D Google ${index}`,
        host: `127.0.0.${10 + index}`,
        hostName: `google-${index}.local`,
        txt: { bt: `02:00:00:00:01:0${index}`, fn: `D Google ${index}` },
      },
      {
        name: `D Fire ${index}`,
        service: '_amzn-fireTv._tcp',
        host: `127.0.0.${20 + index}`,
        hostName: `fire-${index}.local`,
        port: fire.port,
        txt: { friendlyName: `D Fire ${index}` },
      },
      {
        name: `D Apple ${index}`,
        service: '_companion-link._tcp',
        host: `127.0.0.${30 + index}`,
        hostName: `apple-${index}.local`,
        port: 49152 + index,
        txt: { deviceid: `fixture-apple-${index}`, model: 'AppleTV6,2' },
      }
    );
  }
  if (apple) {
    records.push(
      {
        name: apple.name,
        service: '_companion-link._tcp',
        host: '127.0.0.1',
        hostName: 'real-apple.local',
        port: apple.companionPort,
        txt: { deviceid: apple.identifier },
      },
      {
        name: apple.name,
        service: '_airplay._tcp',
        host: '127.0.0.1',
        hostName: 'real-apple.local',
        port: apple.airplayPort,
        txt: { deviceid: apple.identifier, model: 'AppleTV6,2' },
      }
    );
  }
  await h.tv.setDiscovery(records);
}

async function configureMixed(h: AppHarness, fire: FireReceiver, apple?: AppleTvReceiver) {
  await mixedDiscovery(h, fire, apple);
  const config = JSON.parse(await readFile(h.configPath, 'utf8'));
  config.discoveryPlatforms = ['google-tv', 'apple-tv', 'fire-tv'];
  await writeFile(h.configPath, JSON.stringify(config));
  await h.restart();
}

async function scrollBottom(container: Locator, wheelTarget: Locator = container) {
  const box = await wheelTarget.boundingBox();
  if (!box) throw new Error('Missing picker scroll viewport');
  expect(await container.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
  // Headings target the outer scroller without hitting a nested list's contained wheel region.
  // Stay inside the content, away from the outer scrollbar overlay.
  await container.page().mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  if ((await container.evaluate((node) => node.scrollTop)) > 0) {
    await container.page().mouse.wheel(0, -1800);
    await expect.poll(() => container.evaluate((node) => node.scrollTop)).toBe(0);
  }
  const before = await container.evaluate((node) => node.scrollTop);
  await container.page().mouse.wheel(0, 1800);
  await expect.poll(() => container.evaluate((node) => node.scrollTop)).toBeGreaterThan(before);
}

async function keyboardSelect(list: Locator, target: Locator) {
  // Enter at the first visible card, then use actual Tab traversal to reach the
  // initially clipped target. No script scrollTop/focus mutation of that target.
  await list.locator('button').first().focus();
  const viewport = await list.boundingBox();
  const clipped = await target.boundingBox();
  if (!viewport || !clipped) throw new Error('Missing keyboard target geometry');
  expect(clipped.y + clipped.height).toBeGreaterThan(viewport.y + viewport.height);
  const count = await list.locator('button').count();
  for (let index = 0; index < count; index++) {
    if (await target.evaluate((node) => node === document.activeElement)) break;
    await target.page().keyboard.press('Tab');
  }
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport();
  await target.page().keyboard.press('Enter');
}

async function assertIdentity(h: AppHarness, id: string, platform: string, name: string) {
  await expect(h.page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
  const state = await h.api('bootstrap');
  expect(state.deviceState).toMatchObject({ status: 'connected', activeDeviceId: id });
  expect(state.devices.find((device) => device.id === id)).toMatchObject({ platform, name });
  await expect(h.page.getByRole('status').filter({ hasText: name })).toBeVisible();
}

async function pairFire(h: AppHarness, fire: FireReceiver) {
  const input = h.page.getByRole('textbox', { name: 'Pairing code', exact: true });
  await expect(input).toBeVisible();
  await input.fill(fire.pin);
  await h.page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(h.page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
  expect(fire.phase).toBe('paired');
  const device = (await h.api('bootstrap')).devices.find((device) => device.name === fireName);
  if (!device) throw new Error('Paired Fire identity was lost');
  return device;
}

async function selectSaved(h: AppHarness, name: string) {
  await h.page.getByRole('button', { name: 'Devices', exact: true }).click();
  await h.page.locator('.ui-known-list .ui-card').filter({ hasText: name }).click();
  await expect(h.page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
}

for (const height of [720, 480]) {
  test(`PICKER-MIXED-SCROLL-${height}: nested wheel scroll, offscreen keyboard choice and real Google/Fire delivery`, async ({
    harness: h,
  }) => {
    const google = await h.pair();
    const fire = new FireReceiver();
    await fire.start('https');
    try {
      await h.api('disconnect');
      await h.page.context().tracing.stop();
      await h.app.close();
      const storePath = path.join(h.profile, 'devices.json');
      const store = JSON.parse(await readFile(storePath, 'utf8'));
      // Only inactive saved metadata is seeded. These records have no credentials
      // or connected state, and are never used as successful connection targets.
      const inactive: SavedDevice[] = Array.from({ length: 6 }, (_, index) => ({
        id: `inactive-${index}`,
        name: `A saved ${index}`,
        platform: ['google-tv', 'apple-tv', 'fire-tv'][index % 3],
        host: `127.0.0.${50 + index}`,
        isPaired: true,
      }));
      store.devices = [...inactive, ...store.devices];
      await writeFile(storePath, JSON.stringify(store));
      await mixedDiscovery(h, fire);
      const config = JSON.parse(await readFile(h.configPath, 'utf8'));
      config.discoveryPlatforms = ['google-tv', 'apple-tv', 'fire-tv'];
      await writeFile(h.configPath, JSON.stringify(config));
      await h.launch();
      await h.app.evaluate(
        ({ BrowserWindow }, height) => BrowserWindow.getAllWindows()[0].setContentSize(360, height),
        height
      );
      await expect.poll(() => h.page.evaluate(() => globalThis.innerHeight)).toBe(height);
      const known = h.page.locator('.ui-known-list');
      const found = h.page.locator('.ui-discovered-list');
      const outer = h.page.locator('.ui-devices-content');
      await expect(known.locator('.ui-card')).toHaveCount(7);
      await expect(found.locator('.ui-found-row')).toHaveCount(10);
      await scrollBottom(known);
      if (height === 720) {
        expect(await outer.evaluate((node) => node.scrollHeight <= node.clientHeight)).toBe(true);
      } else {
        await scrollBottom(
          outer,
          outer.getByRole('heading', { name: 'Known Devices', exact: true })
        );
      }
      await scrollBottom(found);
      const target = known.locator('.ui-card').filter({ hasText: 'Synthetic TV' });
      await keyboardSelect(known, target);
      await assertIdentity(h, google.id, 'google-tv', 'Synthetic TV');
      const before = h.tv.snapshot().keyEvents.length;
      await h.page.keyboard.press('ArrowRight');
      await h.tv.waitFor((state) => state.cursor.x === 3);
      expect(
        h.tv
          .snapshot()
          .keyEvents.slice(before)
          .filter((event) => event.code === 22 && event.direction !== 2)
      ).toHaveLength(1);
      const voice = h.page.locator('.ui-media-subgrid > button').first();
      await expect(voice).toBeEnabled();
      await voice.click();
      await h.tv.waitFor((state) => state.voice.samples > 0);
      await h.page.getByRole('button', { name: 'Devices', exact: true }).click();
      await h.tv.waitFor((state) => state.voice.phase === 'ended');
      await expect.poll(() => h.api('hasPendingAssistantVoiceSession')).toBe(false);
      const discoveredTarget = found.locator('.ui-found-row').filter({ hasText: fireName });
      await keyboardSelect(found, discoveredTarget);
      const fireDevice = await pairFire(h, fire);
      await assertIdentity(h, fireDevice.id, 'fire-tv', fireName);
      await h.tv.waitFor((state) => !state.connected);
      expect(fire.displays).toBe(1);
      await expect(voice).toBeDisabled();
      await expect(h.page.locator('.ui-media-button-block').first()).toBeDisabled();
      await expect(h.page.locator('.ui-media-button-block').last()).toBeDisabled();
      await h.page.keyboard.press('+');
      await h.page.keyboard.press('ArrowUp');
      await expect.poll(() => fire.keys).toEqual(['dpad_up']);
      await selectSaved(h, 'Synthetic TV');
      await assertIdentity(h, google.id, 'google-tv', 'Synthetic TV');
      await expect(voice).toBeEnabled();
      await h.page.keyboard.press('ArrowDown');
      await h.tv.waitFor((state) => state.cursor.y === 3);
      expect(fire.keys).toEqual(['dpad_up']);
      expect(fire.errors).toEqual([]);
      expect(h.tv.snapshot().errors).toEqual([]);
    } finally {
      await fire.stop();
    }
  });
}

test('PICKER-SAVE-SCAN-CONNECT-RECOVERY: filesystem rejection and delayed/rejected receiver never duplicate intent or strand busy', async ({
  harness: h,
}) => {
  const fire = new FireReceiver();
  await fire.start('https');
  let release: (() => void) | undefined;
  try {
    await configureMixed(h, fire);
    const row = h.page.locator('.ui-found-row').filter({ hasText: fireName });
    await expect(row).toBeEnabled();
    const storePath = path.join(h.profile, 'devices.json');
    // Fail the real repository boundary, not saveDevice/IPC or a business handler.
    await writeFile(storePath, JSON.stringify({ devices: [] }));
    await rename(storePath, `${storePath}.fixture-backup`);
    await mkdir(storePath);
    try {
      await row.click();
      await expect(h.page.locator('.ui-alert')).toBeVisible();
      await expect(row).toBeEnabled();
      expect(fire.displays).toBe(0);
      expect(fire.requests).toEqual([]);
    } finally {
      await rmdir(storePath);
      await rename(`${storePath}.fixture-backup`, storePath);
    }
    await row.click();
    const device = await pairFire(h, fire);
    expect(fire.displays).toBe(1);
    await h.page.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(h.page.getByRole('heading', { name: 'Known Devices', exact: true })).toBeVisible();
    const refresh = h.page
      .getByRole('heading', { name: 'New Devices Found', exact: true })
      .locator('..')
      .getByRole('button');
    await h.tv.setDiscovery([], { available: false });
    await refresh.click();
    await expect(refresh).toBeDisabled();
    await expect(
      h.page.getByRole('button', { name: "Don't see your device?", exact: true })
    ).toBeDisabled();
    await expect(refresh).toBeEnabled();
    await mixedDiscovery(h, fire);
    await refresh.click();
    await expect(refresh).toBeEnabled();
    const saved = h.page.locator('.ui-known-list .ui-card').filter({ hasText: fireName });
    await expect(saved).toHaveCount(1);
    const statuses = fire.statuses;
    release = fire.deferStatus();
    fire.statusCode = 503;
    await saved.click();
    await expect.poll(() => fire.statuses).toBe(statuses + 1);
    await expect(saved).toBeDisabled();
    const helpChip = h.page.getByRole('button', { name: "Don't see your device?", exact: true });
    await expect(helpChip).toBeDisabled();
    await h.page.keyboard.press('Enter');
    expect(fire.statuses).toBe(statuses + 1);
    await expect(saved).toBeDisabled();
    release();
    release = undefined;
    await expect(h.page.locator('.ui-alert')).toBeVisible();
    await expect(saved).toBeEnabled();
    expect(fire.statuses).toBe(statuses + 1);
    fire.statusCode = 200;
    await saved.click();
    await expect(h.page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
    await assertIdentity(h, device.id, 'fire-tv', fireName);
    expect(fire.statuses).toBe(statuses + 2);
    await h.page.keyboard.press('ArrowLeft');
    await expect.poll(() => fire.keys).toEqual(['dpad_left']);
    expect(fire.displays).toBe(1);
    expect(fire.errors).toEqual([]);
  } finally {
    release?.();
    await fire.stop();
  }
});

test('PICKER-THREE-PROVIDER-OWNERSHIP: same address, Apple hold cancellation, switching and provider-local forget', async ({
  harness: h,
}) => {
  const google = await h.pair();
  const certificate = await h.certificate();
  const fire = new FireReceiver();
  const apple = new AppleTvReceiver('Z Apple target');
  await fire.start('https');
  await apple.start();
  try {
    await h.api('disconnect');
    await configureMixed(h, fire, apple);
    await h.page.locator('.ui-found-row').filter({ hasText: fireName }).click();
    const fireDevice = await pairFire(h, fire);
    await h.page.getByRole('button', { name: 'Devices', exact: true }).click();
    await h.page.locator('.ui-found-row').filter({ hasText: apple.name }).click();
    const input = h.page.getByRole('textbox', { name: 'Pairing code', exact: true });
    const submit = h.page.getByRole('button', { name: 'Continue', exact: true });
    await expect(input).toBeVisible();
    await input.fill(apple.airplayPin);
    await submit.click();
    await expect.poll(() => apple.pairingCounts.companion).toBe(1);
    await input.fill(apple.companionPin);
    await submit.click();
    await expect(h.page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
    const bootstrap = await h.api('bootstrap');
    const appleDevice = bootstrap.devices.find((device) => device.name === apple.name);
    if (!appleDevice) throw new Error('Paired Apple identity was lost');
    for (const device of [google, fireDevice, appleDevice]) expect(device.host).toBe('127.0.0.1');
    expect(new Set([google.id, fireDevice.id, appleDevice.id]).size).toBe(3);
    await assertIdentity(h, appleDevice.id, 'apple-tv', apple.name);
    const voice = h.page.locator('.ui-media-subgrid > button').first();
    await expect(voice).toBeDisabled();
    await expect(h.page.locator('.ui-media-button-block').first()).toBeEnabled();
    await expect(h.page.getByRole('button', { name: 'Home', exact: true })).toHaveAttribute(
      'title',
      /Control Center/
    );
    const appleBefore = apple.keys.length;
    await h.page.keyboard.down('h');
    await h.page.getByRole('button', { name: 'Devices', exact: true }).click();
    await h.page.keyboard.up('h');
    await h.page.locator('.ui-known-list .ui-card').filter({ hasText: fireName }).click();
    await expect(h.page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
    await expect(voice).toBeDisabled();
    await expect(h.page.locator('.ui-media-button-block').first()).toBeDisabled();
    await expect(h.page.getByRole('button', { name: 'Home', exact: true })).toHaveAttribute(
      'title',
      'Home (H)'
    );
    await h.page.keyboard.press('ArrowRight');
    await expect.poll(() => fire.keys).toEqual(['dpad_right']);
    await selectSaved(h, apple.name);
    await assertIdentity(h, appleDevice.id, 'apple-tv', apple.name);
    // A real completed hold is also the time/protocol barrier for the canceled
    // earlier hold: exactly one Home pair may be emitted, never the stale one.
    await h.page.keyboard.down('h');
    await expect.poll(() => apple.keys.slice(appleBefore)).toEqual(['home']);
    await h.page.keyboard.up('h');
    expect(apple.hid.slice(-2).map((event) => event.state)).toEqual([1, 2]);
    const credentialPath = path.join(h.profile, 'provider-credentials');
    const names = await readdir(credentialPath);
    const appleFiles = names.filter((name) => name.startsWith('apple-tv-'));
    expect(appleFiles).toHaveLength(1);
    const appleCredential = await readFile(path.join(credentialPath, appleFiles[0]));
    const pairingCounts = { ...apple.pairingCounts };
    await selectSaved(h, fireName);
    await h.page.getByRole('button', { name: 'Forget', exact: true }).click();
    await expect(
      h.page.locator('.ui-known-list .ui-card').filter({ hasText: fireName })
    ).toHaveCount(0);
    expect((await h.api('bootstrap')).devices.some((device) => device.id === fireDevice.id)).toBe(
      false
    );
    expect((await readdir(credentialPath)).some((name) => name.startsWith('fire-tv-'))).toBe(false);
    expect(await readFile(path.join(credentialPath, appleFiles[0]))).toEqual(appleCredential);
    expect(await h.certificate()).toBe(certificate);
    await h.page.locator('.ui-known-list .ui-card').filter({ hasText: apple.name }).click();
    await expect(h.page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
    await h.page.keyboard.press('ArrowDown');
    await expect.poll(() => apple.keys.at(-1)).toBe('down');
    expect(apple.pairingCounts).toEqual(pairingCounts);
    const appleCommands = apple.keys.length;
    await h.page.getByRole('button', { name: 'Forget', exact: true }).click();
    expect((await readdir(credentialPath)).some((name) => name.startsWith('apple-tv-'))).toBe(
      false
    );
    await h.page.locator('.ui-known-list .ui-card').filter({ hasText: 'Synthetic TV' }).click();
    await expect(h.page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
    await assertIdentity(h, google.id, 'google-tv', 'Synthetic TV');
    await expect(voice).toBeEnabled();
    await h.page.keyboard.press('ArrowUp');
    await h.tv.waitFor((state) => state.cursor.y === 1);
    expect(apple.keys).toHaveLength(appleCommands);
    expect(fire.keys).toEqual(['dpad_right']);
    expect(h.tv.snapshot().pairedClients).toBe(1);
    expect(apple.errors).toEqual([]);
    expect(fire.errors).toEqual([]);
  } finally {
    await apple.stop();
    await fire.stop();
  }
});
