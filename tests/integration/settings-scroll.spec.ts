import type { Locator } from '@playwright/test';

import { REPORTING_PRIVACY_POLICY_URL } from '../../src/shared/telemetry';

import { test, expect } from './app-harness';

async function wheelTo(container: Locator, target: Locator) {
  const page = container.page();
  for (let step = 0; step < 12; step++) {
    const area = await container.boundingBox();
    const item = await target.boundingBox();
    if (!area || !item) throw new Error('Missing settings scroll geometry');
    if (item.y >= area.y && item.y + item.height <= area.y + area.height) return;
    const before = await container.evaluate((node) => node.scrollTop);
    await page.mouse.move(area.x + area.width - 12, area.y + area.height / 2);
    await page.mouse.wheel(0, item.y < area.y ? -120 : 120);
    await expect.poll(() => container.evaluate((node) => node.scrollTop)).not.toBe(before);
  }
  throw new Error('Settings control remained outside the scroll viewport');
}

for (const height of [720, 480]) {
  test(`SETTINGS-SCROLL-${height}: both reporting controls and policy stay reachable`, async ({
    harness: h,
  }) => {
    await h.app.evaluate(({ BrowserWindow }, height) => {
      BrowserWindow.getAllWindows()[0].setContentSize(360, height);
    }, height);
    await h.page.getByRole('button', { name: 'Settings', exact: true }).click();
    const content = h.page.locator('.ui-settings-content');
    const area = await content.boundingBox();
    if (!area) throw new Error('Missing settings scroll viewport');
    await h.page.mouse.move(area.x + area.width - 12, area.y + area.height / 2);
    await h.page.mouse.wheel(0, 1800);
    await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    expect(await content.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    for (const [name, key] of [
      ['Share basic usage statistics', 'usageReporting'],
      ['Share JavaScript error reports', 'errorReporting'],
    ] as const) {
      const control = h.page.getByRole('checkbox', { name, exact: true });
      await wheelTo(content, control);
      await expect(control).not.toBeChecked();
      await control.click();
      await expect.poll(async () => (await h.api('getPreferences'))[key]).toBe(true);
      await expect(control).toBeEnabled();
      await control.click();
      await expect.poll(async () => (await h.api('getPreferences'))[key]).toBe(false);
    }
    const policy = h.page.getByRole('link', { name: 'Privacy policy', exact: true });
    await wheelTo(content, policy);
    await expect(policy).toBeInViewport();
    await expect(policy).toHaveAttribute('href', REPORTING_PRIVACY_POLICY_URL);
    await policy.focus();
    await expect(policy).toBeFocused();
    expect(await content.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    // Keyboard escape must still dismiss after scrolling and restore the invoking control.
    await h.page.keyboard.press('Escape');
    await expect(h.page.getByRole('button', { name: 'Settings', exact: true })).toBeFocused();
  });
}
