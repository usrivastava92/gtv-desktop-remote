# Development Guide

## Overview

This document is for developers working on GTV Desktop Remote locally. It covers environment setup, prerequisites, common commands, packaging, reset utilities, and how debug telemetry works.

## Prerequisites

- macOS, Windows 11 x64 or Ubuntu 24.04 amd64 GNOME for native development/packaging. Windows/Linux still need native installer/runtime and physical-TV acceptance; Linux/Xvfb CI is not desktop/hardware certification. Full local macOS IP-migration testing requires an operator-assigned `127.0.0.2` loopback alias; the runner never changes OS networking.
- Node.js with Corepack-enabled Yarn
- Compatible Google TV/Android TV, Apple TV and Fire TV devices on the same trusted LAN for physical-device interoperability checks; automated functional regression tests require no TV.
- Android TV Remote Service for Google hardware checks; Apple/Fire local-network remote services for their checks. Multicast/guest-network restrictions can prevent discovery and connection.

## Install Dependencies

```bash
corepack enable
yarn install
node node_modules/electron/install.js
```

Installing the Electron binary before parallel tests avoids concurrent first-use downloads.

## Local Development

Run the renderer, Electron main process, and Electron preload build in watch mode:

```bash
yarn dev
```

This starts:

- Vite for the renderer
- TypeScript watch compilation for the Electron process
- Electron once the required bundles are ready
- `dev:capture` and `clean` use portable Node commands. Watch development uses the empty TypeScript telemetry fallback; reporting remains unavailable unless the public config writer is explicitly run after compilation.

## Type Checking

```bash
yarn typecheck
```

For dependency upgrades, run both `yarn typecheck` and `yarn lint` in addition to the
behavioral test suite. Compile-time IPC parity checks use underscore-prefixed constants
without dummy `void` expressions; the lint configuration already permits those names.
Type test doubles with `Mock<ProductionFunction>` and `vi.fn<ProductionFunction>()`
rather than `ReturnType<typeof vi.fn>` so callable signatures remain precise across
Vitest versions.

Dependency updates retain Node 24 and Yarn's minimum package-age gate. Exact owned
releases preapproved in `.yarnrc.yml` are Google TV 1.0.2, Apple TV 1.0.1 and Fire TV
1.1.1. Newly published third-party versions must age normally, without exemptions.
Keep TypeScript within the supported range of `typescript-eslint` (currently
`>=4.8.4 <6.1.0`); a published compiler major alone does not establish lint-toolchain
compatibility. Concurrently 10's CLI requires Node 22 or later and remains compatible
with the Node 24 development scripts.

## Local Build

Build the renderer and Electron bundles without packaging:

```bash
yarn build
```

## Functional Electron Regression Tests

Install the pinned runner dependencies and its video encoder once, build the real app, then run:

```sh
yarn install --immutable
yarn playwright install ffmpeg
yarn build
yarn test:integration
```

Linux needs Xvfb/Xauth, Openbox, `x11-utils`, ZIP/unzip, Electron display/audio libraries, `dbus-x11`, `gnome-keyring` and `libsecret-1-0`. Run the WM, keyring and Electron inside the same Xvfb/D-Bus session with a real unlocked Secret Service, as in `.github/workflows/ci.yml`; Xvfb alone cannot handle native minimize/restore or persist encrypted Apple/Fire credentials. CI waits for the real `_NET_SUPPORTING_WM_CHECK` property using `xprop` before Electron starts and cleans up Openbox on exit. The Linux harness explicitly selects `gnome-libsecret`; unavailable encryption remains a hard failure, never a plaintext fallback. `yarn typecheck:integration` checks runner, native fixtures and emulator, and is also included in `yarn typecheck`.

The runner launches the actual package entry and built renderer, isolates each profile under the OS temporary directory, bootstraps explicit client-certificate trust after an initial refused pairing attempt, and uses genuine TLS plus an independent stateful Google TV model. Chromium fake-device WAV capture exercises production microphone/PCM code. Updates use loopback HTTP and real sandbox ZIP/install/rollback effects, never GitHub, `/Applications`, a live TV or user login/microphone settings.

See [the complete scenario matrix and fidelity boundaries](tests/integration/README.md). Mandatory CI runs the same suite under Xvfb and uploads failure-only traces, screenshots, video and sanitized protocol diagnostics; final build depends on the functional job. This does not certify firmware interoperability or physical macOS permissions/signing/menu-bar behavior.

For focused Linux window-state verification, manually dispatch with `gh workflow run ci.yml --ref <branch> -f integration_grep='WINDOW-LIFECYCLE|TRAY-SHOW-HIDE'`. This optional regex only narrows manual runs; empty input and push/PR CI still run the full guardrail.

The Apple TV guardrail in `tests/integration/apple-tv.spec.ts` uses the independent
`emulator/apple-tv-receiver.ts` receiver with the actual Electron app: both
AirPlay/Companion SRP PIN stages, authenticated encrypted Companion reconnect,
HID/RTI text, and safeStorage persistence/forget. It includes wrong-PIN,
cancel/retry and tamper/replay/counter negatives. Cryptographic unit fixtures in
`tests/unit/main/apple-crypto-vectors.test.ts` add RFC 8439/RFC 8032 vectors and
independent SRP proof checks. These are local protocol/crypto tests, not physical
Apple TV firmware validation or a claim that native acceptance has completed.

## Packaging

Create a local unpacked app bundle for smoke testing:

```bash
yarn pack
```

Create native distributables without publishing (run on the matching OS after a fresh dependency install):

