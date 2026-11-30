import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { expect, it } from 'vitest';

const execute = promisify(execFile);
it('writes only public configuration into compiled output without changing the source fallback', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gtv-public-config-'));
  const fallbackPath = path.resolve('src/main/telemetryBuildConfig.ts');
  const fallback = await readFile(fallbackPath, 'utf8');
  try {
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await mkdir(path.join(root, 'src/main'), { recursive: true });
    const script = path.join(root, 'scripts/write-telemetry-config.mjs');
    const fixtureFallback = path.join(root, 'src/main/telemetryBuildConfig.ts');
    await copyFile(path.resolve('scripts/write-telemetry-config.mjs'), script);
    await writeFile(fixtureFallback, fallback, 'utf8');
    await execute(process.execPath, [script], {
      cwd: root,
      env: {
        ...process.env,
        GTV_POSTHOG_PROJECT_KEY: 'phc_public123',
        GTV_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/123',
        GTV_RELEASE_CHANNEL: 'beta',
        SENTRY_AUTH_TOKEN: 'PRIVATE_AUTH_TOKEN_CANARY',
        UNRELATED_SECRET: 'UNRELATED_SECRET_CANARY',
      },
      timeout: 5000,
    });
    const output = path.join(root, 'dist-electron/main/telemetryBuildConfig.js');
    const source = await readFile(output, 'utf8');
    expect(source).not.toContain('PRIVATE_AUTH_TOKEN_CANARY');
    expect(source).not.toContain('UNRELATED_SECRET_CANARY');
    expect(source).not.toContain('SENTRY_AUTH_TOKEN');
    const requireOutput = createRequire(path.join(root, 'test.cjs'));
    const exports = requireOutput(output) as { telemetryBuildConfig: Record<string, string> };
    expect(Object.keys(exports)).toEqual(['telemetryBuildConfig']);
    expect(exports.telemetryBuildConfig).toEqual({
      posthogProjectKey: 'phc_public123',
      sentryDsn: 'https://public@o1.ingest.sentry.io/123',
      releaseChannel: 'beta',
    });
    expect(await readFile(fixtureFallback, 'utf8')).toBe(fallback);
    expect(await readFile(fallbackPath, 'utf8')).toBe(fallback);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
