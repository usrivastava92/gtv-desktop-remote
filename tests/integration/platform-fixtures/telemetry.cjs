const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const https = require('node:https');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { clearTimeout, setImmediate, setTimeout } = require('node:timers');

const { app, crashReporter, net } = require('electron');
const { queueMicrotask } = globalThis;

// Standalone Electron fixture: no app main, windows, TV, account or live networking.
const profile = mkdtempSync(path.join(tmpdir(), 'gtv-telemetry-prerequisite-'));
app.setPath('userData', profile);
const requests = [];
let unexpectedNetwork = 0;
function forbidNetwork() {
  unexpectedNetwork++;
  throw new Error('Unexpected networking in isolated telemetry fixture');
}
net.request = forbidNetwork;
globalThis.fetch = forbidNetwork;
require('node:net').Socket.prototype.connect = forbidNetwork;
crashReporter.start = () => {
  throw new Error('Native crash reporting must never start');
};

// Patch before requiring the adapter or loading the actual Sentry SDK.
https.request = (url, options, onResponse) => {
  assert(
    [
      'https://o1.ingest.sentry.io/api/123/envelope/',
      'https://eu.i.posthog.com/i/v1/analytics/events',
    ].includes(url)
  );
  assert.equal(options.agent, false);
  const request = new EventEmitter();
  request.end = (body) => {
    requests.push({ url, options, body });
    queueMicrotask(() => {
      if (request.destroyed) return;
      const response = new EventEmitter();
      response.statusCode = 200;
      response.resume = () => {};
      onResponse(response);
      response.emit('end');
      request.emit('close');
    });
  };
  request.destroy = () => {
    if (!request.destroyed) {
      request.destroyed = true;
      request.emit('close');
    }
    return request;
  };
  return request;
};
const deadline = setTimeout(() => {
  console.error('::error::Telemetry SDK fixture timed out');
  rmSync(profile, { recursive: true, force: true });
  app.exit(1);
}, 5000);

app.whenReady().then(async () => {
  let exitCode = 0;
  let errors;
  let usage;
  try {
    const handlers = ['uncaughtException', 'unhandledRejection'].map((name) =>
      process.listeners(name)
    );
    const repository = path.resolve(__dirname, '../../..');
    const { createErrorAdapter, createUsageAdapter } = require(
      path.join(repository, 'dist-electron/main/telemetryAdapters.js')
    );
    const { sanitizeError } = require(path.join(repository, 'dist-electron/shared/telemetry.js'));
    const config = {
      posthogProjectKey: 'phc_public123',
      sentryDsn: 'https://public@o1.ingest.sentry.io/123',
      releaseChannel: 'unknown',
    };
    const metadata = { version: '3.0.0', os: 'unknown' };
    errors = await createErrorAdapter(config, metadata);
    assert.deepEqual(process.listeners('uncaughtException'), handlers[0]);
    assert.deepEqual(process.listeners('unhandledRejection'), handlers[1]);
    const error = new TypeError('TYPED_SECRET pairing PIN TV_SECRET');
    error.stack =
      'TypeError: TYPED_SECRET\n at newer (/Users/PRIVATE/main.ts:20:4)\n at older (/Users/PRIVATE/preload.ts:10:2)';
    errors.send(sanitizeError(error, 'main'));
    for (let index = 0; index < 100 && requests.length === 0; index++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(requests.length, 1, 'real NodeClient must dispatch exactly one error envelope');
    const [headerLine, itemLine, payloadLine] = requests[0].body.split('\n');
    const header = JSON.parse(headerLine);
    const payload = JSON.parse(payloadLine);
    assert.equal(JSON.parse(itemLine).type, 'event');
    assert.match(header.event_id, /^[a-f0-9]{32}$/);
    assert.equal(header.event_id, payload.event_id);
    assert.equal(payload.release, 'gtv-desktop-remote@3.0.0');
    assert.equal(payload.exception.values[0].type, 'TypeError');
    assert.deepEqual(payload.exception.values[0].stacktrace.frames, [
      { filename: 'app:///preload.ts', lineno: 10, colno: 2 },
      { filename: 'app:///main.ts', lineno: 20, colno: 4 },
    ]);
    assert.deepEqual(Object.keys(payload).sort(), [
      'event_id',
      'exception',
      'level',
      'platform',
      'release',
      'tags',
    ]);
    assert(!/SECRET|PRIVATE|pairing|breadcrumbs|contexts|server_name/.test(requests[0].body));
    await errors.stop();
    errors.send(sanitizeError(error, 'main'));
    assert.equal(requests.length, 1, 'withdrawn SDK adapter must not dispatch');
    const installationId = 'fixture-installation-id';
    usage = await createUsageAdapter(config, metadata, installationId);
    await usage.send({ name: 'provider_used_day', family: 'google_tv' });
    assert.equal(requests.length, 2);
    assert.equal(requests[1].url, 'https://eu.i.posthog.com/i/v1/analytics/events');
    const headers = requests[1].options.headers;
    assert.equal(headers.Authorization, `Bearer ${config.posthogProjectKey}`);
    assert.equal(headers['Content-Type'], 'application/json');
    assert.equal(headers['User-Agent'], 'gtv-desktop-remote');
    assert.equal(headers['PostHog-Sdk-Info'], 'gtv-direct/1');
    const activity = JSON.parse(requests[1].body);
    assert.equal(activity.batch.length, 1);
    assert.equal(activity.batch[0].event, 'provider_used_day');
    assert.equal(activity.batch[0].distinct_id, installationId);
    assert.deepEqual(activity.batch[0].options, { process_person_profile: false });
    assert.equal(activity.batch[0].properties.family, 'google_tv');
    assert.equal(activity.batch[0].properties.$geoip_disable, true);
    assert.deepEqual(Object.keys(activity.batch[0].properties).sort(), [
      '$geoip_disable',
      'app_version',
      'channel',
      'family',
      'os',
      'schema',
    ]);
    usage.stop();
    await usage.send({ name: 'activity_day' });
    assert.equal(requests.length, 2);
    assert.equal(unexpectedNetwork, 0);
    console.log(
      'Telemetry fixture: real Sentry SDK envelope, PostHog EU batch payload, withdrawal and zero live networking passed'
    );
  } catch (error) {
    console.error(`::error::Telemetry SDK fixture failed: ${error.message}`);
    exitCode = 1;
  } finally {
    try {
      await errors?.stop();
      usage?.stop();
    } catch {
      exitCode = 1;
    }
    clearTimeout(deadline);
    rmSync(profile, { recursive: true, force: true });
    app.exit(exitCode);
  }
});