```bash
yarn dist:mac
yarn dist:win    # Windows x64 NSIS
yarn dist:linux  # Ubuntu amd64 DEB
```

All packaging commands pass `--publish never`. `native-packages.yml` runs focused policy/discovery tests and builds unsigned experimental Windows/Linux workflow artifacts with read-only permissions; it cannot publish. Do not copy macOS node_modules to another OS.

The matching cloud native-package runners install NSIS/DEB and boot the installed
executable with `scripts/native-installed-smoke.mjs`. This is explicitly a
**returning-profile** boot: isolated user data contains only an ordinary
acknowledged `onboarding.json` fixture, not integration configuration. Linux uses
a real keyring and Openbox under Xvfb, not GNOME Shell; the workflow checks the
WM's `_NET_SUPPORTING_WM_CHECK` readiness and cleans it up on exit. No sandbox-disabling switch
is used. Checks cover actual window styles/minimize/restore, Windows Start Menu
shortcut targets, Linux desktop-entry validity and X11 no-SKIP_TASKBAR policy,
Settings, encrypted-storage availability, and new-profile reporting preferences enabled by default but unavailable without public keys.
This **returning-profile installed-app smoke** does not prove first-run onboarding,
interactive Explorer/GNOME Shell presentation, microphone prompts or physical-TV
acceptance; those remain separate native/hardware checks.

Main-process coverage can be inspected separately with
`yarn vitest run --config vitest.main.config.ts --coverage [tests/unit/main/...]`.
The `coverage-main` artifacts expose executed coverage without changing thresholds;
selected portability checks are not comprehensive main-process coverage. Narrow
Electron UI checks can use `yarn test:integration device-picker.spec.ts` or
`yarn test:integration settings-scroll.spec.ts` after the required build/setup.

Windows retains the appId, uses current-user NSIS, ICO artwork and Start Menu/Desktop shortcuts, and preserves data during upgrade/uninstall. Public NSIS builds are explicitly unsigned (`CSC_IDENTITY_AUTO_DISCOVERY=false`); no paid certificate or publisher credentials are required. A WinGet catalog entry does not provide an Authenticode signature or SmartScreen reputation. Do not disable OS security to install or test. macOS keeps its existing ad-hoc packaging; Apple Developer membership/notarization is not required by the release pipeline.

Linux targets Ubuntu 24.04 GNOME amd64 DEB with matching t64 desktop/audio dependencies, libsecret, GNOME Keyring and session D-Bus. `desktopName`, executable and `syncDesktopName` coordinate launcher identity. Tray/global shortcuts are optional (Wayland best-effort); production never selects `basic_text` or disables the sandbox. Check apt installation, tray-free launcher access, locked/unlocked keyring behavior, and Xorg/native Wayland separately. Package dependencies alone do not establish a functioning session.

Non-Mac hide means minimize, last-window close quits, and File → Quit is available. macOS retains its menu-bar/Dock policy and ZIP update/rollback. Non-Mac updates open the compatible NSIS/DEB in a browser for manual upgrade; login integration is unavailable. Microphone messaging follows the OS; only Google advertises voice.

## Free Windows/Linux distribution

Neither channel is live merely because its workflow exists. The current public
v2.2.0 release has Mac assets only. Do not submit manifests for missing assets or
dispatch these publishers before an authorized stable native release exists.
`release.yml` retains manual actor/production approval gates and Homebrew updates.
After its release job succeeds, separate reusable channel jobs receive the exact
`v${next-version}` tag; a catalog/deployment failure does not undo or redefine app
release correctness. Both publishers also accept an explicit stable `vX.Y.Z`
through manual dispatch, allowing channel-only recovery without another app release.

### APT owner setup

Provisioned owner configuration: Pages uses GitHub Actions with HTTPS enforced;
the `github-pages` environment allows `main` only. The protected `production`
environment contains the dedicated free Ed25519 `APT_SIGNING_PRIVATE_KEY`;
repository variable `APT_SIGNING_FINGERPRINT` is
`2944B9BF24DCE605EF4DAC330A2C77A4D302A240`, expiring **2031-11-27**.
No native release or Pages deployment has happened: configuration is not a live
channel. The following steps document maintenance/recovery, not a request to
replace the provisioned key. Private material and owner custody paths stay out of
this repository.

1. Enable **Settings → Pages → Build and deployment → Source: GitHub Actions**
   in this public repository. No custom domain or paid service is needed.
   Protect the `github-pages` environment with required reviewers and restrict
   deployment branches to reviewed `main`. The workflow requires `contents: read`,
   `pages: write` and `id-token: write`; insufficient permissions fail deployment.
2. Generate a **dedicated** GPG signing key, not a personal/reused private key.
   On a secure owner machine with GPG, an example is:

   ```sh
   gpg --quick-generate-key 'GTV Remote APT <YOUR_EMAIL>' rsa3072 sign 1y
   gpg --with-colons --fingerprint 'GTV Remote APT'
   gpg --armor --export-secret-keys FULL_PRIMARY_FINGERPRINT
   ```

   Use the full primary fingerprint (40 or 64 hex characters), not a short key ID.
   Keep an offline backup/revocation certificate and plan renewal before expiry.
   The unattended CI key must be usable without a passphrase prompt; protect its
   private export with GitHub secret storage and environment approval rather than
   putting it in a file/commit/log. Never reuse existing OAuth or personal keys.

