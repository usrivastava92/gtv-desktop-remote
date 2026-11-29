import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import path from 'node:path';

const repository = path.resolve(__dirname, '../../..');

/**
 * Independent receiver model for @librecontrol/fire-tv 1.1.1's published native
 * HTTP protocol (dist/FireTvDevice.js and dist/transport/http.js). No app or
 * library methods are replaced. This is not a claim of physical Fire OS parity:
 * Native discovery uses independently encoded loopback DNS replies. TLS trust
 * provisioning and voice are outside this model.
 */
export const DIAL_SERVICE = 'urn:dial-multiscreen-org:service:dial:1';

export class FireReceiver {
  readonly token = `local-receiver-${randomUUID()}`;
  readonly pin = '4826';
  readonly errors: string[] = [];
  readonly requests: Array<{ method: string; path: string; authenticated: boolean }> = [];
  readonly launches: Array<{
    method: string;
    path: string;
    headers: IncomingMessage['headers'];
    body: string;
  }> = [];
  readonly keys: string[] = [];
  phase: 'idle' | 'pin-displayed' | 'paired' = 'idle';
  displays = 0;
  rejectedPins = 0;
  statuses = 0;
  statusCode = 200;
  private statusGate?: Promise<void>;
  private releaseStatus?: () => void;
  text = '';
  keyboardVisible = true;
  held?: string;
  port = 0;
  dialPort = 0;
  active = true;
  launchStatus = 201;
  nativeStarts = 0;
  private startupTimer?: NodeJS.Timeout;
  private dialServer?: Server;
  private server?: Server;

  // A receiver-side barrier, not a timer or replacement app/provider handler.
  deferStatus(): () => void {
    if (this.statusGate) throw new Error('Status response is already held');
    const { promise, resolve } = Promise.withResolvers<void>();
    this.statusGate = promise;
    this.releaseStatus = resolve;
    return () => {
      this.releaseStatus?.();
      this.releaseStatus = undefined;
      this.statusGate = undefined;
    };
  }

