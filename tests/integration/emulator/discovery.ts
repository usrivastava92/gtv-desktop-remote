import { createSocket } from 'node:dgram';
import { once } from 'node:events';

import type { DiscoveryOptions, DiscoveryRecord } from './tv-emulator';
export interface DiscoveryResponder {
  port: number;
  set(records: DiscoveryRecord[], options: DiscoveryOptions): void;
  close(): Promise<void>;
}

// Independent test-only DNS encoder, not a production discovery implementation.
function dnsName(labels: string[]): Buffer {
  return Buffer.concat([
    ...labels.map((label) => {
      const bytes = Buffer.from(label);
      return Buffer.concat([Buffer.from([bytes.length]), bytes]);
    }),
    Buffer.from([0]),
  ]);
}
function record(labels: string[], type: number, data: Buffer): Buffer {
  const header = Buffer.alloc(10);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(1, 2);
  header.writeUInt32BE(120, 4);
  header.writeUInt16BE(data.length, 8);
  return Buffer.concat([dnsName(labels), header, data]);
}

export async function createDiscoveryResponder(): Promise<DiscoveryResponder> {
  let records: DiscoveryRecord[] = [];
  let options: DiscoveryOptions = {};
  const socket = createSocket('udp4');
  socket.on('message', (query, source) => {
    if (query.length < 12 || query.readUInt16BE(2) & 0x8000) return;
    if (options.available === false || options.error) return;
    if (options.malformed) {
      socket.send(Buffer.from('malformed DNS'), source.port, source.address);
      return;
    }
    const answers: Buffer[] = [];
    for (const service of records) {
      if (service.malformed) continue;
      const labels = `${service.service ?? '_androidtvremote2._tcp'}.local`.split('.');
      if (!query.includes(dnsName(labels))) continue;
      const instance = [service.name, ...labels];
      const hostname = (service.hostName ?? 'synthetic-tv.local').replace(/\.$/, '').split('.');
      const srv = Buffer.alloc(6);
      srv.writeUInt16BE(service.port ?? 6466, 4);
      const txt = Object.entries(service.txt ?? {}).map(([key, value]) => {
        const bytes = Buffer.from(`${key}=${value}`);
        return Buffer.concat([Buffer.from([bytes.length]), bytes]);
      });
      for (let copy = 0; copy < (service.duplicate ?? 1); copy++) {
        answers.push(
          record(labels, 12, dnsName(instance)),
          record(instance, 33, Buffer.concat([srv, dnsName(hostname)])),
          record(instance, 16, Buffer.concat(txt)),
          record(hostname, 1, Buffer.from((service.host ?? '127.0.0.1').split('.').map(Number)))
        );
      }
    }
    if (!answers.length) return;
    const header = Buffer.alloc(12);
    header.writeUInt16BE(0x8400, 2);
    header.writeUInt16BE(answers.length, 6);
    socket.send(Buffer.concat([header, ...answers]), source.port, source.address);
  });
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  if (typeof address === 'string') throw new Error('Expected UDP endpoint');
  return {
    port: address.port,
    set(nextRecords: DiscoveryRecord[], nextOptions: DiscoveryOptions) {
      records = nextRecords;
      options = nextOptions;
    },
    async close() {
      const closed = once(socket, 'close');
      socket.close();
      await closed;
    },
  };
}
