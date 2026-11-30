import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { PACKAGE_IDENTIFIER, renderManifests } from '../../scripts/render-winget-manifest.mjs';
import { prepareRelease, publish, submitManifests } from '../../scripts/submit-winget-manifest.mjs';

const repository = 'usrivastava92/gtv-desktop-remote';
const bytes = Buffer.from('deterministic installer bytes');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const name = 'GTV Remote-2.3.0-win-x64.exe';
const downloadUrl = `https://github.com/${repository}/releases/download/v2.3.0/${encodeURIComponent(name)}`;
const releaseUrl = `https://api.github.com/repos/${repository}/releases/tags/v2.3.0`;
const manifests = renderManifests({ version: '2.3.0', sha256, artifactName: name, repository });
const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
function release() {
  return {
    tag_name: 'v2.3.0',
    draft: false,
    prerelease: false,
    assets: [
      {
        name,
        state: 'uploaded',
        size: bytes.length,
        digest: `sha256:${sha256}`,
        browser_download_url: downloadUrl,
      },
    ],
  };
}
function releaseFetch(metadata = release(), downloaded = bytes, readToken) {
  return async (url, options = {}) => {
    assert.equal(
      options.headers?.Authorization,
      url === releaseUrl && readToken ? `Bearer ${readToken}` : undefined,
      'only source metadata receives the read token; downloads never receive credentials'
    );
    if (url === releaseUrl) return json(metadata);
    if (url === downloadUrl) return new Response(downloaded);
    assert.fail(`Unexpected URL ${url}`);
  };
}

test('verifies actual bytes against release metadata before rendering', async () => {
  const result = await prepareRelease({ tag: 'v2.3.0', fetchImpl: releaseFetch() });
  assert.equal(result.version, '2.3.0');
  assert.deepEqual(result.manifests, manifests);
});

test('hashes streamed chunks without buffering the installer and rejects truncated or oversized streams', async () => {
  const fetchImpl = async (url) => {
    if (url === releaseUrl) return json(release());
    assert.equal(url, downloadUrl);
    return {
      ok: true,
      async arrayBuffer() {
        assert.fail('installer must be streamed');
      },
      body: (async function* () {
        yield bytes.subarray(0, 7);
        yield bytes.subarray(7);
      })(),
    };
  };
  const result = await prepareRelease({ tag: 'v2.3.0', fetchImpl });
  assert.deepEqual(result.manifests, manifests);
  await assert.rejects(
    prepareRelease({ tag: 'v2.3.0', fetchImpl: releaseFetch(release(), bytes.subarray(0, -1)) }),
    /size/
  );
  await assert.rejects(
    prepareRelease({
      tag: 'v2.3.0',
      fetchImpl: releaseFetch(release(), Buffer.concat([bytes, Buffer.from('x')])),
    }),
    /size/
  );
  await assert.rejects(
    prepareRelease({
      tag: 'v2.3.0',
      fetchImpl: async (url) => (url === releaseUrl ? json(release()) : new Response(null)),
    }),
    /no body/
  );
});

test('rejects unstable, absent, ambiguous, misnamed, unpublished and unverified release assets', async () => {
  for (const tag of ['2.3.0', 'v2.3.0-beta.1', 'v02.3.0', 'v2.3.0\n']) {
    await assert.rejects(
      prepareRelease({ tag, fetchImpl: () => assert.fail('must validate before network') }),
      /Tag|stable/
    );
  }
  const cases = [
    [
      (r) => {
        r.draft = true;
      },
      /non-draft/,
    ],
    [
      (r) => {
        r.prerelease = true;
      },
      /stable/,
    ],
    [
      (r) => {
        r.tag_name = 'v2.2.0';
      },
      /requested tag/,
    ],
    [
      (r) => {
        r.assets = [];
      },
      /exactly one/,
    ],
    [
      (r) => {
        r.assets.push({ ...r.assets[0] });
      },
      /exactly one/,
    ],
    [
      (r) => {
        r.assets[0].name = 'GTV Remote-2.2.0-win-x64.exe';
      },
      /name/,
    ],
    [
      (r) => {
        r.assets[0].browser_download_url = 'https://example.com/malware.exe';
      },
      /URL/,
    ],
    [
      (r) => {
        r.assets[0].state = 'new';
      },
      /state/,
    ],
    [
      (r) => {
        delete r.assets[0].digest;
      },
      /SHA256 digest/,
    ],
    [
      (r) => {
        r.assets[0].size += 1;
      },
      /size/,
    ],
    [
      (r) => {
        r.assets[0].digest = `sha256:${'0'.repeat(64)}`;
      },
      /SHA256 does not match/,
    ],
  ];
  for (const [mutate, expected] of cases) {
    const metadata = release();
    mutate(metadata);
    await assert.rejects(
      prepareRelease({ tag: 'v2.3.0', fetchImpl: releaseFetch(metadata) }),
      expected
    );
  }
  await assert.rejects(
    prepareRelease({
      tag: 'v2.3.0',
      fetchImpl: releaseFetch(release(), Buffer.alloc(bytes.length)),
    }),
    /SHA256 does not match/
  );
  await assert.rejects(
    prepareRelease({ tag: 'v2.3.0', fetchImpl: async () => json({}, 404) }),
    /HTTP 404/
  );
  await assert.rejects(
    prepareRelease({
      tag: 'v2.3.0',
      fetchImpl: async (url) => (url === releaseUrl ? json(release()) : json({}, 503)),
    }),
    /HTTP 503/
  );
});

