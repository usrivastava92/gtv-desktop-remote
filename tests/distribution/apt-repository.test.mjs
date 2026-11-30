import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, access, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { Arch, PlatformPackager } from 'app-builder-lib';

test('DEB naming matches the published release and APT contract', async () => {
  const metadata = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8')
  );
  const packager = Object.assign(Object.create(PlatformPackager.prototype), {
    info: { config: metadata.build },
    platform: { buildConfigurationKey: 'linux' },
    platformSpecificBuildOptions: metadata.build.linux,
    appInfo: { version: metadata.version, sanitizedProductName: metadata.build.productName },
  });
  const filename = packager.expandArtifactNamePattern(
    { ...metadata.build.linux, ...metadata.build.deb },
    'deb',
    Arch.x64,
    '${name}_${version}_${arch}.${ext}',
    false
  );
  assert.equal(filename, `${metadata.build.productName}-${metadata.version}-linux-x64.deb`);
});

const builder = fileURLToPath(new URL('../../scripts/build-apt-repository.mjs', import.meta.url));
const missing = ['dpkg-deb', 'gpg', 'gpgconf'].filter(
  (program) => spawnSync(program, ['--version']).status !== 0
);
assert.deepEqual(
  missing,
  [],
  `Install required free signing-test tools (${missing.join(', ')}): Ubuntu: sudo apt install dpkg-dev gnupg; macOS: brew install dpkg gnupg`
);
let root, env, fingerprint, deb;
function run(program, args, options = {}) {
  return spawnSync(program, args, { env, encoding: 'utf8', timeout: 20000, ...options });
}
function ok(result) {
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
}
async function fixture(name, overrides = {}) {
  const directory = path.join(root, name);
  await mkdir(path.join(directory, 'DEBIAN'), { recursive: true });
  await chmod(path.join(directory, 'DEBIAN'), 0o755);
  const fields = {
    Package: 'gtv-desktop-remote',
    Version: '3.4.5',
    Architecture: 'amd64',
    Maintainer: 'Test <test@example.invalid>',
    Depends: 'libc6 (>= 2.35)',
    Description: 'Real tiny DEB fixture\n Preserved continuation.',
    ...overrides,
  };
  await writeFile(
    path.join(directory, 'DEBIAN/control'),
    Object.entries(fields)
      .map(([key, value]) => `${key}: ${value}\n`)
      .join('')
  );
  await writeFile(path.join(directory, 'payload.txt'), 'Actual package payload\n');
  const destination = path.join(root, `${name}.deb`);
  ok(run('dpkg-deb', ['--build', '--root-owner-group', directory, destination]));
  return destination;
}
function build(input, output, key = fingerprint) {
  return run(process.execPath, [
    builder,
    '--deb',
    input,
    '--output-dir',
    output,
    '--signing-fingerprint',
    key,
  ]);
}

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'gtv-apt-test-'));
  const home = path.join(root, 'gnupg');
  await mkdir(home, { mode: 0o700 });
  env = { ...process.env, GNUPGHOME: home };
  ok(
    run('gpg', [
      '--batch',
      '--pinentry-mode',
      'loopback',
      '--passphrase',
      '',
      '--quick-generate-key',
      'APT Test <apt@example.invalid>',
      'rsa2048',
      'sign',
      '0',
    ])
  );
  fingerprint = ok(run('gpg', ['--batch', '--with-colons', '--list-secret-keys']))
    .split('\n')
    .find((line) => line.startsWith('fpr:'))
    .split(':')[9];
  deb = await fixture('valid');
});
after(async () => {
  if (root) {
    run('gpgconf', ['--kill', 'gpg-agent']);
    await rm(root, { recursive: true, force: true });
  }
});

