import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AppPreferences, PreferenceChange, PreferenceResult } from '../../shared/preferences';
import { REPORTING_PRIVACY_POLICY_URL } from '../../shared/telemetry';
import { Preferences } from '../Preferences';

afterEach(() => {
  vi.unstubAllGlobals();
});
function setup(available: boolean) {
  let state: AppPreferences = {
    shortcut: 'Control+Shift+G',
    activeShortcut: 'Control+Shift+G',
    shortcutError: null,
    launchAtLogin: false,
    launchAtLoginError: null,
    launchAtLoginSupported: false,
    usageReporting: false,
    errorReporting: false,
    usageReportingAvailable: available,
    errorReportingAvailable: available,
  };
  const changePreference = vi.fn((change: PreferenceChange) => {
    state = { ...state, ...change };
    return Promise.resolve({ preferences: { ...state }, error: null });
  });
  vi.stubGlobal('gtvRemote', {
    getPreferences: () => Promise.resolve({ ...state }),
    changePreference,
  });
  render(<Preferences onClose={vi.fn()} />);
  return changePreference;
}
describe('reporting settings', () => {
  it('offers separate reporting choices with enabled and withdrawn status', async () => {
    const change = setup(true);
    const usage = await screen.findByRole('checkbox', { name: 'Share basic usage statistics' });
    const errors = screen.getByRole('checkbox', { name: 'Share JavaScript error reports' });
    expect(usage).not.toBeChecked();
    expect(errors).not.toBeChecked();
    expect(
      screen.getByText('Share app version, OS and TV-family usage. On by default; can turn off.')
    ).toBeVisible();
    fireEvent.click(usage);
    await screen.findByText('Usage reporting enabled (best effort).');
    expect(errors).not.toBeChecked();
    fireEvent.click(errors);
    await screen.findByText('Error reporting enabled (best effort).');
    fireEvent.click(usage);
    await screen.findByText('Usage reporting off.');
    expect(errors).toBeChecked();
    fireEvent.click(errors);
    await screen.findByText('Error reporting off.');
    expect(change.mock.calls.map(([value]) => value)).toEqual([
      { usageReporting: true },
      { errorReporting: true },
      { usageReporting: false },
      { errorReporting: false },
    ]);
    const policy = screen.getByRole('link', { name: 'Privacy policy' });
    expect(policy).toHaveAttribute('href', REPORTING_PRIVACY_POLICY_URL);
    expect(policy).toHaveAttribute('target', '_blank');
    expect(policy).toHaveAttribute('rel', 'noopener noreferrer');
  });
  it('saves consent without claiming that an unconfigured build is reporting', async () => {
    const change = setup(false);
    const usage = await screen.findByRole('checkbox', { name: 'Share basic usage statistics' });
    fireEvent.click(usage);
    await waitFor(() => {
      expect(change).toHaveBeenCalledWith({ usageReporting: true });
    });
    expect(await screen.findByText('Usage reporting is not configured.')).toBeVisible();
    expect(usage).toBeChecked();
  });
});

it('shows withdrawal while persistence is blocked and explains a failed save without disabling the other stream', async () => {
  const state: AppPreferences = {
    shortcut: 'Control+Shift+G',
    activeShortcut: 'Control+Shift+G',
    shortcutError: null,
    launchAtLogin: false,
    launchAtLoginError: null,
    launchAtLoginSupported: false,
    usageReporting: true,
    errorReporting: true,
    usageReportingAvailable: true,
    errorReportingAvailable: true,
  };
  let resolve!: (result: PreferenceResult) => void;
  const pending = new Promise<PreferenceResult>((done) => {
    resolve = done;
  });
  vi.stubGlobal('gtvRemote', {
    getPreferences: () => Promise.resolve(state),
    changePreference: () => pending,
  });
  render(<Preferences onClose={vi.fn()} />);
  const usage = await screen.findByRole('checkbox', { name: 'Share basic usage statistics' });
  const errors = screen.getByRole('checkbox', { name: 'Share JavaScript error reports' });
  fireEvent.click(usage);
  expect(usage).not.toBeChecked();
  expect(errors).toBeChecked();
  expect(screen.getByText('Usage reporting off.')).toBeVisible();
  resolve({
    preferences: { ...state, usageReporting: false },
    error:
      'Usage reporting is off for this run, but the change could not be saved. It may still be enabled after restart. Try saving again.',
  });
  await screen.findByText(/off for this run, but the change could not be saved/);
  expect(usage).not.toBeChecked();
  expect(errors).toBeChecked();
  expect(screen.getByText('Error reporting enabled (best effort).')).toBeVisible();
});
