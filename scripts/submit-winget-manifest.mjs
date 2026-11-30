#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  DEFAULT_REPOSITORY,
  PACKAGE_IDENTIFIER,
  parseArgs,
  renderManifests,
  validateRepository,
  validateVersion,
  writeManifests,
} from './render-winget-manifest.mjs';

const API = 'https://api.github.com';
const UPSTREAM = 'microsoft/winget-pkgs';

export async function prepareRelease({
  tag,
  repository = DEFAULT_REPOSITORY,
  readToken,
  fetchImpl = fetch,
}) {
  if (!tag?.startsWith('v')) throw new Error('Tag must be exactly vX.Y.Z');
  const version = validateVersion(tag.slice(1));
  validateRepository(repository);
  const response = await fetchImpl(`${API}/repos/${repository}/releases/tags/${tag}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      ...(readToken ? { Authorization: `Bearer ${readToken}` } : {}),
    },
  });
  if (!response.ok) throw new Error(`Cannot fetch public release ${tag}: HTTP ${response.status}`);
  const release = await response.json();
  if (release.tag_name !== tag || release.draft !== false || release.prerelease !== false) {
    throw new Error('Release must be public, non-draft, stable and match the requested tag');
  }
  const assets = (release.assets ?? []).filter(
    (asset) => typeof asset.name === 'string' && asset.name.endsWith('-win-x64.exe')
  );
  if (assets.length !== 1) throw new Error('Release must contain exactly one -win-x64.exe asset');
  const asset = assets[0];
  const artifactName = asset.name;
  const expectedUrl = `https://github.com/${repository}/releases/download/${tag}/${encodeURIComponent(artifactName)}`;
  if (
    ![`GTV Remote-${version}-win-x64.exe`, `GTV.Remote-${version}-win-x64.exe`].includes(
      asset.name
    ) ||
    asset.browser_download_url !== expectedUrl ||
    asset.state !== 'uploaded'
  ) {
    throw new Error('Windows asset name, versioned GitHub URL or upload state does not match');
  }
  if (!/^sha256:[a-fA-F0-9]{64}(?![\s\S])/.test(asset.digest ?? ''))
    throw new Error(
      'Release asset is missing its GitHub SHA256 digest; re-upload a verifiable asset'
    );
  const download = await fetchImpl(expectedUrl);
  if (!download.ok) throw new Error(`Cannot download Windows installer: HTTP ${download.status}`);
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0)
    throw new Error('Windows installer size does not match release metadata');
  if (!download.body) throw new Error('Windows installer download has no body');
  const hash = createHash('sha256');
  let downloadedSize = 0;
  for await (const chunk of download.body) {
    downloadedSize += chunk.byteLength;
    if (downloadedSize > asset.size)
      throw new Error('Windows installer size does not match release metadata');
    hash.update(chunk);
  }
  if (downloadedSize !== asset.size)
    throw new Error('Windows installer size does not match release metadata');
  const sha256 = hash.digest('hex');
  if (sha256 !== asset.digest.slice(7).toLowerCase())
    throw new Error('Windows installer SHA256 does not match release metadata');
  return { version, manifests: renderManifests({ version, sha256, artifactName, repository }) };
}

