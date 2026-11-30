import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  getDiffieHellman,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from 'node:crypto';
import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer as httpServer, type Server as HttpServer } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';

// Test-only peer: no imports from the Apple library, application, or production codecs.
const hash = (...data: Buffer[]) => createHash('sha512').update(Buffer.concat(data)).digest();
const integer = (data: Buffer) => BigInt(`0x${data.toString('hex') || '0'}`);
const prime = getDiffieHellman('modp15').getPrime();
const N = integer(prime);
const pad = (n: bigint) => Buffer.from(n.toString(16).padStart(768, '0'), 'hex');
function power(base: bigint, exponent: bigint) {
  let value = 1n;
  for (base %= N; exponent; exponent >>= 1n, base = (base * base) % N)
    if (exponent & 1n) value = (value * base) % N;
  return value;
}
const derive = (secret: Buffer, salt: string, info: string) =>
  Buffer.from(hkdfSync('sha512', secret, salt, info, 32));
function nonce(value: string | bigint) {
  const result = Buffer.alloc(12);
  if (typeof value === 'string') result.write(value, 4, 'ascii');
  else result.writeBigUInt64LE(value);
  return result;
}
export function authenticate(key: Buffer, iv: Buffer, body: Buffer, aad: Buffer = Buffer.alloc(0)) {
  const cipher = createCipheriv('chacha20-poly1305', key, iv, { authTagLength: 16 });
  cipher.setAAD(aad, { plaintextLength: body.length });
  return Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()]);
}
export function decrypt(key: Buffer, iv: Buffer, body: Buffer, aad: Buffer = Buffer.alloc(0)) {
  if (body.length < 16) throw new Error('Truncated authentication tag');
  const cipher = createDecipheriv('chacha20-poly1305', key, iv, { authTagLength: 16 });
  cipher.setAAD(aad, { plaintextLength: body.length - 16 });
  cipher.setAuthTag(body.subarray(-16));
  return Buffer.concat([cipher.update(body.subarray(0, -16)), cipher.final()]);
}
function tlv(fields: Record<number, Buffer | number>) {
  const parts: Buffer[] = [];
  for (const [tag, value] of Object.entries(fields)) {
    const bytes = typeof value === 'number' ? Buffer.from([value]) : value;
    for (let i = 0; i < bytes.length; i += 255) {
      const chunk = bytes.subarray(i, i + 255);
      parts.push(Buffer.from([Number(tag), chunk.length]), chunk);
    }
  }
  return Buffer.concat(parts);
}
function fields(bytes: Buffer) {
  const result = new Map<number, Buffer>();
  for (let i = 0; i < bytes.length;) {
    const tag = bytes.readUInt8(i++);
    const size = bytes.readUInt8(i++);
    if (size === undefined || i + size > bytes.length) throw new Error('Invalid TLV');
    result.set(
      tag,
      Buffer.concat([result.get(tag) ?? Buffer.alloc(0), bytes.subarray(i, i + size)])
    );
    i += size;
  }
  return (tag: number) => {
    const value = result.get(tag);
    if (!value) throw new Error(`Missing TLV ${tag}`);
    return value;
  };
}
const publicBytes = (key: KeyObject) => key.export({ format: 'der', type: 'spki' }).subarray(-32);
function publicKey(kind: 'ed25519' | 'x25519', data: Buffer) {
  return createPublicKey({
    key: Buffer.concat([
      Buffer.from(
        kind === 'ed25519' ? '302a300506032b6570032100' : '302a300506032b656e032100',
        'hex'
      ),
      data,
    ]),
    format: 'der',
    type: 'spki',
  });
}

/** HAP SRP server, RFC 5054 group 3072 / SHA-512, not a client-proof echo. */
export class SrpServer {
  readonly salt: Buffer;
  readonly publicKey: Buffer;
  private readonly b: bigint;
  private readonly verifier: bigint;
  constructor(pin: string, salt: Buffer = randomBytes(16), secret: Buffer = randomBytes(32)) {
    this.salt = salt;
    this.b = integer(secret);
    this.verifier = power(5n, integer(hash(salt, hash(Buffer.from(`Pair-Setup:${pin}`)))));
    this.publicKey = pad((integer(hash(prime, pad(5n))) * this.verifier + power(5n, this.b)) % N);
  }
  finish(A: Buffer, proof: Buffer) {
    if (A.length !== 384 || integer(A) <= 0n || integer(A) >= N) throw new Error('Invalid SRP A');
    const u = integer(hash(A, this.publicKey));
    if (!u) throw new Error('Invalid SRP u');
    const key = hash(pad(power((integer(A) * power(this.verifier, u)) % N, this.b)));
    const xor = hash(prime);
    const hg = hash(Buffer.from([5]));
    for (let i = 0; i < xor.length; i++) xor.writeUInt8(xor.readUInt8(i) ^ hg.readUInt8(i), i);
    const expected = hash(xor, hash(Buffer.from('Pair-Setup')), this.salt, A, this.publicKey, key);
    if (proof.length !== 64 || !timingSafeEqual(proof, expected))
      throw new Error('Wrong PIN proof');
    return { key, proof: hash(A, expected, key) };
  }
}

