import { createHash, randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import path from 'node:path';

import type { RemoteCommand } from '../../src/shared/types';

import { test, expect } from './app-harness';
import { FireReceiver, DIAL_SERVICE } from './emulator/fire-tv-receiver';

interface DiscoveryReceiver {
  port: number;
  errors: string[];
  stop(): Promise<void>;
}

// Independent DNS wire records answering the real library's unicast queries.
// All discovery traffic stays on loopback; no resolver or renderer state is stubbed.
async function advertiseReceiver(
  port: number,
  name: string,
  platform: 'fire-tv' | 'apple-tv' = 'fire-tv',
  identifier = name
): Promise<DiscoveryReceiver> {
  const service = platform === 'fire-tv' ? '_amzn-fireTv._tcp.local' : '_companion-link._tcp.local';
  const instance = `${name}.${service}`;
  const hostname = `fixture-${randomUUID()}.local`;
  function dnsName(value: string) {
    return Buffer.concat([
      ...value.split('.').map((label) => {
        const bytes = Buffer.from(label);
        return Buffer.concat([Buffer.from([bytes.length]), bytes]);
      }),
      Buffer.from([0]),
    ]);
  }
  function record(owner: string, type: number, data: Buffer) {
    const header = Buffer.alloc(10);
    header.writeUInt16BE(type, 0);
    header.writeUInt16BE(1, 2);
    header.writeUInt32BE(30, 4);
    header.writeUInt16BE(data.length, 8);
    return Buffer.concat([dnsName(owner), header, data]);
  }
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(platform === 'fire-tv' ? 4 : 7, 6);
  const srv = Buffer.alloc(6);
  srv.writeUInt16BE(port, 4);
  const txt = Buffer.from(
    platform === 'fire-tv' ? `friendlyName=${name}` : `deviceid=${identifier}`
  );
  const model = Buffer.from('model=AppleTV6,2');
  const response = Buffer.concat([
    header,
    record(service, 12, dnsName(instance)),
    record(instance, 33, Buffer.concat([srv, dnsName(hostname)])),
    record(instance, 16, Buffer.concat([Buffer.from([txt.length]), txt])),
    record(hostname, 1, Buffer.from([127, 0, 0, 1])),
    ...(platform === 'apple-tv'
      ? [
          record(`${name}._airplay._tcp.local`, 33, Buffer.concat([srv, dnsName(hostname)])),
          record(
            `${name}._airplay._tcp.local`,
            16,
            Buffer.concat([Buffer.from([model.length]), model])
          ),
          record('_airplay._tcp.local', 12, dnsName(`${name}._airplay._tcp.local`)),
        ]
      : []),
  ]);
  const errors: string[] = [];
  const socket = createSocket({ type: 'udp4', reuseAddr: true });
  socket.on('error', (error) => errors.push(error.message));
  socket.on('message', (query, source) => {
    if (query.length < 12 || query.readUInt16BE(2) & 0x8000) return;
    if (!query.includes(dnsName(service)) && !query.includes(dnsName('_airplay._tcp.local')))
      return;
    socket.send(response, source.port, source.address, (error) => {
      if (error) errors.push(error.message);
    });
  });
  const listening = once(socket, 'listening');
  socket.bind(0, '127.0.0.1');
  await listening;
  const address = socket.address();
  if (typeof address === 'string') throw new Error('Discovery receiver did not bind UDP');
  return {
    errors,
    port: address.port,
    async stop() {
      const closed = once(socket, 'close');
      socket.close();
      await closed;
    },
  };
}

test('MULTI-TV-FIRE-UI: discovered card, numeric PIN, rejection and disabled native controls', async ({
  harness: h,
}) => {
  const receiver = new FireReceiver();
  await receiver.start('https');
  const name = `Fire UI ${randomUUID().slice(0, 8)}`;
  let advertisement: DiscoveryReceiver | undefined;
  try {
    advertisement = await advertiseReceiver(receiver.port, name);
    const config = JSON.parse(await readFile(h.configPath, 'utf8'));
    config.discoveryPlatforms = ['fire-tv'];
    config.nativeDiscovery = { mdnsPort: advertisement.port, ssdpPort: advertisement.port };
    await writeFile(h.configPath, JSON.stringify(config));
    await h.restart();
    await h.page.getByRole('button', { name: "Don't see your device?", exact: true }).click();
    const card = h.page.locator('.ui-found-row').filter({ hasText: name });
    await expect(card).toBeVisible();
    await card.locator('.ui-found-main').click();
    const input = h.page.getByRole('textbox', { name: 'Pairing code', exact: true });
    const submit = h.page.getByRole('button', { name: 'Continue', exact: true });
    await expect(input).toHaveAttribute('maxlength', '4');
    await expect(input).toHaveAttribute('inputmode', 'numeric');
    await expect(h.page.locator('.ui-code-slot')).toHaveCount(4);
    await expect(submit).toBeDisabled();
    await input.fill('A12B');
    await expect(input).toHaveValue('12');
    await expect(submit).toBeDisabled();
    expect(receiver.phase).toBe('pin-displayed');
    await input.fill('0000');
    await submit.click();
    await expect(h.page.locator('.ui-alert')).toContainText('Fire TV pairing failed');
    expect(receiver.rejectedPins).toBe(1);
    expect(
      (await h.api('bootstrap')).devices.find((device) => device.name === name)?.isPaired
    ).not.toBe(true);
    // A rejected token exchange requires a new real display/session, not a
    // fabricated successful authentication or renderer-only state transition.
    await expect(card).toBeVisible();
    await card.locator('.ui-found-add').click();
    await expect(input).toHaveValue('');
    await input.fill(receiver.pin);
    await submit.click();
    await expect(h.page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
    expect(receiver.phase).toBe('paired');
    expect(receiver.displays).toBe(2);
    await expect(h.page.locator('.ui-media-button-block').first()).toBeDisabled();
    await expect(h.page.locator('.ui-media-button-block').last()).toBeDisabled();
    await expect(h.page.locator('.ui-media-subgrid > button').first()).toBeDisabled();
    await expect(h.page.locator('.ui-media-danger')).toBeEnabled();
    await expect(h.page.getByRole('button', { name: 'Home', exact: true })).toHaveAttribute(
      'title',
      'Home (H)'
    );
    // Unsupported keyboard aliases must also be inert; the supported key is a
    // protocol-observed barrier proving the renderer processed the input queue.
    await h.page.keyboard.press('+');
    await h.page.keyboard.press('-');
    await h.page.keyboard.press('ArrowUp');
    await expect.poll(() => receiver.keys).toEqual(['dpad_up']);
    await h.page.getByRole('button', { name: 'Text', exact: true }).click();
    await h.page.getByPlaceholder('Type text to send to the TV').fill('UI 世界 🎬');
    await h.page.getByRole('button', { name: 'Send Text', exact: true }).click();
    await expect.poll(() => receiver.text).toBe('UI 世界 🎬');
    expect(receiver.errors).toEqual([]);
    expect(advertisement.errors).toEqual([]);
  } finally {
    await advertisement?.stop();
    await receiver.stop();
  }
});

for (const { protocol, serviceName, label } of [
  { protocol: 'http', serviceName: undefined, label: 'http' },
  {
    protocol: 'https',
    serviceName: 'Living Room._amzn-fireTv._tcp.local.',
    label: 'https-mdns',
  },
  { protocol: 'https', serviceName: DIAL_SERVICE, label: 'https-dial' },
] as const) {
  test(`MULTI-TV-FIRE-${label}: real provider PIN, stored token, controls and text`, async ({
    harness: h,
  }, info) => {
    const receiver = new FireReceiver();
    await receiver.start(protocol);
    const requiresLaunch = serviceName === DIAL_SERVICE;
    receiver.active = !requiresLaunch;
    if (requiresLaunch) await receiver.pauseNative();
    try {
      const devices = await h.api('saveDevice', {
        name: `Fire receiver ${protocol}`,
        host: '127.0.0.1',
        adbPort: 5555,
        platform: 'fire-tv',
        providerData: {
          port: receiver.port,
          dialPort: receiver.dialPort,
          protocol,
          rejectUnauthorized: 0,
          ...(serviceName ? { serviceName } : {}),
        },
      });
      const device = devices.find((entry) => entry.platform === 'fire-tv');
      expect(device).toBeDefined();
      if (!device) throw new Error('Fire device not saved');
      expect(receiver.requests).toEqual([]);
      expect(receiver.launches).toEqual([]);
      if (requiresLaunch) {
        receiver.launchStatus = 503;
        await expect(h.api('startPairing', device.id)).rejects.toThrow(
          'Fire TV HTTP request failed (503)'
        );
        expect(receiver.requests.map((request) => request.path)).toEqual(['/apps/FireTVRemote']);
        expect(receiver.displays).toBe(0);
        expect(receiver.statuses).toBe(0);
        expect(receiver.active).toBe(false);
        receiver.launchStatus = 201;
      }
      for (const platform of ['google-tv', 'apple-tv']) {
        await h.api('saveDevice', {
          name: `${platform} same address`,
          host: device.host,
          adbPort: 5555,
          platform,
        });
      }
      const sameHost = (await h.api('bootstrap')).devices.filter(
        (entry) => entry.host === device.host
      );
      expect(new Set(sameHost.map((entry) => entry.id)).size).toBe(3);
      expect(sameHost.map((entry) => entry.platform ?? 'google-tv').sort()).toEqual([
        'apple-tv',
        'fire-tv',
        'google-tv',
      ]);
      const pairing = await h.api('startPairing', device.id);
      expect(pairing.pairing).toMatchObject({ codeLength: 4 });
      expect(receiver.phase).toBe('pin-displayed');
      expect(receiver.displays).toBe(1);
      expect(receiver.nativeStarts).toBe(requiresLaunch ? 1 : 0);
      await h.api('disconnect');
      const canceledRequests = receiver.requests.length;
      await expect(
        h.api('pair', { deviceId: device.id, host: device.host, code: receiver.pin })
      ).rejects.toThrow();
      expect(receiver.requests).toHaveLength(canceledRequests);
      expect((await h.api('bootstrap')).deviceState.pairing).toBeUndefined();
      await h.api('startPairing', device.id);
      await expect(
        h.api('pair', { deviceId: device.id, host: device.host, code: '0000' })
      ).rejects.toThrow();
      expect(receiver.rejectedPins).toBe(1);
      expect(receiver.phase).toBe('pin-displayed');
      expect(
        (await h.api('bootstrap')).devices.find((entry) => entry.id === device.id)?.isPaired
      ).not.toBe(true);
      await h.api('startPairing', device.id);
      await h.api('pair', { deviceId: device.id, host: device.host, code: receiver.pin });
      expect(receiver.phase).toBe('paired');
      expect((await h.api('bootstrap')).deviceState.pairing).toBeUndefined();
      if (requiresLaunch) {
        receiver.active = false;
        receiver.launchStatus = 503;
        const beforeFailure = receiver.requests.length;
        await expect(h.api('connect', device.id)).rejects.toThrow(
          'Fire TV HTTP request failed (503)'
        );
        expect(receiver.requests.slice(beforeFailure).map((request) => request.path)).toEqual([
          '/apps/FireTVRemote',
        ]);
        expect(receiver.statuses).toBe(0);
        expect(receiver.active).toBe(false);
        receiver.launchStatus = 201;
      }
      expect((await h.api('connect', device.id)).status).toBe('connected');
      const capabilities = await h.api('capabilities');
      expect(capabilities.assistantVoice).toBe(false);
      expect(capabilities.supportedCommands).not.toContain('volume_up');
      expect(capabilities.supportedCommands).not.toContain('home_hold');
      for (const command of [
        'up',
        'down',
        'left',
        'right',
        'select',
        'home',
        'back',
        'power',
        'play_pause',
      ] as const) {
        await h.api('sendCommand', {
          id: randomUUID(),
          command,
          issuedAt: Date.now(),
          source: 'button',
        });
      }
      expect(receiver.keys).toEqual([
        'dpad_up',
        'dpad_down',
        'dpad_left',
        'dpad_right',
        'select',
        'home',
        'back',
        'power',
        'play',
      ]);
      expect(receiver.held).toBeUndefined();
      const beforeUnsupported = receiver.requests.length;
      for (const command of [
        'home_hold',
        'volume_up',
        'volume_down',
        'assistant_press',
        'assistant_release',
      ] as RemoteCommand[]) {
        await expect(
          h.api('sendCommand', {
            id: randomUUID(),
            command,
            issuedAt: Date.now(),
            source: 'keyboard',
          })
        ).rejects.toThrow();
      }
      await expect(h.api('startAssistantVoice')).rejects.toThrow();
      expect(receiver.requests).toHaveLength(beforeUnsupported);
      receiver.keyboardVisible = false;
      await expect(h.api('sendText', 'must not reach hidden keyboard')).rejects.toThrow();
      expect(receiver.text).toBe('');
      receiver.keyboardVisible = true;
      await h.api('sendText', 'Fire 世界 🎬 é');
      expect(receiver.text).toBe('Fire 世界 🎬 é');

      await h.api('disconnect');
      const statuses = receiver.statuses;
      const displays = receiver.displays;
      if (requiresLaunch) await receiver.pauseNative();
      await h.restart();
      expect((await h.api('connect', device.id)).status).toBe('connected');
      expect(receiver.statuses).toBeGreaterThan(statuses);
      expect(receiver.displays).toBe(displays);
      expect(receiver.nativeStarts).toBe(requiresLaunch ? 2 : 0);
      expect(
        receiver.requests
          .filter((entry) => entry.path === '/v1/FireTV/status')
          .every((entry) => entry.authenticated)
      ).toBe(true);
      const credentialFiles = await readdir(path.join(h.profile, 'provider-credentials'));
      expect(
        credentialFiles.some((name) => name.startsWith('fire-tv-') && name.endsWith('.enc'))
      ).toBe(true);
      for (const name of credentialFiles) {
        expect(
          (await readFile(path.join(h.profile, 'provider-credentials', name))).includes(
            Buffer.from(receiver.token)
          )
        ).toBe(false);
      }
      await h.api('sendText', 'restored credential');
      expect(receiver.text).toBe('restored credential');
      const apple = (await h.api('bootstrap')).devices.find(
        (entry) => entry.platform === 'apple-tv'
      );
      if (!apple) throw new Error('Same-host Apple device was lost');
      const fireRequests = receiver.requests.length;
      await expect(h.api('connect', apple.id)).rejects.toThrow();
      await expect(
        h.api('sendCommand', {
          id: randomUUID(),
          command: 'up',
          issuedAt: Date.now(),
          source: 'button',
        })
      ).rejects.toThrow();
      expect(receiver.requests).toHaveLength(fireRequests);
      expect((await h.api('bootstrap')).deviceState.activeDeviceId).toBeUndefined();
      expect((await h.api('connect', device.id)).status).toBe('connected');
      await h.api('sendText', 'returned from other provider');
      expect(receiver.text).toBe('returned from other provider');
      if (requiresLaunch) {
        // Each explicit pairing/connect intent launches once, including the two failed launches.
        expect(receiver.launches).toHaveLength(receiver.displays + receiver.statuses + 2);
        for (const [index, request] of receiver.requests.entries()) {
          if (request.path === '/v1/FireTV/pin/display' || request.path === '/v1/FireTV/status') {
            expect(receiver.requests[index - 1]?.path).toBe('/apps/FireTVRemote');
          }
        }
        for (const launch of receiver.launches) {
          expect(launch.method).toBe('POST');
          expect(launch.path).toBe('/apps/FireTVRemote');
          expect(launch.body).toBe('');
          expect(launch.headers['content-type']).toBe('text/plain');
          expect(launch.headers.host).toBe(`127.0.0.1:${receiver.dialPort}`);
          for (const header of ['x-api-key', 'x-client-token', 'authorization', 'cookie']) {
            expect(launch.headers[header]).toBeUndefined();
          }
          expect(JSON.stringify(launch)).not.toContain(receiver.token);
        }
      } else {
        expect(receiver.launches).toEqual([]);
      }
      expect(receiver.errors).toEqual([]);
    } finally {
      await info.attach(`fire-${label}-wire-state`, {
        body: JSON.stringify({
          phase: receiver.phase,
          requests: receiver.requests,
          keys: receiver.keys,
          errors: receiver.errors,
        }),
        contentType: 'application/json',
      });
      await receiver.stop();
    }
  });
}

/**
 * Independent AirPlay pairing rejection receiver, not an SRP peer. M2 contains
 * correctly sized salt/public-key fields; M3 receives an authentication error.
 * No proof verification, Companion pairing or pairing success is claimed.
 */
class ApplePinReceiver {
  readonly requests: string[] = [];
  readonly errors: string[] = [];
  phase: 'idle' | 'pin-requested' | 'awaiting-pin' | 'rejected' = 'idle';
  port = 0;
  private server?: Server;

  async start() {
    this.server = createHttpServer((request, response) => {
      void this.receive(request, response).catch((error: unknown) => {
        this.errors.push(String(error));
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
    const listening = once(this.server, 'listening');
    this.server.listen(0, '127.0.0.1');
    await listening;
    const address = this.server.address();
    if (!address || typeof address === 'string')
      throw new Error('AirPlay receiver did not bind TCP');
    this.port = address.port;
  }

  async stop() {
    if (!this.server?.listening) return;
    this.server.closeAllConnections();
    const closed = once(this.server, 'close');
    this.server.close();
    await closed;
  }

  private fields(body: Buffer) {
    const fields = new Map<number, Buffer>();
    for (let offset = 0; offset < body.length;) {
      if (offset + 2 > body.length) throw new Error('Truncated pairing TLV header');
      const type = body[offset++];
      const length = body[offset++];
      if (offset + length > body.length) throw new Error('Truncated pairing TLV value');
      fields.set(
        type,
        Buffer.concat([fields.get(type) ?? Buffer.alloc(0), body.subarray(offset, offset + length)])
      );
      offset += length;
    }
    return fields;
  }

  private async receive(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    this.requests.push(`${request.method} ${request.url}`);
    if (request.method !== 'POST' || request.headers['x-apple-hkp'] !== '3') {
      throw new Error('Expected native AirPlay POST with X-Apple-HKP: 3');
    }
    if (request.url === '/pair-pin-start' && body.length === 0) {
      this.phase = 'pin-requested';
      response.writeHead(200, { 'Content-Length': 0 });
      response.end();
      return;
    }
    if (request.url === '/pair-setup' && this.phase === 'pin-requested') {
      const fields = this.fields(body);
      if (
        fields.size !== 2 ||
        !fields.get(0)?.equals(Buffer.from([0])) ||
        !fields.get(6)?.equals(Buffer.from([1]))
      ) {
        throw new Error('Expected M1 method=0 and state=1');
      }
      const encoded: Buffer[] = [];
      // Independently encode TLV8, fragmenting the 384-byte public key at 255.
      for (const [type, value] of [
        [6, Buffer.from([2])],
        [2, Buffer.alloc(16, 0x11)],
        [3, Buffer.alloc(384, 0x22)],
      ] as const) {
        for (let offset = 0; offset < value.length; offset += 255) {
          const fragment = value.subarray(offset, offset + 255);
          encoded.push(Buffer.from([type, fragment.length]), fragment);
        }
      }
      const payload = Buffer.concat(encoded);
      this.phase = 'awaiting-pin';
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': payload.length,
      });
      response.end(payload);
      return;
    }
    if (request.url === '/pair-setup' && this.phase === 'awaiting-pin') {
      const fields = this.fields(body);
      if (
        fields.size !== 3 ||
        !fields.get(6)?.equals(Buffer.from([3])) ||
        fields.get(3)?.length !== 384 ||
        fields.get(4)?.length !== 64
      ) {
        throw new Error('Expected M3 state=3, 384-byte client public key and 64-byte proof');
      }
      // M4 state4 + authentication error2, encoded without the library codec.
      const payload = Buffer.from([6, 1, 4, 7, 1, 2]);
      this.phase = 'rejected';
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': payload.length,
      });
      response.end(payload);
      return;
    }
    throw new Error('Unexpected AirPlay request or receiver transition');
  }
}

test('MULTI-TV-APPLE-PIN: native PIN start ignores stale encrypted credentials and cancels', async ({
  harness: h,
}, info) => {
  const receiver = new ApplePinReceiver();
  await receiver.start();
  const identifier = `apple-fixture-${randomUUID()}`;
  const advertisement = await advertiseReceiver(
    receiver.port,
    'Loopback Apple PIN receiver',
    'apple-tv',
    identifier
  );
  try {
    const config = JSON.parse(await readFile(h.configPath, 'utf8'));
    config.discoveryPlatforms = [];
    config.nativeDiscovery = { mdnsPort: advertisement.port, ssdpPort: advertisement.port };
    await writeFile(h.configPath, JSON.stringify(config));
    await h.restart();
    const devices = await h.api('saveDevice', {
      name: 'Loopback Apple PIN receiver',
      host: '127.0.0.1',
      adbPort: 5555,
      platform: 'apple-tv',
      providerData: { identifier },
    });
    const device = devices.find((entry) => entry.platform === 'apple-tv');
    if (!device) throw new Error('Apple TV was not saved');
    const directory = path.join(h.profile, 'provider-credentials');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const credential = path.join(
      directory,
      `apple-tv-${createHash('sha256').update(device.id).digest('hex')}.enc`
    );
    const corrupt = Buffer.from('intentionally-invalid-encrypted-credential');
    await writeFile(credential, corrupt, { mode: 0o600 });
    const state = await h.api('startPairing', device.id);
    expect(state.pairing).toMatchObject({ codeLength: 4, inputPattern: '[0-9]' });
    expect(receiver.phase).toBe('awaiting-pin');
    expect(receiver.requests).toEqual(['POST /pair-pin-start', 'POST /pair-setup']);
    expect(await readFile(credential)).toEqual(corrupt);
    expect(
      (await h.api('bootstrap')).devices.find((entry) => entry.id === device.id)?.isPaired
    ).not.toBe(true);
    await h.api('disconnect');
    expect((await h.api('bootstrap')).deviceState.pairing).toBeUndefined();
    await expect(
      h.api('pair', { deviceId: device.id, host: device.host, code: '1234' })
    ).rejects.toThrow();
    expect(receiver.requests).toHaveLength(2);
    await h.api('startPairing', device.id);
    await expect(
      h.api('pair', { deviceId: device.id, host: device.host, code: '1234' })
    ).rejects.toThrow(
      /Apple TV airplay pairing failed \(bad-pin\): pairing failed; restart with \/pair <id> and enter the PIN shown on screen/
    );
    expect(receiver.phase).toBe('rejected');
    expect(receiver.requests).toHaveLength(5);
    expect((await h.api('bootstrap')).deviceState.message).toContain(
      'airplay pairing failed (bad-pin)'
    );
    expect(
      (await h.api('bootstrap')).devices.find((entry) => entry.id === device.id)?.isPaired
    ).not.toBe(true);
    expect(await readFile(credential)).toEqual(corrupt);
    expect(await readdir(directory)).toHaveLength(1);
    expect((await h.api('startPairing', device.id)).pairing?.codeLength).toBe(4);
    expect(receiver.requests).toHaveLength(7);
    await h.api('disconnect');
    expect(receiver.errors).toEqual([]);
    expect(advertisement.errors).toEqual([]);
  } finally {
    await info.attach('apple-pin-start-wire-state', {
      body: JSON.stringify({
        phase: receiver.phase,
        requests: receiver.requests,
        errors: receiver.errors,
        boundary:
          'Initial AirPlay M1/M2 and explicit M4 rejection of M3; no SRP proof verification, Companion handshake or authenticated pairing completion.',
      }),
      contentType: 'application/json',
    });
    await advertisement.stop();
    await receiver.stop();
  }
});