export async function submitManifests({
  version,
  manifests,
  token,
  fetchImpl = fetch,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  validateVersion(version);
  if (!token)
    throw new Error(
      'Submission requires WINGET_SUBMISSION_TOKEN: configure a dedicated credential with public_repo access to create a fork and upstream PR'
    );
  async function api(
    path,
    { method = 'GET', body, allow404 = false, initializingRef = false } = {}
  ) {
    const response = await fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (allow404 && response.status === 404) return null;
    if (initializingRef && (response.status === 404 || response.status === 409)) return null;
    // Do not echo API response bodies: they may contain credential-related information.
    if (!response.ok)
      throw new Error(
        `WinGet API ${method} ${path}: HTTP ${response.status}; check dedicated token permissions, fork readiness, or duplicate submission`
      );
    return response.status === 204 ? null : response.json();
  }
  const directory = `manifests/u/usrivastava92/GTVRemote/${version}`;
  if (await api(`/repos/${UPSTREAM}/contents/${directory}`, { allow404: true }))
    throw new Error(
      `WinGet already contains ${PACKAGE_IDENTIFIER} ${version}; no duplicate submitted`
    );
  // Reject an identifier already owned by another publisher before adding a version.
  const packageFiles = await api(
    `/repos/${UPSTREAM}/contents/manifests/u/usrivastava92/GTVRemote`,
    { allow404: true }
  );
  if (packageFiles && !Array.isArray(packageFiles))
    throw new Error('Existing WinGet identifier is not a package directory');
  if (packageFiles) {
    const existingVersion = packageFiles.find(
      (entry) => entry.type === 'dir' && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(entry.name)
    );
    if (!existingVersion)
      throw new Error('Cannot verify ownership of the existing WinGet identifier');
    const localeName = `${PACKAGE_IDENTIFIER}.locale.en-US.yaml`;
    const existing = await api(
      `/repos/${UPSTREAM}/contents/manifests/u/usrivastava92/GTVRemote/${existingVersion.name}/${localeName}`
    );
    if (existing.encoding !== 'base64' || typeof existing.content !== 'string')
      throw new Error('Cannot verify existing WinGet package metadata');
    const packageUrl = (text) =>
      text
        .match(/^PackageUrl:\s*(.+)$/m)?.[1]
        .trim()
        .replace(/^["']|["']$/g, '');
    const expectedUrl = packageUrl(manifests[localeName]);
    if (
      !expectedUrl ||
      packageUrl(Buffer.from(existing.content, 'base64').toString('utf8')) !== expectedUrl
    ) {
      throw new Error(
        'WinGet identifier is already associated with another repository; no submission performed'
      );
    }
  }
  const user = await api('/user');
  if (!/^[A-Za-z0-9-]+$/.test(user.login ?? ''))
    throw new Error('Credential has no valid GitHub user');
  const branch = `gtv-remote-${version}`;
  const prior = await api(
    `/repos/${UPSTREAM}/pulls?state=all&head=${encodeURIComponent(`${user.login}:${branch}`)}&per_page=1`
  );
  if (!Array.isArray(prior)) throw new Error('Cannot determine existing WinGet submissions');
  if (prior.length)
    throw new Error(
      `WinGet submission already exists: ${prior[0].html_url}; no duplicate submitted`
    );
  let fork = await api(`/repos/${user.login}/winget-pkgs`, { allow404: true });
  if (!fork)
    fork = await api(`/repos/${UPSTREAM}/forks`, {
      method: 'POST',
      body: { default_branch_only: true },
    });
  if (fork.parent?.full_name !== UPSTREAM || fork.owner?.login !== user.login)
    throw new Error('winget-pkgs repository is not an owned fork of microsoft/winget-pkgs');
  const forkName = `${user.login}/winget-pkgs`;
  const upstream = await api(`/repos/${UPSTREAM}`);
  // GitHub returns 202 before a new fork's Git objects are necessarily available.
  // Only this read is polled; mutation failures are never retried.
  const forkRefPath = `/repos/${forkName}/git/ref/heads/${encodeURIComponent(fork.default_branch || upstream.default_branch)}`;
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const ref = await api(forkRefPath, { initializingRef: true });
    if (ref) {
      if (typeof ref.object?.sha !== 'string' || !ref.object.sha)
        throw new Error('Fork default branch has no valid Git commit');
      ready = true;
      break;
    }
    if (attempt < 59) await delay(5000);
  }
  if (!ready)
    throw new Error(
      'WinGet fork initialization timed out after 60 readiness checks; inspect the fork and rerun submission when its default branch is available'
    );
  if (await api(`/repos/${forkName}/git/ref/heads/${branch}`, { allow404: true }))
    throw new Error(`Submission branch ${branch} already exists; inspect it before retrying`);
  const base = await api(
    `/repos/${UPSTREAM}/git/ref/heads/${encodeURIComponent(upstream.default_branch)}`
  );
  const commit = await api(`/repos/${UPSTREAM}/git/commits/${base.object.sha}`);
  const expectedNames = [
    `${PACKAGE_IDENTIFIER}.yaml`,
    `${PACKAGE_IDENTIFIER}.installer.yaml`,
    `${PACKAGE_IDENTIFIER}.locale.en-US.yaml`,
  ];
  if (
    Object.keys(manifests).length !== 3 ||
    expectedNames.some((name) => typeof manifests[name] !== 'string')
  )
    throw new Error('Expected exactly three generated WinGet manifests');
  const tree = await api(`/repos/${forkName}/git/trees`, {
    method: 'POST',
    body: {
      base_tree: commit.tree.sha,
      tree: expectedNames.map((name) => ({
        path: `${directory}/${name}`,
        mode: '100644',
        type: 'blob',
        content: manifests[name],
      })),
    },
  });
  const created = await api(`/repos/${forkName}/git/commits`, {
    method: 'POST',
    body: {
      message: `New version: ${PACKAGE_IDENTIFIER} version ${version}`,
      tree: tree.sha,
      parents: [base.object.sha],
    },
  });
  await api(`/repos/${forkName}/git/refs`, {
    method: 'POST',
    body: { ref: `refs/heads/${branch}`, sha: created.sha },
  });
  const pr = await api(`/repos/${UPSTREAM}/pulls`, {
    method: 'POST',
    body: {
      title: `New version: ${PACKAGE_IDENTIFIER} version ${version}`,
      head: `${user.login}:${branch}`,
      base: upstream.default_branch,
      body: 'Generated from a public stable GitHub release after verifying the Windows installer against its release SHA256 digest. NSIS x64, per-user installation. Community validation and review are required before this package is available.',
    },
  });
  return pr.html_url;
}

export async function publish({
  tag,
  repository,
  outputDir,
  submit = false,
  token,
  readToken,
  fetchImpl = fetch,
}) {
  if (!outputDir) throw new Error('Missing required argument --output-dir');
  const prepared = await prepareRelease({ tag, repository, readToken, fetchImpl });
  await writeManifests(outputDir, prepared.manifests);
  if (!submit)
    return 'Submission NOT performed. Manifests prepared only; the WinGet channel is not live. To request community review, rerun with submit enabled and a dedicated WINGET_SUBMISSION_TOKEN.';
  const url = await submitManifests({ ...prepared, token, fetchImpl });
  return `WinGet review requested: ${url}. The channel is not live until upstream accepts and publishes it.`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), ['tag', 'repository', 'output-dir', 'submit']);
  const message = await publish({
    tag: args.tag,
    repository: args.repository,
    outputDir: args['output-dir'],
    submit: args.submit,
    token: process.env.WINGET_SUBMISSION_TOKEN,
    readToken: process.env.GH_TOKEN,
  });
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## WinGet\n\n${message}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