// OPACK encoder deliberately emits literals only. Decoder independently supports
// the client's scalar reference table, including references after nested values.
type Dict = Record<string, unknown>;
function dictionary(value: unknown): Dict {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Buffer.isBuffer(value))
    throw new Error('Expected wire dictionary');
  return value as Dict;
}
function bytes(value: unknown): Buffer {
  if (!Buffer.isBuffer(value)) throw new Error('Expected wire bytes');
  return value;
}
function pack(value: unknown): Buffer {
  if (value === null) return Buffer.from([4]);
  if (typeof value === 'boolean') return Buffer.from([value ? 1 : 2]);
  if (typeof value === 'number') {
    if (value >= 0 && value < 40 && Number.isInteger(value)) return Buffer.from([value + 8]);
    const b = Buffer.alloc(9);
    b[0] = 0x33;
    b.writeBigUInt64LE(BigInt(value), 1);
    return b;
  }
  if (typeof value === 'string' || Buffer.isBuffer(value)) {
    const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const base = Buffer.isBuffer(value) ? 0x70 : 0x40;
    if (b.length <= 32) return Buffer.concat([Buffer.from([base + b.length]), b]);
    const h = Buffer.alloc(3);
    h[0] = Buffer.isBuffer(value) ? 0x92 : 0x62;
    h.writeUInt16LE(b.length, 1);
    return Buffer.concat([h, b]);
  }
  if (!value || typeof value !== 'object') throw new Error('Unsupported OPACK value');
  const array = Array.isArray(value);
  const entries: unknown[] = array ? value : Object.entries(value);
  return Buffer.concat([
    Buffer.from([(array ? 0xd0 : 0xe0) + Math.min(15, entries.length)]),
    ...entries.flatMap((entry) => {
      if (array) return [pack(entry)];
      if (!Array.isArray(entry)) throw new Error('Invalid dictionary entry');
      return [pack(entry[0]), pack(entry[1])];
    }),
    ...(entries.length >= 15 ? [Buffer.from([3])] : []),
  ]);
}
function unpack(bytes: Buffer): unknown {
  let at = 0;
  const refs: unknown[] = [];
  const take = (n: number) => {
    if (at + n > bytes.length) throw new Error('Truncated OPACK');
    const b = bytes.subarray(at, at + n);
    at += n;
    return b;
  };
  const uint = (n: number) =>
    n === 8 ? Number(take(n).readBigUInt64LE()) : take(n).readUIntLE(0, n);
  function next(): unknown {
    const tag = take(1).readUInt8(0);
    if (tag === 1 || tag === 2) return tag === 1;
    if (tag === 4) return null;
    if (tag >= 8 && tag <= 47) return tag - 8;
    if (tag >= 0xa0 && tag <= 0xc4) {
      const i = tag <= 0xc0 ? tag - 0xa0 : uint(tag - 0xc0);
      if (i >= refs.length) throw new Error('Invalid OPACK reference');
      return refs[i];
    }
    if (tag >= 0xd0) {
      const array = tag < 0xe0;
      const count = tag & 15;
      const items: unknown[] = [];
      const entries: Dict = {};
      for (let i = 0; count === 15 || i < count; i++) {
        if (count === 15 && bytes.readUInt8(at) === 3) {
          at++;
          break;
        }
        const key = next();
        if (array) items.push(key);
        else {
          if (typeof key !== 'string') throw new Error('Invalid OPACK key');
          entries[key] = next();
        }
      }
      return array ? items : entries;
    }
    let value: unknown;
    if (tag >= 0x30 && tag <= 0x33) value = uint(2 ** (tag - 0x30));
    else if (tag === 0x35) value = take(4).readFloatLE();
    else if (tag === 0x36) value = take(8).readDoubleLE();
    else if (tag >= 0x40 && tag <= 0x64)
      value = take(tag <= 0x60 ? tag - 0x40 : uint(tag - 0x60)).toString();
    else if (tag >= 0x70 && tag <= 0x94)
      value = Buffer.from(take(tag <= 0x90 ? tag - 0x70 : uint(2 ** (tag - 0x91))));
    else throw new Error(`Unsupported OPACK ${tag}`);
    if (tag !== 0x40 && tag !== 0x70) refs.push(value);
    return value;
  }
  const result = next();
  if (at !== bytes.length) throw new Error('Trailing OPACK');
  return result;
}

