#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { createGzip } from 'node:zlib';

function command(program, args) {
  const result = spawnSync(program, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  if (result.error) throw new Error(`${program}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${program} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

async function digest(file) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { hash: hash.digest('hex'), size };
}

async function main() {
  const { values } = parseArgs({
    options: {
      deb: { type: 'string' },
      'output-dir': { type: 'string' },
      'signing-fingerprint': { type: 'string' },
    },
  });
  if (
    !values.deb ||
    !values['output-dir'] ||
    !/^(?:[A-Fa-f0-9]{40}|[A-Fa-f0-9]{64})$/.test(values['signing-fingerprint'] ?? '')
  ) {
    throw new Error(
      'Usage: build-apt-repository.mjs --deb PATH --output-dir NEW_DIR --signing-fingerprint FULL_HEX_FINGERPRINT'
    );
  }
  const fingerprint = values['signing-fingerprint'].toUpperCase();
  const deb = path.resolve(values.deb);
  const output = path.resolve(values['output-dir']);
  if (!(await stat(deb)).isFile()) throw new Error('DEB must be a regular file');
  const control = command('dpkg-deb', ['--field', deb]).trimEnd();
  const fields = new Map();
  for (const line of control.split('\n')) {
    if (/^[ \t]/.test(line)) continue;
    const match = /^([A-Za-z0-9-]+):[ \t]*(.*)$/.exec(line);
    if (!match || fields.has(match[1].toLowerCase()))
      throw new Error('Invalid or duplicate DEB control field');
    fields.set(match[1].toLowerCase(), match[2]);
  }
  const version = fields.get('version');
  if (fields.get('package') !== 'gtv-desktop-remote')
    throw new Error('Expected Package: gtv-desktop-remote');
  if (fields.get('architecture') !== 'amd64') throw new Error('Expected Architecture: amd64');
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? ''))
    throw new Error('Expected a stable X.Y.Z DEB Version');
  for (const name of ['filename', 'size', 'md5sum', 'sha1', 'sha256', 'sha512']) {
    if (fields.has(name)) throw new Error(`Unexpected index field in DEB control: ${name}`);
  }
  const keys = command('gpg', ['--batch', '--with-colons', '--list-secret-keys', fingerprint]);
  const primary = keys.split('\n').findIndex((line) => line.startsWith('sec:'));
  const primaryFingerprint = keys
    .split('\n')
    .slice(primary + 1)
    .find((line) => line.startsWith('fpr:'))
    ?.split(':')[9];
  if (primary < 0 || primaryFingerprint !== fingerprint)
    throw new Error('Expected signing fingerprint must identify an available primary secret key');

  // Refuse to overwrite an existing repository, including stale packages from older releases.
  await mkdir(output);
  try {
    const filename = `pool/main/g/gtv-desktop-remote/gtv-desktop-remote_${version}_amd64.deb`;
    await mkdir(path.dirname(path.join(output, filename)), { recursive: true });
    const hash = createHash('sha256');
    let size = 0;
    await pipeline(
      createReadStream(deb),
      new Transform({
        transform(chunk, encoding, callback) {
          hash.update(chunk);
          size += chunk.length;
          callback(null, chunk);
        },
      }),
      createWriteStream(path.join(output, filename), { flags: 'wx' })
    );
    const binary = 'main/binary-amd64';
    const dist = path.join(output, 'dists/stable');
    await mkdir(path.join(dist, binary), { recursive: true });
    await writeFile(
      path.join(dist, binary, 'Packages'),
      `${control}\nFilename: ${filename}\nSize: ${size}\nSHA256: ${hash.digest('hex')}\n\n`
    );
    await pipeline(
      createReadStream(path.join(dist, binary, 'Packages')),
      createGzip({ level: 9 }),
      createWriteStream(path.join(dist, binary, 'Packages.gz'))
    );
    let release = `Origin: GTV Remote\nLabel: GTV Remote\nSuite: stable\nCodename: stable\nDate: ${new Date().toUTCString()}\nArchitectures: amd64\nComponents: main\nDescription: GTV Remote current stable release\nSHA256:\n`;
    for (const relative of [`${binary}/Packages`, `${binary}/Packages.gz`]) {
      const entry = await digest(path.join(dist, relative));
      release += ` ${entry.hash} ${entry.size} ${relative}\n`;
    }
    await writeFile(path.join(dist, 'Release'), release);
    const signing = [
      '--batch',
      '--yes',
      '--no-tty',
      '--pinentry-mode',
      'error',
      '--local-user',
      fingerprint,
      '--digest-algo',
      'SHA256',
    ];
    command('gpg', [
      ...signing,
      '--output',
      path.join(dist, 'InRelease'),
      '--clearsign',
      path.join(dist, 'Release'),
    ]);
    command('gpg', [
      ...signing,
      '--output',
      path.join(dist, 'Release.gpg'),
      '--detach-sign',
      path.join(dist, 'Release'),
    ]);
    const publicKey = command('gpg', ['--batch', '--armor', '--export', fingerprint]);
    if (!publicKey.startsWith('-----BEGIN PGP PUBLIC KEY BLOCK-----'))
      throw new Error('GPG did not export the signing public key');
    await writeFile(path.join(output, 'apt-repo.asc'), publicKey);
    command('gpg', ['--batch', '--verify', path.join(dist, 'InRelease')]);
    command('gpg', [
      '--batch',
      '--verify',
      path.join(dist, 'Release.gpg'),
      path.join(dist, 'Release'),
    ]);
    await writeFile(path.join(output, '.nojekyll'), '');
    console.log(`Built signed APT repository for ${version} in ${output}`);
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
