#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PACKAGE_IDENTIFIER = 'usrivastava92.GTVRemote';
export const DEFAULT_REPOSITORY = 'usrivastava92/gtv-desktop-remote';

export function parseArgs(argv, allowed) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]?.replace(/^--/, '');
    if (!argv[index]?.startsWith('--') || !allowed.includes(key) || key in args) {
      throw new Error(`Unknown or duplicate argument: ${argv[index]}`);
    }
    if (key === 'submit') args[key] = true;
    else {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
      args[key] = value;
    }
  }
  return args;
}

export function validateVersion(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?![\s\S])/.test(version ?? '')) {
    throw new Error('Version must be a stable X.Y.Z version');
  }
  return version;
}

export function validateRepository(repository) {
  if (
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+(?![\s\S])/.test(
      repository ?? ''
    ) ||
    repository.split('/')[1] === '.' ||
    repository.split('/')[1] === '..'
  ) {
    throw new Error('Repository must be OWNER/REPO');
  }
  return repository;
}

const quote = (value) => JSON.stringify(value);

export function renderManifests({
  version,
  sha256,
  artifactName,
  repository = DEFAULT_REPOSITORY,
}) {
  validateVersion(version);
  validateRepository(repository);
  if (!/^[a-fA-F0-9]{64}(?![\s\S])/.test(sha256 ?? ''))
    throw new Error('SHA256 must contain exactly 64 hexadecimal characters');
  if (
    ![`GTV Remote-${version}-win-x64.exe`, `GTV.Remote-${version}-win-x64.exe`].includes(
      artifactName
    )
  ) {
    throw new Error(
      'Artifact name must match GTV Remote-VERSION-win-x64.exe or GTV.Remote-VERSION-win-x64.exe'
    );
  }
  const base = `https://github.com/${repository}`;
  const header = `PackageIdentifier: ${PACKAGE_IDENTIFIER}\nPackageVersion: ${quote(version)}\n`;
  const suffix = (type) => `ManifestType: ${type}\nManifestVersion: 1.6.0\n`;
  return {
    [`${PACKAGE_IDENTIFIER}.yaml`]: `${header}DefaultLocale: en-US\n${suffix('version')}`,
    [`${PACKAGE_IDENTIFIER}.installer.yaml`]: `${header}InstallerType: nullsoft\nScope: user\nUpgradeBehavior: install\nInstallerSwitches:\n  Silent: /S\n  SilentWithProgress: /S\nInstallers:\n  - Architecture: x64\n    InstallerUrl: ${quote(`${base}/releases/download/v${version}/${encodeURIComponent(artifactName)}`)}\n    InstallerSha256: ${sha256.toUpperCase()}\n${suffix('installer')}`,
    [`${PACKAGE_IDENTIFIER}.locale.en-US.yaml`]: `${header}PackageLocale: en-US\nPublisher: usrivastava92\nPublisherUrl: ${quote(base)}\nPackageName: GTV Remote\nPackageUrl: ${quote(base)}\nLicense: MIT\nPrivacyUrl: ${quote(`${base}/blob/main/PRIVACY.md`)}\nShortDescription: A desktop remote for Google TV, Apple TV, and Fire TV\n${suffix('defaultLocale')}`,
  };
}

export async function writeManifests(outputDir, manifests) {
  if (!outputDir) throw new Error('Missing required argument --output-dir');
  await mkdir(outputDir, { recursive: true });
  await Promise.all(
    Object.entries(manifests).map(([name, text]) => writeFile(join(outputDir, name), text, 'utf8'))
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2), [
    'version',
    'sha256',
    'artifact-name',
    'repository',
    'output-dir',
  ]);
  const manifests = renderManifests({
    version: args.version,
    sha256: args.sha256,
    artifactName: args['artifact-name'],
    repository: args.repository,
  });
  await writeManifests(args['output-dir'], manifests);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
