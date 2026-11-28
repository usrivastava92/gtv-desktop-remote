import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';

import { Bonjour, type Browser, type Service } from 'bonjour-service';

import type { DiscoveredDevice } from '../../shared/types';
import { record } from '../capture';
import { assertLoopbackHost, integrationEnvironment } from '../integrationEnvironment';

interface ResolvedService {
  instanceName: string;
  hostName?: string;
  host?: string;
  port?: number;
  txt: Record<string, string>;
}

function buildDiscoveredId(host: string, name: string): string {
  return createHash('sha1').update(`${host}:${name}`).digest('hex').slice(0, 12);
}

function buildDeviceFingerprint(name: string, model?: string): string | undefined {
  const normalizedName = name.trim().toLowerCase();
  const normalizedModel = model?.trim().toLowerCase();
  if (!normalizedName || !normalizedModel) {
    return undefined;
  }
  return `${normalizedName}::${normalizedModel}`;
}

const serviceTypes = [
  'androidtvremote2',
  'googlecast',
  'adb-tls-connect',
  'adb-tls-pairing',
] as const;

/** One bounded IPv4 browse; stop every browser and socket on timeout, error, or cancellation. */
async function collectServices(signal?: AbortSignal): Promise<ResolvedService[][]> {
  if (signal?.aborted) return serviceTypes.map(() => []);
  // Integration uses the same collector and DNS wire format, never production multicast.
  const socket = integrationEnvironment ? createSocket('udp4') : undefined;
  if (socket) {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, '127.0.0.1', () => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
  }
  let resolve!: (services: ResolvedService[][]) => void;
  const promise = new Promise<ResolvedService[][]>((done) => {
    resolve = done;
  });
  const services: Map<string, ResolvedService>[] = [];
  const browsers: Browser[] = [];
  let bonjour: Bonjour | undefined;
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', finish);
    for (const browser of browsers) browser.stop();
    if (bonjour) bonjour.destroy();
    else socket?.close();
    resolve(services.map((entries) => [...entries.values()]));
  };
  const timer = setTimeout(finish, 3000);
  signal?.addEventListener('abort', finish, { once: true });
  if (signal?.aborted) {
    finish();
    return promise;
  }
  try {
    const options = integrationEnvironment
      ? {
          socket,
          bind: false,
          multicast: false,
          ip: '127.0.0.1',
          port: integrationEnvironment.nativeDiscovery?.mdnsPort,
        }
      : { disableIPv6: true };
    if (integrationEnvironment && !integrationEnvironment.nativeDiscovery?.mdnsPort)
      throw new Error('Missing isolated mDNS endpoint');
    const collector = new Bonjour(options, finish);
    bonjour = collector;
    serviceTypes.forEach((type) => {
      const entries = new Map<string, ResolvedService>();
      services.push(entries);
      const accept = (service: Service) => {
        const host = service.addresses?.find(isIPv4);
        if (!host) return;
        if (integrationEnvironment) assertLoopbackHost(host);
        const suffix = `._${type}._tcp.local`;
        const fqdn = service.fqdn.replace(/\.$/, '');
        // fqdn retains dots and literal punctuation in the instance label.
        const instanceName = fqdn.toLowerCase().endsWith(suffix)
          ? fqdn.slice(0, -suffix.length)
          : service.name;
        const txt: Record<string, string> = {};
        const rawTxt: unknown = service.txt;
        if (rawTxt && typeof rawTxt === 'object') {
          for (const key of Object.keys(rawTxt)) {
            const value: unknown = Reflect.get(rawTxt, key);
            if (typeof value === 'string') txt[key] = value;
            else if (Buffer.isBuffer(value)) txt[key] = value.toString('utf8');
          }
        }
        entries.set(fqdn.toLowerCase(), {
          instanceName,
          host,
          hostName: `${service.host.replace(/\.$/, '')}.`,
          port: service.port,
          txt,
        });
      };
      const browser = collector.find({ type, protocol: 'tcp' }, accept);
      browser.on('txt-update', accept);
      browser.on('srv-update', accept);
      browser.on('down', (service: Service) =>
        entries.delete(service.fqdn.replace(/\.$/, '').toLowerCase())
      );
      browsers.push(browser);
    });
  } catch {
    finish();
  }
  return promise;
}

export async function discoverGoogleTvDevices(signal?: AbortSignal): Promise<DiscoveredDevice[]> {
  const [remoteServices = [], castServices = [], adbConnectServices = [], adbPairServices = []] =
    await collectServices(signal);
  const remoteByHost = new Map<string, ResolvedService>();
  const connectByHost = new Map<string, ResolvedService>();
  const pairingByHost = new Map<string, ResolvedService>();
  for (const service of remoteServices) {
    if (service.host) remoteByHost.set(service.host, service);
  }

  for (const service of adbConnectServices) {
    if (service.host) {
      connectByHost.set(service.host, service);
    }
  }

  for (const service of adbPairServices) {
    if (service.host) {
      pairingByHost.set(service.host, service);
    }
  }

  const devices = new Map<string, DiscoveredDevice>();

  for (const service of remoteServices) {
    if (!service.host) {
      continue;
    }

    const name = service.instanceName;
    devices.set(service.host, {
      id: buildDiscoveredId(service.host, name),
      name,
      host: service.host,
      networkHostName: service.hostName,
      remotePort: service.port,
      pairingPort: integrationEnvironment?.pairingPort ?? 6467,
      macAddress: service.txt.bt,
      deviceFingerprint: buildDeviceFingerprint(name),
      source: 'androidtvremote',
    });
  }

  for (const service of castServices) {
    if (!service.host) {
      continue;
    }

    const existing = devices.get(service.host);
    const remoteService = remoteByHost.get(service.host);
    const connectService = connectByHost.get(service.host);
    const pairService = pairingByHost.get(service.host);
    const name = service.txt.fn || service.instanceName;

    devices.set(service.host, {
      id: existing?.id ?? buildDiscoveredId(service.host, name),
      name: existing?.name ?? name,
      host: service.host,
      networkHostName: existing?.networkHostName ?? service.hostName ?? remoteService?.hostName,
      remotePort: existing?.remotePort ?? remoteService?.port,
      adbPort: connectService?.port,
      pairingPort: existing?.pairingPort ?? pairService?.port,
      macAddress: existing?.macAddress ?? remoteService?.txt.bt,
      castDeviceId: service.txt.id || existing?.castDeviceId,
      model: service.txt.md || existing?.model,
      deviceFingerprint:
        existing?.deviceFingerprint ??
        buildDeviceFingerprint(existing?.name ?? name, service.txt.md),
      source: existing?.source ?? (connectService || pairService ? 'adb' : 'googlecast'),
    });
  }

  const result = [...devices.values()].sort((left, right) => left.name.localeCompare(right.name));
  record({
    layer: 'discovery',
    direction: 'rx',
    event: 'discoverGoogleTvDevices',
    data: result.map((d) => ({
      id: d.id,
      name: d.name,
      host: d.host,
      source: d.source,
      macAddress: d.macAddress,
    })),
    meta: { count: result.length },
  });
  return result;
}