// Minimal independent binary plist object-table implementation for RTI archives.
class Uid {
  constructor(readonly index: number) {}
}
function plist(value: unknown): Buffer {
  const objects: Buffer[] = [];
  function add(v: unknown): number {
    const index = objects.length;
    objects.push(Buffer.alloc(0));
    const header = (kind: number, n: number) =>
      n < 15 ? Buffer.from([kind | n]) : Buffer.from([kind | 15, 0x10, n]);
    if (v instanceof Uid) objects[index] = Buffer.from([0x80, v.index]);
    else if (Buffer.isBuffer(v)) objects[index] = Buffer.concat([header(0x40, v.length), v]);
    else if (typeof v === 'string') {
      const b = Buffer.from(v, 'utf16le').swap16();
      objects[index] = Buffer.concat([header(0x60, v.length), b]);
    } else if (Array.isArray(v))
      objects[index] = Buffer.concat([header(0xa0, v.length), Buffer.from(v.map(add))]);
    else {
      if (!v || typeof v !== 'object') throw new Error('Unsupported plist value');
      const entries = Object.entries(v);
      objects[index] = Buffer.concat([
        header(0xd0, entries.length),
        Buffer.from(entries.map(([k]) => add(k))),
        Buffer.from(entries.map(([, item]) => add(item))),
      ]);
    }
    return index;
  }
  add(value);
  let offset = 8;
  const positions = objects.map((b) => {
    const p = offset;
    offset += b.length;
    return p;
  });
  const table = Buffer.alloc(positions.length * 2);
  positions.forEach((p, i) => table.writeUInt16BE(p, i * 2));
  const trailer = Buffer.alloc(32);
  trailer[6] = 2;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(BigInt(offset), 24);
  return Buffer.concat([Buffer.from('bplist00'), ...objects, table, trailer]);
}
function readPlist(bytes: Buffer): unknown {
  if (bytes.subarray(0, 8).toString() !== 'bplist00') throw new Error('Invalid RTI plist');
  const trailer = bytes.length - 32;
  const os = bytes.readUInt8(trailer + 6);
  const rs = bytes.readUInt8(trailer + 7);
  const table = Number(bytes.readBigUInt64BE(trailer + 24));
  function object(index: number): unknown {
    let p = bytes.readUIntBE(table + index * os, os);
    const tag = bytes.readUInt8(p++);
    const kind = tag >> 4;
    let n = tag & 15;
    if (n === 15) {
      const width = 2 ** (bytes.readUInt8(p++) & 15);
      n = bytes.readUIntBE(p, width);
      p += width;
    }
    if (kind === 8) return new Uid(bytes.readUIntBE(p, n + 1));
    if (kind === 1) return bytes.readUIntBE(p, 2 ** n);
    if (kind === 4) return bytes.subarray(p, p + n);
    if (kind === 5) return bytes.subarray(p, p + n).toString('ascii');
    if (kind === 6)
      return Buffer.from(bytes.subarray(p, p + 2 * n))
        .swap16()
        .toString('utf16le');
    if (kind === 0xa)
      return Array.from({ length: n }, (_, i) => object(bytes.readUIntBE(p + i * rs, rs)));
    if (kind === 0xd)
      return Object.fromEntries(
        Array.from({ length: n }, (_, i) => {
          const key = object(bytes.readUIntBE(p + i * rs, rs));
          if (typeof key !== 'string') throw new Error('Invalid plist key');
          return [key, object(bytes.readUIntBE(p + (n + i) * rs, rs))];
        })
      );
    throw new Error('Unsupported RTI plist object');
  }
  return object(Number(bytes.readBigUInt64BE(trailer + 16)));
}