3. Set Actions secret **`APT_SIGNING_PRIVATE_KEY`** to that ASCII-armored private
   export and Actions variable **`APT_SIGNING_FINGERPRINT`** to the expected full
   primary fingerprint. Store the secret in the protected **`production`**
   environment; the signing job uses that environment for both manual/reusable
   calls. The non-secret variable may be repository-level or in `production`.
   A separate `github-pages` job deploys only the public artifact, without the key.
   Publish the expected public fingerprint in reviewed README/release notes before
   users bootstrap.
4. After a real native release, dispatch **Publish APT repository** with its exact
   tag. The workflow rejects drafts/prereleases, ambiguous assets, incorrect
   names/versions and missing/mismatched GitHub SHA256 digests. It imports the key
   through stdin into a temporary mode-700 `GNUPGHOME`, runs actual `dpkg-deb`/GPG,
   validates both signatures using only the exported key, then uploads/deploys
   Pages. No app release/tag is created by this workflow.

The site is `https://usrivastava92.github.io/gtv-desktop-remote/`; the package is
`gtv-desktop-remote`, distribution `stable`, component `main`, architecture `amd64`.
Follow the README's Deb822 `Signed-By` bootstrap, pinning both the keyring path and
the expected full fingerprint so an unexpected additional key is not trusted.
Run `apt update` before every install/upgrade: each deployment
contains only one current package, not historical versions, so stale indexes can
reference removed files. Do not disable signature verification.

`scripts/build-apt-repository.mjs --deb PATH --output-dir NEW_DIR
--signing-fingerprint FULL_HEX` reads real control fields with `dpkg-deb`, preserves
dependencies/description, streams package copying/SHA256, and creates
`pool/main/g/gtv-desktop-remote/`, `dists/stable/main/binary-amd64/Packages{,.gz}`,
`Release`, `InRelease`, `Release.gpg`, and `apt-repo.asc`. The output directory must
not already exist; failed signing removes its incomplete output. GPG uses the
caller's `GNUPGHOME`. Local generation does not deploy anything.

GitHub Pages has a 1 GB published-site limit and a soft 100 GB/month bandwidth
limit; check [current Pages limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits)
before enabling it and monitor usage. One current DEB limits storage, not download
bandwidth. Do not buy services automatically if the free quota becomes unsuitable.