test('prepare-only writes valid manifests without mutating GitHub and requires a token only for submission', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'winget-publish-'));
  try {
    const message = await publish({
      tag: 'v2.3.0',
      outputDir: dir,
      readToken: 'source-read-token',
      token: 'separate-submission-token',
      fetchImpl: releaseFetch(release(), bytes, 'source-read-token'),
    });
    assert.match(message, /Submission NOT performed/);
    assert.match(message, /not live/);
    assert.equal((await readdir(dir)).length, 3);
    for (const [file, expected] of Object.entries(manifests))
      assert.equal(await readFile(join(dir, file), 'utf8'), expected);
    await assert.rejects(
      publish({ tag: 'v2.3.0', outputDir: dir, submit: true, fetchImpl: releaseFetch() }),
      /WINGET_SUBMISSION_TOKEN/
    );
    assert.equal(
      (await readdir(dir)).length,
      3,
      'review artifacts survive a submission boundary failure'
    );
    await assert.rejects(
      submitManifests({
        version: '2.3.0',
        manifests,
        fetchImpl: () => assert.fail('no network without credential'),
      }),
      /public_repo/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Deterministic GitHub API contract; every unexpected request fails, with no remote mutation.
function submissionFetch({
  duplicate = false,
  priorPr = false,
  branch = false,
  permissionFailure = false,
  foreignPackage = false,
  createFork = false,
  initializingStatuses = [],
} = {}) {
  const calls = [];
  const upstream = '/repos/microsoft/winget-pkgs';
  const fork = '/repos/test-owner/winget-pkgs';
  const directory = `${upstream}/contents/manifests/u/usrivastava92/GTVRemote`;
  const forkInfo = {
    parent: { full_name: 'microsoft/winget-pkgs' },
    owner: { login: 'test-owner' },
  };
  let readinessChecks = 0;
  const fetchImpl = async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer dedicated-test-token');
    const path = url.replace('https://api.github.com', '');
    const method = options.method;
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ path, method, body });
    if (permissionFailure) return json({ message: 'do not reflect credentials' }, 403);
    if (path === `${directory}/2.3.0`) return duplicate ? json([]) : json({}, 404);
    if (path === directory)
      return foreignPackage ? json([{ type: 'dir', name: '1.0.0' }]) : json({}, 404);
    if (path === `${directory}/1.0.0/${PACKAGE_IDENTIFIER}.locale.en-US.yaml`)
      return json({
        encoding: 'base64',
        content: Buffer.from('PackageUrl: https://github.com/another/application\n').toString(
          'base64'
        ),
      });
    if (path === '/user') return json({ login: 'test-owner' });
    if (path.startsWith(`${upstream}/pulls?`))
      return json(
        priorPr ? [{ html_url: 'https://github.com/microsoft/winget-pkgs/pull/123' }] : []
      );
    if (path === fork && method === 'GET') return createFork ? json({}, 404) : json(forkInfo);
    if (path === `${upstream}/forks` && method === 'POST') return json(forkInfo, 202);
    if (path === `${fork}/git/ref/heads/master`) {
      const status = initializingStatuses[readinessChecks++] ?? 200;
      return status === 200 ? json({ object: { sha: 'fork-commit' } }) : json({}, status);
    }
    if (path === `${fork}/git/ref/heads/gtv-remote-2.3.0`)
      return branch ? json({ ref: 'existing' }) : json({}, 404);
    if (path === upstream) return json({ default_branch: 'master' });
    if (path === `${upstream}/git/ref/heads/master`)
      return json({ object: { sha: 'base-commit' } });
    if (path === `${upstream}/git/commits/base-commit`) return json({ tree: { sha: 'base-tree' } });
    if (path === `${fork}/git/trees` && method === 'POST')
      return json({ sha: 'generated-tree' }, 201);
    if (path === `${fork}/git/commits` && method === 'POST')
      return json({ sha: 'new-commit' }, 201);
    if (path === `${fork}/git/refs` && method === 'POST') return json({ ref: body.ref }, 201);
    if (path === `${upstream}/pulls` && method === 'POST')
      return json({ html_url: 'https://github.com/microsoft/winget-pkgs/pull/456' }, 201);
    assert.fail(`Unexpected API request ${method} ${path}`);
  };
  return { fetchImpl, calls };
}

