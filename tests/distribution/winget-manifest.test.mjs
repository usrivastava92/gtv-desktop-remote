import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  PACKAGE_IDENTIFIER,
  parseArgs,
  renderManifests,
} from '../../scripts/render-winget-manifest.mjs';

const options = {
  version: '2.3.0',
  sha256: 'ab'.repeat(32),
  artifactName: 'GTV Remote-2.3.0-win-x64.exe',
  repository: 'usrivastava92/gtv-desktop-remote',
};

test('renders three consistent WinGet manifests with canonical URLs and NSIS switches', () => {
  const files = renderManifests(options);
  assert.deepEqual(
    Object.keys(files).sort(),
    [
      `${PACKAGE_IDENTIFIER}.installer.yaml`,
      `${PACKAGE_IDENTIFIER}.locale.en-US.yaml`,
      `${PACKAGE_IDENTIFIER}.yaml`,
    ].sort()
  );
  for (const text of Object.values(files)) {
    assert.match(text, /^PackageIdentifier: usrivastava92\.GTVRemote$/m);
    assert.match(text, /^PackageVersion: "2\.3\.0"$/m);
    assert.match(text, /^ManifestVersion: 1\.6\.0$/m);
  }
  const installer = files[`${PACKAGE_IDENTIFIER}.installer.yaml`];
  assert.match(installer, /^InstallerType: nullsoft$/m);
  assert.match(installer, /^Scope: user$/m);
  assert.match(installer, /^ {2}- Architecture: x64$/m);
  assert.match(installer, /^ {2}Silent: \/S$/m);
  assert.match(installer, /^ {2}SilentWithProgress: \/S$/m);
  assert.match(
    installer,
    new RegExp(`^    InstallerSha256: ${options.sha256.toUpperCase()}$`, 'm')
  );
  const url = JSON.parse(installer.match(/^ {4}InstallerUrl: (.+)$/m)[1]);
  assert.equal(
    url,
    'https://github.com/usrivastava92/gtv-desktop-remote/releases/download/v2.3.0/GTV%20Remote-2.3.0-win-x64.exe'
  );
  const locale = files[`${PACKAGE_IDENTIFIER}.locale.en-US.yaml`];
  assert.match(locale, /^Publisher: usrivastava92$/m);
  assert.match(locale, /^PackageName: GTV Remote$/m);
  assert.match(locale, /^License: MIT$/m);
  assert.doesNotMatch(locale, /^LicenseUrl:/m, 'do not advertise a nonexistent license document');
  assert.equal(
    JSON.parse(locale.match(/^PrivacyUrl: (.+)$/m)[1]),
    'https://github.com/usrivastava92/gtv-desktop-remote/blob/main/PRIVACY.md'
  );
  assert.match(files[`${PACKAGE_IDENTIFIER}.yaml`], /^DefaultLocale: en-US$/m);
});

test('supports the existing dotted product filename without changing identifier', () => {
  const files = renderManifests({ ...options, artifactName: 'GTV.Remote-2.3.0-win-x64.exe' });
  assert.match(
    files[`${PACKAGE_IDENTIFIER}.installer.yaml`],
    /\/v2\.3\.0\/GTV\.Remote-2\.3\.0-win-x64\.exe/
  );
});

test('rejects unstable versions, invalid hashes, mismatched filenames and URL injection', () => {
  for (const version of ['', 'v2.3.0', '2.3.0-beta.1', '02.3.0', '2.3', '2.3.0\nInjected: true'])
    assert.throws(() => renderManifests({ ...options, version }), /stable/);
  for (const sha256 of ['', 'a'.repeat(63), 'z'.repeat(64), `${'a'.repeat(64)}\n`])
    assert.throws(() => renderManifests({ ...options, sha256 }), /SHA256/);
  for (const artifactName of [
    'GTV Remote-2.2.0-win-x64.exe',
    '../installer.exe',
    'GTV Remote-2.3.0-win-arm64.exe',
  ])
    assert.throws(() => renderManifests({ ...options, artifactName }), /Artifact/);
  for (const repository of ['https://github.com/a/b', 'a/b/c', 'a/b?x=1', 'a/..', 'a/b\n'])
    assert.throws(() => renderManifests({ ...options, repository }), /Repository/);
});

test('CLI writes actual manifest files and rejects missing or duplicate options', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'winget-render-'));
  try {
    const script = new URL('../../scripts/render-winget-manifest.mjs', import.meta.url);
    const args = [
      script.pathname,
      '--version',
      options.version,
      '--sha256',
      options.sha256,
      '--artifact-name',
      options.artifactName,
      '--repository',
      options.repository,
      '--output-dir',
      dir,
    ];
    const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const expected = renderManifests(options);
    assert.deepEqual((await readdir(dir)).sort(), Object.keys(expected).sort());
    for (const [name, content] of Object.entries(expected))
      assert.equal(await readFile(join(dir, name), 'utf8'), content);
    const missing = spawnSync(process.execPath, [script.pathname, '--version', '2.3.0'], {
      encoding: 'utf8',
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /SHA256/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assert.throws(
    () => parseArgs(['--version', '2.3.0', '--version', '2.4.0'], ['version']),
    /duplicate/
  );
  assert.throws(() => parseArgs(['--version'], ['version']), /Missing value/);
  assert.throws(() => parseArgs(['--token', 'secret'], ['version']), /Unknown/);
});
