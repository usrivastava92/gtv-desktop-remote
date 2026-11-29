import { mkdir, writeFile } from 'node:fs/promises';

// Public ingestion configuration only. Never read or serialize SENTRY_AUTH_TOKEN.
const config = {
  posthogProjectKey: process.env.GTV_POSTHOG_PROJECT_KEY ?? '',
  sentryDsn: process.env.GTV_SENTRY_DSN ?? '',
  releaseChannel: ['stable', 'beta'].includes(process.env.GTV_RELEASE_CHANNEL)
    ? process.env.GTV_RELEASE_CHANNEL
    : 'unknown',
};
const outputDirectory = new URL('../dist-electron/main/', import.meta.url);
await mkdir(outputDirectory, { recursive: true });
await writeFile(
  new URL('telemetryBuildConfig.js', outputDirectory),
  `"use strict";\n// Generated public build configuration. No private credentials.\nexports.telemetryBuildConfig = ${JSON.stringify(config, null, 2)};\n`
);