test('waits for asynchronous fork initialization without retrying writes', async () => {
  const { fetchImpl, calls } = submissionFetch({
    createFork: true,
    initializingStatuses: [404, 409, 200],
  });
  const delays = [];
  const url = await submitManifests({
    version: '2.3.0',
    manifests,
    token: 'dedicated-test-token',
    fetchImpl,
    delay: async (ms) => {
      delays.push(ms);
    },
  });
  assert.equal(url, 'https://github.com/microsoft/winget-pkgs/pull/456');
  assert.deepEqual(delays, [5000, 5000]);
  const readiness = calls.filter(
    (call) => call.path === '/repos/test-owner/winget-pkgs/git/ref/heads/master'
  );
  assert.equal(readiness.length, 3);
  const firstWrite = calls.findIndex((call) => call.path.endsWith('/git/trees'));
  assert.ok(firstWrite > calls.lastIndexOf(readiness.at(-1)));
  assert.equal(
    calls.filter((call) => call.method === 'POST' && call.path.endsWith('/git/trees')).length,
    1
  );
});

test('fork initialization timeout is bounded and never starts Git mutations', async () => {
  const { fetchImpl, calls } = submissionFetch({
    createFork: true,
    initializingStatuses: Array(60).fill(404),
  });
  let delays = 0;
  await assert.rejects(
    submitManifests({
      version: '2.3.0',
      manifests,
      token: 'dedicated-test-token',
      fetchImpl,
      delay: async (ms) => {
        assert.equal(ms, 5000);
        delays += 1;
      },
    }),
    /initialization timed out.*60 readiness checks/
  );
  assert.equal(delays, 59);
  assert.equal(calls.filter((call) => call.path.endsWith('/git/ref/heads/master')).length, 60);
  assert.equal(
    calls.some((call) => call.method !== 'GET' && !call.path.endsWith('/forks')),
    false
  );
});

test('fork readiness does not retry permission or server errors', async () => {
  for (const status of [403, 500]) {
    const { fetchImpl, calls } = submissionFetch({ initializingStatuses: [status] });
    await assert.rejects(
      submitManifests({
        version: '2.3.0',
        manifests,
        token: 'dedicated-test-token',
        fetchImpl,
        delay: async () => assert.fail('unexpected retry'),
      }),
      new RegExp(`HTTP ${status}`)
    );
    assert.equal(calls.filter((call) => call.path.endsWith('/git/ref/heads/master')).length, 1);
    assert.equal(
      calls.some((call) => call.method !== 'GET'),
      false
    );
  }
});

test('creates a real fork tree, commit, version branch and upstream review PR through API', async () => {
  const { fetchImpl, calls } = submissionFetch({ createFork: true });
  const url = await submitManifests({
    version: '2.3.0',
    manifests,
    token: 'dedicated-test-token',
    fetchImpl,
  });
  assert.equal(url, 'https://github.com/microsoft/winget-pkgs/pull/456');
  const tree = calls.find((call) => call.path.endsWith('/git/trees')).body;
  assert.equal(tree.base_tree, 'base-tree');
  assert.equal(tree.tree.length, 3);
  for (const entry of tree.tree) {
    assert.equal(entry.mode, '100644');
    assert.equal(entry.type, 'blob');
    const file = entry.path.split('/').at(-1);
    assert.equal(entry.path, `manifests/u/usrivastava92/GTVRemote/2.3.0/${file}`);
    assert.equal(entry.content, manifests[file]);
  }
  const commit = calls.find(
    (call) => call.path.endsWith('/git/commits') && call.method === 'POST'
  ).body;
  assert.deepEqual(commit.parents, ['base-commit']);
  assert.equal(commit.tree, 'generated-tree');
  const ref = calls.find((call) => call.path.endsWith('/git/refs')).body;
  assert.deepEqual(ref, { ref: 'refs/heads/gtv-remote-2.3.0', sha: 'new-commit' });
  const pr = calls.at(-1).body;
  assert.equal(pr.head, 'test-owner:gtv-remote-2.3.0');
  assert.equal(pr.base, 'master');
  assert.match(pr.title, /usrivastava92.GTVRemote version 2.3.0/);
});

test('duplicate versions, prior PRs, existing branches, occupied identifier and missing permissions fail clearly before mutation', async () => {
  for (const [settings, pattern] of [
    [{ duplicate: true }, /already contains/],
    [{ priorPr: true }, /submission already exists/],
    [{ branch: true }, /branch .* already exists/],
    [{ foreignPackage: true }, /another repository/],
    [{ permissionFailure: true }, /HTTP 403.*permissions/],
  ]) {
    const { fetchImpl, calls } = submissionFetch(settings);
    await assert.rejects(
      submitManifests({ version: '2.3.0', manifests, token: 'dedicated-test-token', fetchImpl }),
      pattern
    );
    assert.equal(
      calls.some((call) => call.method !== 'GET'),
      false
    );
  }
});