  async start(protocol: 'http' | 'https') {
    const receive = (request: IncomingMessage, response: ServerResponse) => {
      void this.receive(request, response).catch((error: unknown) => {
        this.errors.push(String(error));
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    };
    this.server =
      protocol === 'http'
        ? createHttpServer(receive)
        : createHttpsServer(
            {
              // The checked-in certificate/key pair is used only by this local TLS receiver.
              cert: await readFile(
                path.join(repository, 'tests/integration/fixtures/protocol/client-certificate.pem')
              ),
              key: await readFile(
                path.join(repository, 'tests/integration/fixtures/protocol/client-key.pem')
              ),
            },
            receive
          );
    const listening = once(this.server, 'listening');
    this.server.listen(0, '127.0.0.1');
    await listening;
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Receiver did not bind TCP');
    this.port = address.port;
    this.dialServer = createHttpServer((request, response) => {
      void this.receiveLaunch(request, response).catch((error: unknown) => {
        this.errors.push(String(error));
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
    const dialListening = once(this.dialServer, 'listening');
    this.dialServer.listen(0, '127.0.0.1');
    await dialListening;
    const dialAddress = this.dialServer.address();
    if (!dialAddress || typeof dialAddress === 'string') throw new Error('DIAL did not bind TCP');
    this.dialPort = dialAddress.port;
  }

  async pauseNative() {
    if (!this.server?.listening) throw new Error('Native receiver is not listening');
    this.active = false;
    this.server.closeAllConnections();
    const closed = once(this.server, 'close');
    this.server.close();
    await closed;
  }

  async stop() {
    clearTimeout(this.startupTimer);
    for (const server of [this.server, this.dialServer]) {
      if (!server?.listening) continue;
      server.closeAllConnections();
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }

  private async receiveLaunch(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const launch = {
      method: request.method ?? '',
      path: request.url ?? '',
      headers: request.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    this.launches.push(launch);
    this.requests.push({ method: launch.method, path: launch.path, authenticated: false });
    if (launch.method !== 'POST' || launch.path !== '/apps/FireTVRemote') {
      this.errors.push('Unexpected DIAL request');
      response.writeHead(404);
    } else {
      if (this.launchStatus === 201) this.active = true;
      response.writeHead(this.launchStatus, { Location: '/apps/FireTVRemote/run' });
    }
    response.end();
    if (this.launchStatus === 201 && !this.server?.listening && !this.startupTimer) {
      // The DIAL response is already complete, but native TCP still refuses connections.
      this.startupTimer = setTimeout(() => {
        this.startupTimer = undefined;
        this.server?.listen(this.port, '127.0.0.1', () => {
          this.nativeStarts++;
        });
      }, 200);
    }
  }

  private async receive(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body: Record<string, unknown> = raw ? JSON.parse(raw) : {};
    const url = new URL(request.url ?? '/', 'http://receiver.invalid');
    const authenticated = request.headers['x-client-token'] === this.token;
    this.requests.push({
      method: request.method ?? '',
      path: url.pathname + url.search,
      authenticated,
    });
    const reply = (status: number, value: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (!this.active) {
      reply(503, {});
      return;
    }
    if (request.headers['x-api-key'] !== '0987654321') {
      this.errors.push('Missing native API key');
      reply(403, {});
      return;
    }
    if (url.pathname === '/v1/FireTV/pin/display' && request.method === 'POST') {
      if (typeof body.friendlyName !== 'string' || !body.friendlyName) {
        this.errors.push('PIN display missing friendlyName');
        reply(400, {});
        return;
      }
      this.phase = 'pin-displayed';
      this.displays++;
      reply(200, { description: 'OK' });
      return;
    }
    if (url.pathname === '/v1/FireTV/pin/verify' && request.method === 'POST') {
      if (this.phase !== 'pin-displayed') {
        this.errors.push('PIN verified without display');
        reply(409, {});
      } else if (body.pin !== this.pin) {
        this.rejectedPins++;
        reply(200, { description: '' });
      } else {
        this.phase = 'paired';
        reply(200, { description: this.token });
      }
      return;
    }
    if (!authenticated || this.phase !== 'paired') {
      reply(401, {});
      return;
    }
    if (url.pathname === '/v1/FireTV/status' && request.method === 'GET') {
      this.statuses++;
      await this.statusGate;
      reply(this.statusCode, {
        osVersion: 'local-model',
        platformType: 'fireTV',
        turnstileVersion: '1',
      });
      return;
    }
    if (url.pathname === '/v1/FireTV/keyboard') {
      if (request.method === 'GET') {
        reply(200, {
          state: this.keyboardVisible ? 'visible' : 'hidden',
          mode: 'text',
          text: this.text,
        });
        return;
      }
      if (request.method === 'POST' && this.keyboardVisible && typeof body.text === 'string') {
        this.text = body.text;
        reply(200, {});
        return;
      }
    }
    if (url.pathname === '/v1/FireTV' && request.method === 'POST') {
      const action = url.searchParams.get('action') ?? '';
      if (['dpad_up', 'dpad_down', 'dpad_left', 'dpad_right', 'select'].includes(action)) {
        if (body.keyActionType === 'keyDown' && this.held === undefined) {
          this.held = action;
          reply(200, {});
          return;
        }
        if (body.keyActionType === 'keyUp' && this.held === action) {
          this.held = undefined;
          this.keys.push(action);
          reply(200, {});
          return;
        }
      } else if (['home', 'back', 'power'].includes(action) && raw === '') {
        this.keys.push(action);
        reply(200, {});
        return;
      }
    }
    if (
      url.pathname === '/v1/media' &&
      url.search === '?action=play' &&
      request.method === 'POST' &&
      raw === ''
    ) {
      this.keys.push('play');
      reply(200, {});
      return;
    }
    this.errors.push(`Unexpected receiver request ${request.method} ${url.pathname}${url.search}`);
    reply(400, {});
  }
}