interface PairState {
  srp?: SrpServer;
  key?: Buffer;
  step: number;
}
export class AppleTvReceiver {
  readonly airplayPin = '1234';
  readonly companionPin = '5678';
  readonly keys: string[] = [];
  readonly hid: { code: number; state: number }[] = [];
  readonly errors: string[] = [];
  readonly pairingCounts = { airplay: 0, companion: 0 };
  rejectedPins = 0;
  authenticatedSessions = 0;
  text = '';
  mdnsPort = 0;
  airplayPort = 0;
  companionPort = 0;
  private http?: HttpServer;
  private tcp?: Server;
  private udp?: UdpSocket;
  private readonly sockets = new Set<Socket>();
  private readonly identity = generateKeyPairSync('ed25519');
  private readonly controllers = new Map<string, Buffer>();
  private readonly uuid = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  fault?: 'tamper' | 'replay' | 'counter';
  constructor(
    readonly name = `Apple ${randomUUID().slice(0, 8)}`,
    readonly identifier = randomUUID()
  ) {}
  get activeConnections() {
    return this.sockets.size;
  }
  private setup(payload: Buffer, state: PairState, protocol: 'airplay' | 'companion') {
    const f = fields(payload);
    const step = f(6)[0];
    if (step === 1 && state.step === 0) {
      state.srp = new SrpServer(protocol === 'airplay' ? this.airplayPin : this.companionPin);
      state.step = 3;
      this.pairingCounts[protocol]++;
      return tlv({ 6: 2, 2: state.srp.salt, 3: state.srp.publicKey });
    }
    if (step === 3 && state.step === 3 && state.srp) {
      try {
        const result = state.srp.finish(f(3), f(4));
        state.key = result.key;
        state.step = 5;
        return tlv({ 6: 4, 4: result.proof });
      } catch {
        this.rejectedPins++;
        state.step = -1;
        return tlv({ 6: 4, 7: 2 });
      }
    }
    if (step === 5 && state.step === 5 && state.key) {
      const key = derive(state.key, 'Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info');
      const controller = fields(decrypt(key, nonce('PS-Msg05'), f(5)));
      const id = controller(1);
      const pub = controller(3);
      if (
        !verify(
          null,
          Buffer.concat([
            derive(state.key, 'Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info'),
            id,
            pub,
          ]),
          publicKey('ed25519', pub),
          controller(10)
        )
      )
        throw new Error('Invalid controller signature');
      this.controllers.set(id.toString('hex'), pub);
      state.step = 0;
      const accessory = Buffer.from(this.identifier);
      const pk = publicBytes(this.identity.publicKey);
      const signature = sign(
        null,
        Buffer.concat([
          derive(state.key, 'Pair-Setup-Accessory-Sign-Salt', 'Pair-Setup-Accessory-Sign-Info'),
          accessory,
          pk,
        ]),
        this.identity.privateKey
      );
      return tlv({
        6: 6,
        5: authenticate(key, nonce('PS-Msg06'), tlv({ 1: accessory, 3: pk, 10: signature })),
      });
    }
    throw new Error('Out-of-order pair setup');
  }
  async start() {
    const states = new WeakMap<Socket, PairState>();
    this.http = httpServer((req, res) => {
      void (async () => {
        if (req.method !== 'POST' || req.headers['x-apple-hkp'] !== '3')
          throw new Error('Invalid AirPlay request');
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        if (req.url === '/pair-pin-start') {
          states.set(req.socket, { step: 0 });
          res.end();
          return;
        }
        if (req.url !== '/pair-setup') throw new Error('Unexpected AirPlay path');
        const state = states.get(req.socket);
        if (!state) throw new Error('Missing AirPlay session');
        res.end(this.setup(Buffer.concat(chunks), state, 'airplay'));
      })().catch((error) => {
        this.errors.push(String(error));
        res.writeHead(400);
        res.end();
      });
    });
    this.http.on('connection', (socket) => this.track(socket));
    this.http.listen(0, '127.0.0.1');
    await once(this.http, 'listening');
    const airplayAddress = this.http.address();
    if (!airplayAddress || typeof airplayAddress === 'string')
      throw new Error('AirPlay did not bind TCP');
    this.airplayPort = airplayAddress.port;
    this.tcp = createServer((socket) => {
      this.track(socket);
      this.companion(socket);
    });
    this.tcp.listen(0, '127.0.0.1');
    await once(this.tcp, 'listening');
    const companionAddress = this.tcp.address();
    if (!companionAddress || typeof companionAddress === 'string')
      throw new Error('Companion did not bind TCP');
    this.companionPort = companionAddress.port;
    await this.advertise();
  }
  private track(socket: Socket) {
    this.sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => this.sockets.delete(socket));
  }
  private companion(socket: Socket) {
    let buffer: Buffer = Buffer.alloc(0);
    const setup: PairState = { step: 0 };
    let ephemeral: { privateKey: KeyObject; publicKey: KeyObject } | undefined;
    let peer: Buffer | undefined;
    let shared: Buffer | undefined;
    let incoming: Buffer | undefined;
    let outgoing: Buffer | undefined;
    let readCounter = 0n;
    let writeCounter = 0n;
    let last: Buffer | undefined;
    let session = 0;
    let held: number | undefined;
    const send = (type: number, content: Dict) => {
      let payload = pack(content);
      const header = Buffer.alloc(4);
      header.writeUInt8(type, 0);
      header.writeUIntBE(payload.length + (outgoing ? 16 : 0), 1, 3);
      if (outgoing) payload = authenticate(outgoing, nonce(writeCounter++), payload, header);
      let frame: Buffer = Buffer.concat([header, payload]);
      if (outgoing && this.fault) {
        const fault = this.fault;
        this.fault = undefined;
        if (fault === 'tamper')
          frame.writeUInt8(frame.readUInt8(frame.length - 1) ^ 1, frame.length - 1);
        if (fault === 'counter')
          frame = Buffer.concat([
            header,
            authenticate(outgoing, nonce(writeCounter + 3n), pack(content), header),
          ]);
        if (fault === 'replay' && last) frame = last;
      }
      last = frame;
      socket.write(frame);
    };
    socket.on('data', (chunk) => {
      try {
        buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
        while (buffer.length >= 4) {
          const length = buffer.readUIntBE(1, 3);
          if (buffer.length < length + 4) break;
          const header = buffer.subarray(0, 4);
          let payload: Buffer = buffer.subarray(4, 4 + length);
          buffer = buffer.subarray(4 + length);
          if (incoming) payload = decrypt(incoming, nonce(readCounter++), payload, header);
          const message = dictionary(unpack(payload));
          if (header[0] === 3 || header[0] === 4) {
            send(4, { _pd: this.setup(bytes(message._pd), setup, 'companion') });
            continue;
          }
          if (header[0] === 5) {
            const f = fields(bytes(message._pd));
            peer = f(3);
            ephemeral = generateKeyPairSync('x25519');
            const pub = publicBytes(ephemeral.publicKey);
            shared = diffieHellman({
              privateKey: ephemeral.privateKey,
              publicKey: publicKey('x25519', peer),
            });
            const id = Buffer.from(this.identifier);
            const signature = sign(null, Buffer.concat([pub, id, peer]), this.identity.privateKey);
            send(6, {
              _pd: tlv({
                6: 2,
                3: pub,
                5: authenticate(
                  derive(shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info'),
                  nonce('PV-Msg02'),
                  tlv({ 1: id, 10: signature })
                ),
              }),
            });
            continue;
          }
          if (header[0] === 6 && shared && peer && ephemeral) {
            const f = fields(bytes(message._pd));
            const identity = fields(
              decrypt(
                derive(shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info'),
                nonce('PV-Msg03'),
                f(5)
              )
            );
            const key = this.controllers.get(identity(1).toString('hex'));
            if (
              !key ||
              !verify(
                null,
                Buffer.concat([peer, identity(1), publicBytes(ephemeral.publicKey)]),
                publicKey('ed25519', key),
                identity(10)
              )
            )
              throw new Error('Unowned controller credential');
            send(6, { _pd: tlv({ 6: 4 }) });
            incoming = derive(shared, '', 'ClientEncrypt-main');
            outgoing = derive(shared, '', 'ServerEncrypt-main');
            this.authenticatedSessions++;
            continue;
          }
          if (!incoming || header[0] !== 8) throw new Error('Unauthenticated command');
          const c = dictionary(message._c ?? {});
          let response: Dict = {};
          const sequence = [
            '_systemInfo',
            '_touchStart',
            '_sessionStart',
            'TVRCSessionStart',
            '_tiStart',
            'FetchAttentionState',
          ];
          if (session < sequence.length) {
            if (message._i !== sequence[session++])
              throw new Error('Incorrect session initialization');
          }
          if (message._i === '_hidC') {
            const names: Record<number, string> = {
              1: 'up',
              2: 'down',
              3: 'left',
              4: 'right',
              5: 'back',
              6: 'select',
              7: 'home',
              8: 'volume_up',
              9: 'volume_down',
              12: 'power',
              14: 'play_pause',
            };
            const code = c._hidC;
            const state = c._hBtS;
            if (
              typeof code !== 'number' ||
              typeof state !== 'number' ||
              !names[code] ||
              ![1, 2].includes(state)
            )
              throw new Error('Invalid HID');
            if (state === 1) {
              if (held !== undefined) throw new Error('Double key down');
              held = code;
            } else {
              if (held !== code) throw new Error('Unmatched key release');
              held = undefined;
              this.keys.push(names[code]);
            }
            this.hid.push({ code, state });
          }
          if (message._i === '_tiStart')
            response = {
              _tiD: plist({
                $objects: [],
                $top: {
                  sessionUUID: this.uuid,
                  documentState: { docSt: { contextBeforeInput: this.text } },
                },
              }),
            };
          if (message._i === '_tiC') {
            const archive = dictionary(readPlist(bytes(c._tiD)));
            if (!Array.isArray(archive.$objects)) throw new Error('Invalid archive object table');
            const objects: unknown[] = archive.$objects;
            const resolve = (v: unknown) => (v instanceof Uid ? objects[v.index] : v);
            const operation = dictionary(resolve(dictionary(archive.$top).textOperations));
            const target = dictionary(resolve(operation.targetSessionUUID));
            if (!bytes(target['NS.uuidbytes']).equals(this.uuid))
              throw new Error('Wrong keyboard session');
            const output = dictionary(resolve(operation.keyboardOutput));
            if (operation.textToAssert !== undefined) this.text = '';
            else {
              const text = resolve(output.insertionText);
              if (typeof text !== 'string') throw new Error('Invalid keyboard text');
              this.text += text;
            }
          }
          if (message._t === 2) send(8, { _t: 3, _x: message._x, _c: response });
        }
      } catch (error) {
        this.errors.push(String(error));
        socket.destroy();
      }
    });
  }
  private async advertise() {
    const dns = (name: string) =>
      Buffer.concat([
        ...name
          .split('.')
          .map((label) =>
            Buffer.concat([Buffer.from([Buffer.byteLength(label)]), Buffer.from(label)])
          ),
        Buffer.from([0]),
      ]);
    const host = `apple-${randomUUID()}.local`;
    const record = (owner: string, type: number, body: Buffer) => {
      const h = Buffer.alloc(10);
      h.writeUInt16BE(type);
      h.writeUInt16BE(1, 2);
      h.writeUInt32BE(30, 4);
      h.writeUInt16BE(body.length, 8);
      return Buffer.concat([dns(owner), h, body]);
    };
    const records: Buffer[] = [record(host, 1, Buffer.from([127, 0, 0, 1]))];
    for (const [service, port] of [
      ['_companion-link._tcp.local', this.companionPort],
      ['_airplay._tcp.local', this.airplayPort],
    ] as const) {
      const instance = `${this.name}.${service}`;
      const srv = Buffer.alloc(6);
      srv.writeUInt16BE(port, 4);
      const txt = [`deviceid=${this.identifier}`, 'model=AppleTV6,2'];
      records.push(
        record(service, 12, dns(instance)),
        record(instance, 33, Buffer.concat([srv, dns(host)])),
        record(
          instance,
          16,
          Buffer.concat(
            txt.map((v) => Buffer.concat([Buffer.from([Buffer.byteLength(v)]), Buffer.from(v)]))
          )
        )
      );
    }
    const header = Buffer.alloc(12);
    header.writeUInt16BE(0x8400, 2);
    header.writeUInt16BE(records.length, 6);
    const response = Buffer.concat([header, ...records]);
    this.udp = createSocket('udp4');
    this.udp.on('error', (error) => this.errors.push(error.message));
    this.udp.on('message', (query, remote) => {
      if (query.length >= 12 && !(query.readUInt16BE(2) & 0x8000))
        this.udp!.send(response, remote.port, remote.address);
    });
    this.udp.bind(0, '127.0.0.1');
    await once(this.udp, 'listening');
    this.mdnsPort = this.udp.address().port;
  }
  async stop() {
    for (const socket of this.sockets) socket.destroy();
    await Promise.all(
      [this.http, this.tcp]
        .filter((s): s is HttpServer | Server => Boolean(s?.listening))
        .map((s) => {
          let resolveClosed!: () => void;
          let rejectClosed!: (error: Error) => void;
          const promise = new Promise<void>((resolve, reject) => {
            resolveClosed = resolve;
            rejectClosed = reject;
          });
          s.close((error) => (error ? rejectClosed(error) : resolveClosed()));
          return promise;
        })
    );
    if (this.udp) {
      this.udp.close();
      this.udp = undefined;
    }
  }
}