Public standard GitHub runners and Pages need no paid subscription, certificate,
domain or hosting. This is not unlimited or guaranteed-zero billing:
[Actions artifact storage is metered](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
and shares account allowances. Existing release artifacts retain for one day.
For an absolute no-spend boundary, the owner should keep the Actions paid-usage
budget at **$0**; this implementation does not change account-wide billing.

### WinGet owner setup

The proposed identifier is **`usrivastava92.GTVRemote`**, publisher
`usrivastava92`, package name **GTV Remote**. It is not an existing listing claim;
the submitter checks identifier availability at actual submission. The workflow
downloads the exact public versioned Windows asset and verifies its GitHub SHA256
before rendering installer/default-locale/version manifests.

Run **Publish WinGet manifest** with exact `tag` and `submit: false` to prepare
reviewable manifest artifacts only. For real fork/PR submission, provide optional
Actions secret **`WINGET_SUBMISSION_TOKEN`**, a dedicated credential with `public_repo`
access for the maintainer's fork of `microsoft/winget-pkgs`; do not copy existing
user OAuth credentials into CI. Dispatch `submit: true` (the release caller does
this after successful release). Without the credential, the workflow produces
manifests and explicitly reports that submission did not happen. A successful PR
is still not catalog acceptance: upstream review/validation must complete before
README install/upgrade commands work. No Store account or paid signing certificate
is required, and unsigned installers can still produce OS warnings.

Equivalent local preparation (no submission without `--submit`):

```sh
node scripts/submit-winget-manifest.mjs --tag vX.Y.Z \
  --repository usrivastava92/gtv-desktop-remote --output-dir /tmp/gtv-winget-manifests
```

Add `--submit` only when deliberately requesting a real upstream PR and provide
the dedicated `WINGET_SUBMISSION_TOKEN` through the environment, not CLI arguments.
Public release lookup/download needs no credential. Missing GitHub asset digest
fails closed; publish a verifiable native asset rather than bypass integrity.

### Focused distribution checks

On a machine with free `dpkg-deb` and GPG installed (Ubuntu: `sudo apt install
dpkg-dev gnupg`; macOS: `brew install dpkg gnupg`), run:

```sh
node --test tests/distribution/apt-repository.test.mjs
node --test tests/distribution/winget*.test.mjs
```

APT tests build tiny real DEBs, generate temporary real GPG keys, validate package
and index hashes/sizes, verify both signatures with exported public material, and
reject tampering/invalid metadata/missing secrets. Missing native tools are an
actionable failure, not skipped signing assertions. PR/push distribution CI installs
the free tools and runs `node --test tests/distribution/*.test.mjs`. These checks neither
publish nor establish native app/runtime/TV acceptance.

## Resetting Local App State

Remove saved devices and pairing certificates:

```bash
yarn reset:app
```

Preview what would be removed without deleting anything:

```bash
yarn reset:app:dry-run
```

Saved devices are stored in `<userData>/devices.json`. Each write completes a unique
temporary file in the same directory before atomically replacing the store, so
bootstrap reads see the previous complete list (or an empty list before the first
save) until the new complete list is published. Failed writes or replacements leave
the previous store intact and attempt to remove only their own temporary file;
cleanup failures do not mask the original error. Overlapping writes use separate
temporary files, but this is not a read-modify-write transaction: the last successful
replacement wins.

## Multi-TV provider contract

`src/main/device/tvProvider.ts` is the application-owned protocol boundary.
`TvAdapter` owns the saved-device repository, active/pairing device identity,
serialized lifecycle transitions, discovery aggregation, capabilities and IPC
behavior. Each provider owns discovery, protocol sessions, PIN progression,
credential persistence, key mapping, text input, forget/reset and address
migration. Protocol library types never cross preload into the renderer.

To add a platform:

1. Implement `TvProvider` with a stable `id`, display `name`, explicit capabilities,
   discovery and lifecycle/control methods. Map app `RemoteCommand` values inside
   the provider. Reject unsupported operations rather than substituting commands.
2. Return non-secret reconnect metadata in `providerData`; use its `identifier`
   for stable matching across address changes. Identity is scoped to platform,
   so different providers at the same address remain distinct devices.
3. Return a `PairingStep` from `startPairing`. Each `pair` submission returns the
   next step or `undefined` only when fully paired. `DeviceState.pairing` drives
   instructions, code alphabet and length; after a submission the renderer reads
   bootstrap before deciding whether to connect. Failed sessions are closed;
   retry starts a fresh handshake.
4. Register the provider once in `src/main/main.ts` and add its dependency.
   Bootstrap exposes provider names and optional semantic `icon` metadata from
   `TvProvider` via `ProviderDescriptor`. Tokens are app-owned: `assistant`
   (Google Assistant), `apple`, `fire-tv`, or `tv` (generic). The pairing screen
   resolves the device's provider descriptor and renders bundled SVG artwork;
   missing/unknown tokens or providers use the generic TV icon, not Google
   branding. Historical saved devices without a platform still resolve through
   the Google provider descriptor. No platform-specific pairing or control
   branches are needed. `DiscoveredDevice.source` currently enumerates
   discovery origins, so extend that type for a new origin.
5. Exercise the real protocol path, credential restoration, cancellation,
   unsupported commands and platform identity boundaries. Hardware
   interoperability is a separate acceptance gate.

`platform` omitted in historical records means `google-tv`. Apple/Fire credentials
are separate encrypted files under `<userData>/provider-credentials`, keyed by
provider plus saved-device ID. Atomic replacements use owner-only files and
directories. Persistence awaits Electron's asynchronous `safeStorage` availability,
encryption and decryption APIs; existing encrypted files remain readable. No plaintext
fallback is allowed: unavailable/locked storage and Linux `basic_text` are hard
failures, not successful pairing. Google retains its existing PEM certificate/private-key
store; those files are not encrypted by `safeStorage`. Historical Google devices,
their IDs and credentials must survive upgrade without reset or re-pairing.
`reset:app` and in-app reset remove the new credentials as well.
Apple TV starts a fresh AirPlay/Companion handshake without reading saved credentials
or checking Keychain availability first. Only after both PINs succeed does it request
encrypted persistence; macOS may ask permission to use Keychain at that point.
That OS authorization is not an Apple TV account password. Failure to save remains
an explicit error; credentials are never silently stored in plaintext.

The multi-TV implementation pins the published npm releases
`@librecontrol/apple-tv@1.0.1` and `@librecontrol/fire-tv@1.1.1` through native
dynamic ESM imports from the CommonJS Electron main process, without local Yarn
patches or package extensions. Apple declares its own `@noble/ciphers` dependency
for portable ChaCha20-Poly1305: Electron's crypto backend does not expose that
cipher through Node `createCipheriv`. The upstream implementation covers pairing
AEAD and Companion frame encryption/decryption while preserving the cipher, AAD,
nonce counters and authentication-tag requirements. Fire adds no runtime transitive
dependencies. Apple requires two successive four-digit decimal PINs, AirPlay then
Companion; Fire requires one four-digit decimal PIN. Google retains one
six-character hexadecimal code (`0–9`, `A–F`). Google microphone behavior is
preserved; Apple/Fire microphone controls are intentionally disabled. Fire has no
volume mapping. Fire HTTPS accepts self-signed receiver certificates by default:
it neither verifies the receiver certificate chain nor pins a receiver certificate.
Use a trusted LAN only; TCP readiness and encrypted transport do not authenticate
the receiver. There is no automatic HTTP fallback. An explicit HTTP provider
setting is unencrypted and is used by the loopback protocol fixture.

DIAL-discovered Fire devices call the library's `launchRemote()` once before each
explicit Pair or Connect intent; discovery and direct/mDNS records never activate
the service. The published Fire library waits for native TCP acceptance after
DIAL HTTP 201, using the remaining configured timeout (default 5 seconds).
Only refused TCP connections are probed again; timers, sockets and abort listeners
are cleaned up on completion, timeout or cancellation. PIN and control requests
are never retried. TCP acceptance is not API authentication or TLS verification;
the native request still performs protocol authentication, without default receiver
certificate verification. DIAL's reported `stopped` state is not a readiness signal.

Discovery is concurrent across providers and isolates provider failures.
Lifecycle transitions, including scans that can migrate identities, are serialized.
An address/identity migration closes any affected active session and clears its
connected state before migrating; reconnect is explicit. This favors safe session
ownership over transparent handover. Apple re-resolves its advertised service
through the library when pairing/connecting; multicast restrictions can therefore
affect connection even after an earlier scan.

### Pinned protocol dependency maintenance

The exact published protocol versions, owned-release preapprovals and `yarn.lock`
are one reviewed dependency change. Apple owns its transitive cipher dependency;
do not reintroduce desktop dependency injection or local protocol patches.
Compare upstream behavior and retain equivalent regressions with each proposed
dependency under Electron, not just stock Node.

- Apple: retain authenticated ChaCha20-Poly1305 pairing and Companion framing,
  including AAD, nonce progression, tag rejection and native ESM loading.
- Apple discovery: retain strict exact-identifier/address target resolution,
  ambiguity/missing-target rejection and the native loopback transport API.
- Fire: retain DIAL-only explicit-intent activation, the remaining-timeout TCP
  readiness wait, ECONNREFUSED-only probing, and timeout/cancel resource cleanup.
  Never retry PIN or control requests.
- Fire discovery: retain co-observed mDNS/SSDP aliases without weakening same-host
  identity matching or activating services during discovery.
- Run immutable dependency installation, typecheck, lint, unit tests, build and
  the complete Electron guardrail; separately repeat physical pairing/reconnect
  checks for both providers. A local receiver is not a substitute for hardware.

## Optional remote reporting

Reporting is not required for startup or TV controls. New profiles default both usage and error preferences to on, even when public keys are blank or services are unavailable. Existing explicit preferences, including `false`, are preserved; missing/corrupt values use the defaults. Missing public build configuration makes the stream unavailable, not the preference off.
Withdrawal disables the runtime stream immediately, ahead of any blocked preference-write queue. A failed save retains the off state for this run and explicitly warns that the old saved opt-in may still apply after restart; persistent withdrawal requires a successful save. Enabling requires successful persistence, and an older pending enable cannot resurrect consent withdrawn in the meantime.

After main compilation, `yarn telemetry:config` writes **only** generated `dist-electron/main/telemetryBuildConfig.js` from public `GTV_POSTHOG_PROJECT_KEY` (PostHog public project token, `phc_…`; never a personal `phx_…` token), `GTV_SENTRY_DSN` (HTTPS hosted `*.sentry.io` DSN), and `GTV_RELEASE_CHANNEL` (`stable`, `beta`, otherwise `unknown`). `yarn build` runs main tsc → writer → Vite; the tracked TypeScript fallback stays empty, so watch development/compile without the writer cannot accidentally enable reporting. Re-run the writer after compilation when changing public keys. Missing keys disable the stream. Never package a private Sentry auth token or add it to the writer allowlist.

Two thin replaceable adapters, not a framework:

- Usage reporting sends the app's first activation, daily activity, successful provider use, and best-effort withdrawal notification directly to PostHog's EU host. A stable random UUID is persisted per profile, survives updates, and is not shared by the installer. It identifies installations, not people; DAU/MAU count distinct installation IDs. There is no session replay, autocapture, or hardware-data collection. No actual PostHog account has been configured or verified, so live PostHog delivery is not claimed.
- Exact `@sentry/electron` **7.14.0** uses an isolated NodeClient, not `sdk.init`: no default integrations, global handlers, Electron IPC/native collector or OpenTelemetry initialization. Only categories/process/release and up to eight canonical app filename/line/column frames (renderer bundles become `renderer.js`), plus bounded enum renderer-exit reasons, are permitted. No arbitrary exception messages, paths, TV data, dumps, breadcrumbs, logs/metrics, replay, traces, outcomes, sessions or enrichment. The Developer plan currently advertises a **30-day lookback**, not a guarantee that all copies/backups are deleted after 30 days. Operators must verify current project terms, retention, access and quotas.

Before enabling Sentry ingestion, enable the project's **Prevent Storing of IP Addresses** setting (`scrubIPAddresses: true`). Sentry can add the sender's IP server-side even when the app omits user data. This must be checked in the actual Sentry project; historical verification does not establish the current setting.

Each app-owned transport allows at most two in-flight requests, a five-second timeout and 16 KiB payloads, with no retries/backlog. Errors are capped at ten/minute. Withdrawal aborts best-effort and invalidates pending generations; delivered bytes cannot be recalled. SDK/network failures must not reject app actions or delay startup/controls. Local logs, metrics and captures are never reporting inputs. Turning usage reporting off makes one final best-effort notification at shutdown; ordinary shutdown sends no usage event.

Hosted Sentry delivery was previously verified using an isolated opt-in app profile. Earlier Aptabase delivery verification is historical only; Aptabase is no longer the active usage provider. Source-map uploads are not enabled. If added deliberately later, use private CI-only `SENTRY_AUTH_TOKEN`, release `gtv-desktop-remote@<appVersion>`, and matching canonical `app:///` filenames. The injected Sentry verification error had no source frames: do not claim production symbolication, native crash coverage or population crash-free rates.

## Debug Telemetry

The app contains command and transport tracing that is useful during debugging.

Current behavior:

- Development runs: telemetry is enabled by default
- Packaged production runs: telemetry is disabled by default
- Packaged debug runs: telemetry can be explicitly enabled

You can enable debug telemetry for a packaged run in either of these ways:

```bash
GTV_REMOTE_DEBUG=1 /path/to/GTV\ Remote.app/Contents/MacOS/GTV\ Remote
```

```bash
/path/to/GTV\ Remote.app/Contents/MacOS/GTV\ Remote --debug
```

You can also use:

```bash
/path/to/GTV\ Remote.app/Contents/MacOS/GTV\ Remote --debug-telemetry
```

Accepted truthy values for `GTV_REMOTE_DEBUG` are:

- `1`
- `true`
- `yes`
- `on`

## Keyboard Input Behavior

The renderer uses a bounded command queue for remote key dispatch.

- Each key press becomes its own queued command
- The queue allows short bursts to be absorbed cleanly
- The queue size is capped at `100`
- Once the queue is full, new key presses are dropped

This is intentional so short navigation bursts remain responsive while sustained input spam is bounded.

Apple TV advertises `home_hold`, mapped to the native library's `homeHold`.
`useHomePress` recognizes keyboard H and pointer holds after 500 ms; the library
then holds the TV/Home key down for 1000 ms. Short gestures send one `home` on
release, while completed holds send one `home_hold` and suppress the later tap.
Pending gestures cancel on blur, pointer cancellation/exit, view/device/settings
changes, disabled controls and unmount. Google TV and Fire TV do not advertise
or accept `home_hold`; their ordinary Home behavior is unchanged.

## Useful Runtime Notes

- The app registers a global tray shortcut: `CmdOrCtrl+Shift+G`
- Saved pairing state lives in the app data directory
- Text input support depends on the capabilities exposed by the current TV app / input surface

### Pairing regression checks

The Android TV bridge constructs the pairing client with a TLS transport error
listener before connecting, so refused connections reject rather than leave the
renderer busy. Failed and cleared pairing sessions close their client.
Certificate-bound hash validation remains enabled.

`src/backend/pairing/__tests__/createPairingClient.test.ts` exercises the actual
client over local TLS: configuration and secret exchange, independently computed
RSA/SHA-256 secret bytes, rejected checksum, refused port, and unanswered request.

```sh
node .yarn/releases/yarn-4.18.1.cjs test src/backend/pairing/__tests__/createPairingClient.test.ts
```

For an Electron smoke check, request pairing with `127.0.0.1` while no service is
listening on port 6467. The failure must clear busy state and allow another attempt.
This checks lifecycle recovery, not real-device compatibility.

To investigate a device-specific certificate-hash failure, collect the client
and TV public certificates from the same failed TLS session, the exact displayed
code, and the TV model/firmware. Public certificates are sufficient; never share
private keys. A screenshot code alone cannot reproduce the certificate-bound hash.

## Repository Notes

- Renderer source: `src/renderer`
- Electron main and preload source: `src/main`
- Shared cross-process types: `src/shared`
- Portable Google mDNS discovery: `src/main/device/discovery.ts` with pinned `bonjour-service`; raw TXT requires no shell-presentation decoding. Instance/host hash inputs, MAC/Cast identities and advertised ports retain existing merge semantics. One three-second concurrent browse closes browsers/sockets on timeout/error/cancel. The inspected Google library API lacks cancellation/error cleanup and changes display-name selection, so it was not used. Production adds no DNS protocol stack. Integration tests use independent loopback DNS responses instead of a `dns-sd` subprocess.
- Packaging output: `release`

## Release Workflow

Releases are produced by the `Release` GitHub Actions workflow
(`.github/workflows/release.yml`), driven by
[semantic-release](https://semantic-release.gitbook.io/) and
[Conventional Commits](https://www.conventionalcommits.org/). Packaging is
handled by `electron-builder`.

### Manual, batched releases

The workflow is **manually triggered** - it no longer fires on every push to
`main`. This lets you batch several commits into a single release instead of
producing a new GitHub Release per commit.

Use the helper script:

```bash
# Preview the next version from commits on origin/main, then prompt before
# triggering the Release workflow on GitHub:
yarn release

# Just preview locally, do not trigger CI:
yarn release:dry-run

# Skip the confirmation prompt (e.g. for use in other automation):
bin/release --yes

# Trigger against a non-main ref:
bin/release --ref some-branch
```

The script will:

1. Verify you are in a clean checkout that is in sync with `origin/<ref>`.
2. List the commits that will be included since the last release tag.
3. Run the release-version resolver locally to compute and display the next
   version using the same analyzer and release rules as semantic-release.
4. Ask for confirmation, then dispatch the `Release` workflow via the `gh`
   CLI (falling back to a REST call if `gh` is unavailable and
   `GH_TOKEN`/`GITHUB_TOKEN` is set).
5. Optionally tail the workflow run with `gh run watch`.

You can also trigger the workflow directly from the GitHub Actions UI
("Run workflow" on the `Release` workflow), but the script is preferred because
it shows the next version and commit list before you commit to publishing.

### Intentional next major: v3.0.0

The intended next manually authorized release from the v2 line is **v3.0.0**,
introducing Apple TV and Fire TV alongside Google TV. This branch prepares that
release; it does not publish it. This is an explicit product-version policy, not
a fabricated `BREAKING CHANGE` or a manual package-version bump.
`scripts/analyze-release-commits.mjs` wraps the normal Conventional Commit analyzer
so eligible new commits after a v2 release select the intended major. The local
resolver, macOS artifact version, semantic-release tag and release-note heading
must agree before publication.

After a reachable v3.0.0 tag, normal rules resume: `fix:`, `perf:` and `refactor:`
select patch; `feat:` selects minor; real breaking changes select major.
Documentation-only changes and no commits after a tag do not independently
release. An untagged repository retains normal initial-version behavior.

The CI `release-preview` job runs `node --test tests/release/version-policy.test.mjs`.
It compares the actual resolver CLI with the actual semantic-release dry-run and
release-notes generator against both repository history and disposable local Git
fixtures, then checks the post-v3 rules. Publication plugins are excluded; there
are no GitHub credentials, API calls, release tags, or comments. Fixture setup tags
exist only in temporary local repositories. CI checks that dry-runs leave refs unchanged.
The production `Release` workflow remains manual-only with the existing actor
allow-list and production-environment approval gates.

### Unreleased v3 implementation changes

- Portable Google mDNS replaces the active `dns-sd` subprocess while retaining remote/Cast/ADB identities and ports. Fire DIAL readiness and credential fail-closed behavior are unchanged.
- Windows x64 NSIS/Ubuntu amd64 DEB targets/icons, portable scripts, tray-independent non-Mac access and manual updates. Native build-only CI never publishes.
- Independent usage/error preferences default on for new profiles, thin PostHog EU/Sentry adapters, public build configuration and bounded failure isolation. No native dumps or raw diagnostic forwarding. PostHog has not been configured or live-verified for this project.
- The existing manually authorized release builds all approved desktop targets, retaining actor/environment approval. Windows is unsigned and needs no paid certificate; Windows/Linux artifacts remain mandatory. Separate WinGet/APT jobs run only after successful app release. No workflow was dispatched here.
- Native installer/runtime, signing/notarization, microphone/privacy prompts, keyring/session and physical-TV interoperability remain unverified for these changes. No physical experiments/publication were performed.

### v3 release acceptance checklist

The checklist records remaining acceptance gates; the partial local results below
are not full release sign-off. Record candidate commit, app version, macOS
version/architecture, TV model/firmware, install method and sanitized evidence for
each run. Physical verification is explicitly deferred by the user. Do not publish
without separate owner authorization; CI is still pending.

Prior PR179 preparation evidence (historical, not verification of subsequent portability/reporting changes):

- Typecheck, formatting and all 473 unit tests across 38 files passed. Lint passed
  with zero errors and 16 existing warnings.
- All eight release-policy tests passed and the resolver selected 3.0.0.
- Both arm64 and x64 v3.0.0 DMG/ZIP builds passed. Bundles are ad-hoc signed,
  **not notarized**. Intel runtime smoke could not run: Rosetta is unavailable
  (`arch -x86_64 /usr/bin/true` failed with `Bad CPU type`).
- Packaged arm64 smoke passed with native Apple/Fire library imports, canonical
  temporary user-data isolation, and a seeded v2 Google record/certificate/key
  preserved byte-for-byte. A UI screenshot was captured and the temporary profile
  removed. After repackaging, the arm64 smoke also passed actual DOM assertions:
  viewport and scroll width both 360 px, no out-of-bounds controls, a long device
  title ellipsized with its full title accessible, and both actions fully visible.
  Retain the smoke report and screenshot with PR review evidence rather than
  relying on temporary local artifact paths. No real TV controls were exercised.
  This smoke used an outer OS loopback sandbox and smoke-only `--no-sandbox` for
  nested Seatbelt compatibility; it does **not** prove normal renderer sandboxing,
  Gatekeeper, or installed updater behavior.
- Homebrew generation parsed with both modern Homebrew and actual upstream
  6.0.1; the real quarantine lifecycle passed. Tap PR
  [#4](https://github.com/usrivastava92/homebrew-tap/pull/4) has green CI; this
  does not establish this application's pending CI result.
- The initial broad local Electron run recorded 80 passed, three failed and 27
  not run; all five new multi-TV scenarios passed. After fixes, targeted runs
  passed `PAIR-INVALID` with real TLS bootstrap (one scenario) and both
  `VOICE-NATIVE` scenarios. The remaining broad-run failure requires the
  operator-assigned `127.0.0.2` macOS loopback prerequisite. These targeted passes
  do not establish a complete guardrail pass; application CI is still pending.

- [ ] Run immutable install, typecheck, lint, format check, unit tests, production
      build, release-policy tests and the complete Electron integration guardrail.
      Record command results and CI run links; do not infer CI success from local runs.
- [ ] Install an actual existing Google-only released package, pair/save a Google
      TV, then upgrade **in place** to the candidate without resetting app state.
      Verify unchanged `GTV Remote` name, bundle ID, installer naming, repository and
      `~/Library/Application Support/GTV Remote` path; preserve saved ID/platform
      defaulting, PEM files, preferences and successful authenticated reconnect.
      Exercise discovered-card body and plus clicks, pairing failures/retry, text,
      microphone, controls, forget and restart without deleting another TV's secrets.
- [ ] On **Intel x64 and Apple Silicon arm64**, install the corresponding DMG and
      ZIP candidate, launch from `/Applications`, and record native Gatekeeper,
      signing/quarantine, tray show/hide/quit, shortcut, Login Item and microphone
      permission behavior. Test upgrade/relaunch and rollback with real installed
      packages; sandbox updater tests do not prove installed-package migration.
- [ ] On physical Apple TV, complete AirPlay then Companion PINs, check failed
      PIN/cancel recovery, macOS Keychain permission/error behavior, restart/token
      reconnect, changed-address discovery and every advertised control/text action.
      Confirm microphone stays disabled. Recheck short Home and held H/mouse Home
      opening Control Center, including blur cancellation without an extra tap.
- [x] On physical Fire TV, discover, complete pairing, connect and use the remote.
      The operator confirmed these flows in the local packaged app.
- [ ] On physical Fire TV, verify cold DIAL discovery without scan activation,
      wrong-PIN/cancel recovery, saved-token reconnect after app restart and every
      advertised control/text action. Confirm volume and microphone stay disabled,
      and switching providers closes the old session. Check native service
      timeout/recovery on the trusted LAN.
- [ ] Check mixed-platform discovery, repeated scans, same-address identity
      separation, address changes, credential ownership and forget/reset behavior;
      confirm Keychain failure never writes plaintext Apple/Fire credentials.
- [ ] Replace or supplement README screenshots with the current candidate's
      platform-labelled discovery, Google pairing, both Apple PIN stages, Fire PIN
      stage, remote capability differences and settings. Capture TV-screen evidence
      for Apple Control Center and Fire controls. Redact codes/secrets and record
      device/firmware; existing screenshots are not v3 verification.
- [ ] Review Fire's unpinned/self-signed TLS trusted-LAN limitation in release
      notes, unsupported features, unresolved issues and evidence gaps. Keep public
      claims narrower than the verified device/firmware matrix.
- [x] The public [GitHub Sponsors page](https://github.com/sponsors/usrivastava92)
      is live; `.github/FUNDING.yml` adds the Sponsor button, and the README links
      to it with a local coffee badge and explains voluntary support.
- [ ] Verify payout readiness separately; it has not been verified. Public page
      availability does not establish payout readiness.
- [ ] Preview the intended v3 version and release notes without dispatching a
      release. Before separately authorized publication, review both architecture
      assets/checksums, updater selection, Homebrew cask generation/tap access and
      release approval gates. Preparing a PR does not authorize publishing.

Historical packaged-app evidence: physical Apple/Fire discovery was observed.
Apple pairing, authenticated reconnect and Home tap/hold dispatch were exercised;
the operator reported Control Center opened on hold, but no TV-screen capture
was taken. The operator also confirmed physical Fire TV pairing, connection and
remote use in the local packaged app. Fire wrong-PIN/cancel recovery, saved-token
reconnect after app restart and the complete control/text matrix remain open,
along with full installed-package/architecture acceptance.

### What CI does on each push

- The `CI` workflow validates install, typecheck, lint, format, and build for
  every push and pull request.
- `Native desktop packages` builds experimental Windows/Linux artifacts on matching runners with focused policy/discovery checks and no publishing capability.
- `Release` stays manual and approval-gated. It builds macOS DMG/ZIP, unsigned Windows x64 NSIS and Ubuntu amd64 DEB, attaches them to the same authorized release and updates Homebrew. Only after success do separate WinGet/APT publishers run; channel setup/failure is not an app build/signing requirement.

### Who can trigger a release

The `Release` workflow is locked down with **two layers**:

1. **Actor allow-list (fast-fail).** The `authorize` job in `release.yml`
   reads `RELEASE_ALLOWED_ACTORS` and fails the run immediately if the
   triggering user is not on the list. Update this env var in the workflow
   file (in a PR you review) to grant or revoke access.
2. **GitHub Environment approval (hard, GitHub-enforced).** Both jobs declare
   `environment: production`. GitHub will pause the run and require an
   approval from a configured reviewer before any build, publish, or
   Homebrew-tap update step runs.

#### One-time setup for the `production` environment

In the repo on GitHub:

1. **Settings → Environments → New environment** → name it `production`.
2. Enable **Required reviewers** and add yourself (and only yourself, or
   whoever should be able to approve releases).
3. Under **Deployment branches and tags**, choose "Selected branches and
   tags" and add `main` (so releases can only be approved from `main`).
4. Move release-sensitive App credentials onto this environment instead of the
   repository-wide secrets:
   - `APP_CLIENT_ID` → **Environment variables** of `production`.
   - `APP_PRIVATE_KEY` → **Environment secrets** of `production`.

   This guarantees the secret is only injected after you click "Approve and
   run", so an unauthorized or accidental dispatch cannot exfiltrate it.

After this setup, the flow for a release is:

1. Someone (you) runs `yarn release` or "Run workflow" in the Actions UI.
2. `authorize` job runs in seconds and either fails (unauthorized) or
   succeeds.
3. The run pauses with a "Review required" banner - GitHub emails the
   reviewer(s).
4. You click **Approve and run** → `build-macos` and `release` proceed and
   publish exactly one GitHub Release for the batched commits.

## Homebrew Cask Releases

Homebrew installation is published through a tap repository. The release workflow
updates `usrivastava92/homebrew-tap` after semantic-release creates a GitHub
release and uploads the arm64 and x64 macOS DMGs.

GitHub download labels identify Apple Silicon (ARM64) or Intel (x64), followed by
DMG or ZIP. These display labels are configured in `.releaserc.json`; artifact
filenames retain their `-mac-arm64` or `-mac-x64` suffixes. Homebrew selects the
download through the cask's `on_arm` and `on_intel` blocks, not GitHub labels.

Required setup:

- Create the tap repository: `usrivastava92/homebrew-tap`.
- Use repository-scoped GitHub App tokens for the source repo and the tap repo.
- Store the App client ID in `APP_CLIENT_ID` and the private key in
  `APP_PRIVATE_KEY`.

The workflow normalizes packaged filenames to the expected `GTV Remote-...`
pattern and computes each DMG's checksum. It passes both checksums to the Node
asset resolver as environment variables, matching uploaded assets by digest first
and architecture-specific filename suffix when a digest match is unavailable.
It then renders `Casks/gtv-desktop-remote.rb` with separate downloads for Apple
Silicon and Intel using:

```bash
yarn homebrew:cask --version 0.8.0 --sha256-arm64 <sha256> --artifact-name-arm64 "GTV Remote-0.8.0-mac-arm64.dmg" --sha256-x64 <sha256> --artifact-name-x64 "GTV Remote-0.8.0-mac-x64.dmg"
```

Users can install the published cask with:

```bash
brew install --cask usrivastava92/tap/gtv-desktop-remote
```

The next legitimate release should verify the GitHub Release, the Homebrew tap
update, and the App token setup before publishing again.

## Recommended Developer Flow

1. `yarn install`
2. `yarn dev`
3. Pair with a real device and verify input behavior
4. Run `yarn typecheck`
5. Run `yarn build`
6. Use `yarn pack` or `yarn dist:mac` when packaging needs to be tested