test('real DEB metadata, streaming package integrity, Release indexes and exported-key signatures', async () => {
  const output = path.join(root, 'repository');
  ok(build(deb, output));
  const dist = path.join(output, 'dists/stable');
  const packages = await readFile(path.join(dist, 'main/binary-amd64/Packages'));
  const text = packages.toString();
  assert.match(text, /Depends: libc6 \(>= 2\.35\)/);
  assert.match(text, /Description: Real tiny DEB fixture\n Preserved continuation\./);
  const filename = /^Filename: (.+)$/m.exec(text)[1];
  assert.equal(filename, 'pool/main/g/gtv-desktop-remote/gtv-desktop-remote_3.4.5_amd64.deb');
  const payload = await readFile(path.join(output, filename));
  assert.deepEqual(payload, await readFile(deb));
  assert.equal(Number(/^Size: (\d+)$/m.exec(text)[1]), payload.length);
  assert.equal(/^SHA256: (.+)$/m.exec(text)[1], createHash('sha256').update(payload).digest('hex'));
  assert.deepEqual(
    gunzipSync(await readFile(path.join(dist, 'main/binary-amd64/Packages.gz'))),
    packages
  );
  const release = await readFile(path.join(dist, 'Release'), 'utf8');
  const entries = [...release.matchAll(/^ ([a-f0-9]{64}) (\d+) (.+)$/gm)];
  assert.equal(entries.length, 2);
  for (const [, hash, size, relative] of entries) {
    const bytes = await readFile(path.join(dist, relative));
    assert.equal(bytes.length, Number(size));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
  }
  const publicHome = path.join(root, 'public-only');
  await mkdir(publicHome, { mode: 0o700 });
  const publicEnv = { ...process.env, GNUPGHOME: publicHome };
  ok(run('gpg', ['--batch', '--import', path.join(output, 'apt-repo.asc')], { env: publicEnv }));
  const publicKeys = ok(
    run('gpg', ['--batch', '--with-colons', '--list-keys'], { env: publicEnv })
  );
  assert.equal(
    publicKeys
      .split('\n')
      .find((line) => line.startsWith('fpr:'))
      .split(':')[9],
    fingerprint
  );
  ok(
    run(
      'gpg',
      ['--batch', '--verify', path.join(dist, 'Release.gpg'), path.join(dist, 'Release')],
      { env: publicEnv }
    )
  );
  const extracted = ok(
    run('gpg', ['--batch', '--decrypt', path.join(dist, 'InRelease')], { env: publicEnv })
  );
  assert.equal(extracted, release);
  await writeFile(
    path.join(dist, 'Release'),
    release.replace('Components: main', 'Components: evil')
  );
  assert.notEqual(
    run(
      'gpg',
      ['--batch', '--verify', path.join(dist, 'Release.gpg'), path.join(dist, 'Release')],
      { env: publicEnv }
    ).status,
    0
  );
  const inRelease = await readFile(path.join(dist, 'InRelease'), 'utf8');
  await writeFile(
    path.join(dist, 'InRelease'),
    inRelease.replace('Components: main', 'Components: evil')
  );
  assert.notEqual(
    run('gpg', ['--batch', '--verify', path.join(dist, 'InRelease')], { env: publicEnv }).status,
    0
  );
});

test('rejects actual DEBs with wrong package, architecture or unstable version', async () => {
  for (const [name, fields, message] of [
    ['package', { Package: 'unrelated' }, /Expected Package/],
    ['architecture', { Architecture: 'arm64' }, /Expected Architecture/],
    ['version', { Version: '3.4.5-beta.1' }, /stable X.Y.Z/],
  ]) {
    const output = path.join(root, `rejected-${name}`);
    const result = build(await fixture(name, fields), output);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    await assert.rejects(access(output));
  }
});

test('missing secret key fails without publishing output and never overwrites an existing directory', async () => {
  const missing = path.join(root, 'missing-key');
  assert.notEqual(build(deb, missing, 'A'.repeat(40)).status, 0);
  await assert.rejects(access(missing));
  const output = path.join(root, 'existing');
  await mkdir(output);
  await writeFile(path.join(output, 'keep'), 'user data');
  assert.notEqual(build(deb, output).status, 0);
  assert.equal(await readFile(path.join(output, 'keep'), 'utf8'), 'user data');
});

test('signing failure cleans incomplete repository rather than leaving publishable metadata', async () => {
  // Keep the GPG agent socket short enough for macOS's Unix socket path limit.
  const home = path.join(root, 'p');
  await mkdir(home, { mode: 0o700 });
  const protectedEnv = { ...process.env, GNUPGHOME: home };
  ok(
    run(
      'gpg',
      [
        '--batch',
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        'test-only-passphrase',
        '--quick-generate-key',
        'Locked APT Test <locked@example.invalid>',
        'rsa2048',
        'sign',
        '0',
      ],
      { env: protectedEnv }
    )
  );
  const lockedFingerprint = ok(
    run('gpg', ['--batch', '--with-colons', '--list-secret-keys'], { env: protectedEnv })
  )
    .split('\n')
    .find((line) => line.startsWith('fpr:'))
    .split(':')[9];
  ok(run('gpgconf', ['--kill', 'gpg-agent'], { env: protectedEnv }));
  const output = path.join(root, 'protected-key-failure');
  const result = run(
    process.execPath,
    [builder, '--deb', deb, '--output-dir', output, '--signing-fingerprint', lockedFingerprint],
    { env: protectedEnv }
  );
  run('gpgconf', ['--kill', 'gpg-agent'], { env: protectedEnv });
  assert.match(result.stderr, /gpg failed:/);
  assert.notEqual(result.status, 0);
  await assert.rejects(access(output));
});
