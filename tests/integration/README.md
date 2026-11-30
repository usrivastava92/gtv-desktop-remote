# Real Electron functional regression guardrail

Build once, then run the complete guardrail without a live TV:

```sh
corepack enable
yarn install --immutable
yarn playwright install ffmpeg
yarn build
yarn test:integration
```

On Linux, install Xvfb/Xauth, Openbox, `x11-utils`, ZIP/unzip, Electron GTK/NSS/GBM/audio dependencies, `dbus-x11`, `gnome-keyring` and `libsecret-1-0`. Run Openbox, the keyring and Electron in the same Xvfb/D-Bus session with an unlocked Secret Service; `.github/workflows/ci.yml` creates an isolated runtime/data directory and unlocks a real temporary keyring. Xvfb alone has no window manager to handle native minimize/restore. CI waits briefly for Openbox's actual `_NET_SUPPORTING_WM_CHECK` root property via `xprop` before Electron starts and cleans up the WM on exit; the installed DEB smoke uses the same prerequisite. The harness selects `gnome-libsecret`; native successful pairing must save genuinely encrypted credentials. No plaintext, mock encryption or success-case skip is permitted. The `integration` job has no job-level skip condition; the final build depends on it. GitHub's workflow-level skip directives and repository branch-protection settings remain platform controls. `yarn typecheck:integration` checks all runner, fixture and independent emulator TypeScript. The runner pins Playwright 1.64.1, uses Electron from the repository, one worker, no retries and `forbidOnly`. All nested emulator `.spec.ts` files run in this same command.

CI also installs `libsecret-tools` and starts both the keyring and Electron inside the same Xvfb/D-Bus session. After unlocking/creating the login keyring, `gnome-keyring-daemon --start` completes session initialization. A bounded `secret-tool` store/lookup checks the unlocked default collection before Electron starts. The standalone `platform-fixtures/safe-storage.cjs` prerequisite then reports the actual Electron backend and requires `gnome_libsecret`, encryption availability and a native encrypted round-trip before the full suite runs. Each real Linux app launch repeats that assertion so a working standalone probe cannot conceal an application launch with `basic_text`. Only synthetic non-secret probe values are used; no provider credentials or ciphertext are logged.

Playwright 1.64's Electron loader forcibly appends `password-store=basic` after reading command-line arguments, overriding the harness's explicit native backend flag. Linux launches therefore add `platform-fixtures/linux-password-store.cjs` as a second Node preload, after Playwright's loader and before Electron initializes Chromium. It replaces only that `basic` switch with `gnome-libsecret`, leaves the debugger and real application entry unchanged, and never replaces safeStorage APIs. The consumed preload argument pair is removed from application arguments if Electron retains it; raw singleton children inherit the original native password-store flag and do not run Playwright's loader.

After upgrading Playwright, rerun `yarn playwright install ffmpeg`: the runner selects its own encoder revision (1013 in 1.64.0), independently of the repository's Electron version. Electron video capture still uses the real application window and the encoder selected by Playwright; no bundled Playwright browser replaces Electron.

For a focused real Linux CI run, manually dispatch the CI workflow on the branch containing the change:

```sh
gh workflow run ci.yml --ref <branch> -f integration_grep='WINDOW-LIFECYCLE|TRAY-SHOW-HIDE'
```

Only manual dispatch accepts this optional title regex (`yarn test:integration --grep "$INTEGRATION_GREP"`). An empty input and every push/PR run retain the complete mandatory suite.

**Migration fixture boundary:** `DISCOVERY-IDENTITY-MIGRATION` pairs with the actual peer at `127.0.0.1`, stops the app, and edits only the isolated `devices.json` envelope's `.devices` entry to a stale `127.0.0.2` host. After restart, real loopback mDNS advertises the peer at `127.0.0.1`; reconnect must preserve the saved identity and public certificate. No listener binds to `127.0.0.2`, no loopback alias or OS network change is required, and no IPv6 discovery support is implied.

## Boundary and cleanup contract

`app-harness.ts` launches `_electron.launch({args:[repository,...]})`: package.json's actual main entry, actual compiled preload and the built `dist/index.html` renderer. There is no replacement app, adapter, IPC handler, business success stub or dependency codec in the TV emulator. Tests interact with the DOM or `window.gtvRemote`, the production public preload surface. Electron native APIs are used to inspect window state, reserve a conflicting global shortcut and crash the actual renderer.

Every case owns a `mkdtemp` profile below `os.tmpdir()`. `--user-data-dir` and `GTV_INTEGRATION_CONFIG` select it before production stores initialize. Config schemaVersion 1 includes pairingPort, remotePort, systemStatePath, dialogStatePath and loopback nativeDiscovery endpoints. Runtime rejects packaged use, non-temporary profiles, paths outside the profile, non-loopback endpoints and foreign renderer IPC. The obsolete discovery subprocess configuration has been removed.

Integration configuration optionally accepts `discoveryPlatforms: string[]`. Entries must name registered providers. Omission preserves the Google regression suite's `['google-tv']` discovery scope; an empty list disables discovery, while explicit lists select real provider discovery implementations. This setting does not remove providers or replace pairing, connection, or command transports: saved Apple/Fire devices remain usable in isolated wire tests. Production scans all registered providers. Google fixture discovery tests do not establish Apple/Fire native discovery correctness or physical-device interoperability.

Google, Apple and Fire wire fixtures supply `nativeDiscovery: {mdnsPort, ssdpPort}`. Only integer ports in `1–65535` are accepted; destinations/interfaces cannot be configured. All collectors query/bind `127.0.0.1`; missing endpoints fail closed instead of selecting production multicast. Independent UDP responders advertise actual DNS records, exact identifiers, raw TXT values and service ports; neither resolver nor discovery is stubbed. Google uses the production portable Bonjour collector. Fire UI explicitly selects `['fire-tv']`; production retains native Apple/Fire discovery and Apple's exact-identifier ambiguity checks.

Discovery scan ownership also has a renderer race guard: the help chip is disabled during scanning, and `useDeviceScanner` synchronously owns and coalesces one in-flight Promise across same-turn calls and rerenders. Rejected scans and synchronous bridge throws release that ownership for a subsequent scan. The focused renderer and crypto unit run passed 15 tests, including `src/renderer/__tests__/useDeviceScanner.test.tsx`.

`STARTUP-SINGLETON` launches a real second Electron child with the first main process's application arguments, working directory, isolated profile and integration environment. Playwright strips inherited `NODE_OPTIONS` from its first launch, so the raw child must strip it too; Playwright's debugger/loader arguments are not application arguments and are not replayed. Success requires the original window to be currently visible **and focused**, with exactly one window, plus a normal child exit code of zero. Startup focus/show observations cannot satisfy this assertion after the explicit hide. A `singleton-launch-diagnostics` attachment records allowlisted launch arguments, first-process lock ownership, singleton symlink paths/targets, child exit/signal/error and bounded sanitized stdout/stderr; it never reads credential files or dumps the environment. Environment parity is a driver invariant, not proof of the cause of a native singleton failure.

Pairing first attempts a refused real loopback port. Production generates its own certificate in `<profile>/androidtvremote/<safeKey>.cert.pem` and private key beside it. The harness reads only the public certificate, explicitly trusts it in the emulator, starts TLS listeners and retries. The emulator requires and verifies the app's client certificate; the actual application retains its production `rejectUnauthorized: false` behavior and does not verify the server certificate's trust chain. The real pairing exchange independently binds both certificates' RSA public keys to the six-hex pairing code, and remote access additionally requires successful pairing. Separate independent raw TLS-client tests verify certificates in both directions. No private key, certificate dump or profile dump is attached to results.

The emulator allocates adjacent endpoint pairs in `16000–23999`, below the default automatic TCP client-port ranges on Linux (`32768–60999`) and macOS/Windows (`49152–65535`). Allocation binds the actual TLS listeners; it does not discover ports with `listen(0)` and release a separate probe. An exclusive pair directory under `os.tmpdir()/gtv-emulator-endpoints` remains owned until emulator disposal, including initial pairing refusal, refusal faults and host migration, so concurrent fixture processes cannot allocate a temporarily closed endpoint. Only the fixture's own empty lease directory is removed; unknown/stale leases are never reclaimed. Hosts with a customized automatic client-port range overlapping this pool are outside this fixture contract.

`refuse` destroys established and pre-handshake TCP/TLS sockets, closes both listeners and awaits their close events before returning. Restoring the TV binds the same leased endpoints without retries or suppression of bind failures. A closed `listen(0)` endpoint could become a reconnecting loopback client's source port (or its `TIME_WAIT` endpoint), making the listener's restoration fail with `EADDRINUSE`; the low pool prevents that automatic client-port ownership transition. Refusal still comes from the real OS socket boundary, produces terminal production connect-failure metrics, and recovery must deliver a real key command to the same TV. The existing transport-fault scenario also allocates a second emulator during the refused interval to exercise fixture isolation.

Discovery uses independent loopback UDP DNS responders through the production collectors, not a `dns-sd` subprocess or `GTV_DNS_SD_STATE`. Native system JSON is `{loginSupported:boolean,login:boolean|null,loginGetError?:string,loginSetError?:string,microphone:'granted'|'denied'}`. Native dialog JSON is `{responses:number[],requests:MessageBoxOptions[]}`; queued numbers choose buttons, missing responses fail explicitly and requests are recorded. Native preference precedence and all application decisions run normally; shortcut ownership is real Electron registration.

RESET fixtures the renderer's `window.confirm` OS decision with explicit cancel/confirm responses. Both reset-button clicks, the production handler/preload/IPC, store mutation and credential deletion remain real. CDP-dismissed physical Electron dialogs did not reliably restore native focus, so this case does not claim physical dialog/focus recovery. Cancellation preserves complete device records and the certificate; deletion requires actual absence (`ENOENT`), not an arbitrary filesystem error.

The integration-only main-process `getIntegrationTrayMenu()` observes the same real Electron Menu installed on the real Tray. The harness selects stable native MenuItem IDs (`show-remote`, `hide-remote`, `check-updates`, `quit`) using their actual registered click callbacks. Only physical OS menu selection is simulated; production menu handlers, updater dialogs, state transitions, UI effects and process termination remain live. There is no private app-handler replacement or renderer backdoor.

Chromium's file-backed fake microphone reads a deterministic mono PCM16 WAV, 48 kHz, four seconds, 440 Hz sine at amplitude 0.25. The actual `getUserMedia`, renderer downsampling/PCM encoding, preload/IPC and TLS pipeline run. The TV checks session order, chunk bounds, 8 kHz PCM16LE, RMS and frequency rather than accepting arbitrary nonempty audio.

Negative-only media OS fixtures make `navigator.mediaDevices.getUserMedia` throw a `NotFoundError` or native `AudioContext.resume` reject in explicitly named cases. These model unavailable device/audio-start conditions; no fake successful stream/audio is returned and no app capture/downsampling/voice/business function is replaced. The actual renderer handles errors and cleanup. A real renderer reload removes each negative-only override; the recovery path again uses genuine Chromium `getUserMedia`, the WAV and protocol waveform assertions.

Updater config adds `{releaseApiUrl,installedBundlePath,commandExecutable,relaunchStatePath}`. Releases/downloads are real loopback HTTP. ZIP extraction, backup, directory replacement, rollback and updater-state persistence are real sandbox filesystem operations. `os-tools.cjs` supports ditto/unzip/copy, rm, quarantine-clear metadata and loopback-only external-open metadata, rejects escaping paths/symlinks and records command arguments. Relaunch metadata is `{requested:true,installedBundlePath,version}`; the subsequent actual app launch reads installed Info.plist version. Fixtures never invoke the production GitHub API, `/Applications`, a real browser or OS login preferences. Without an updater provider, integration update checks cannot contact production GitHub.

Teardown closes the actual Electron app, emulator TLS listeners/sockets and loopback HTTP server, then deletes each temporary profile, including on assertion failure. Failure artifacts include renderer screenshots, Playwright trace, video, sanitized protocol state/message summaries and native window-event observations. Native observations record focus/blur/show/hide/close/unresponsive/navigation timestamps, actual default global-shortcut registration and actual Chromium media-permission handler requests; they do not replace app methods. Profiles, WAV/ZIP payloads and credentials are not uploaded. The one-time Playwright ffmpeg dependency install is allowed to fetch an encoder; actual app/test fixture networking remains loopback only.

## Regression invariants

- Voice sessions belong to one live connection. Expired PCM, stop and pending-state queries cannot reconnect an old session. A rejected audio queue still releases capture and backend state; the next recording succeeds in the same renderer.
- Forget removes the device's local certificate/key and closes matching cached sessions, including migrated host identities, without deleting another device's credentials. It does not claim to remove the TV's own pairing records.
- Command counters remain cumulative while recent history stays bounded to 40 records. Delayed admissions and drop bursts cannot evict the active serial send before its terminal accounting.
- Tab and Shift+Tab cancel shortcut capture, restore native shortcut ownership and move focus after asynchronous restoration; deliberate recorder re-entry pauses ownership again.
- Native fixture JSON is published by exclusive sibling-file creation and atomic rename. Failed publication preserves complete prior state and cannot delete a competing file.
- IME metadata is emitted only when negotiated. Restored text setup waits for a real ordered ping response after metadata, not merely connection readiness; stale counters still fail the independent TV oracle.
- Coalescing writes the remote-start and negotiated IME frames together; fragmentation splits the complete transmission. Text acceptance still requires both frames to be decoded and their metadata consumed, rather than merely a successful connection.
- Native quit is checked through the real child-process handle captured while Electron is live. Teardown does not query Playwright's disposed process channel after exit, and setup failures retain sanitized diagnostics.

## Coverage matrix

Scenario IDs below are test title prefixes, not source-wording or screenshot-geometry assertions.

`PAIR-CHECKSUM` enters an independently wrong hexadecimal checksum through the actual renderer and clicks Connect. It requires the visible certificate-hash error, return to the device picker, no transmitted pairing secret and no authorization. Clicking the discovered device again must establish a fresh TLS pairing session with an empty code field; entering that session's correct code must authorize and connect, and clicking Select must change the independent TV model. This checks rendered local-checksum recovery, not physical Streamer firmware interoperability.

`RESET` waits for the renderer's paired-device list to clear and Reset to become enabled after its awaited IPC operation, then checks current and legacy credential deletion. A concurrent bootstrap call can observe the emptied device store before legacy cleanup finishes; it is not a reset-completion signal. The test retains immediate filesystem absence assertions after the actual consumer completion boundary, without sleeps, deletion polling or retries.

| Feature and recovery                                                                                           | Runnable spec / scenario IDs                                                                                                                                                                  | Oracle                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built main/preload/renderer bootstrap, capabilities/status, first-run hint acknowledgement/repeat/interruption | startup.spec.ts: STARTUP-BOOTSTRAP, STARTUP-INTERRUPTED-HINT                                                                                                                                  | Public status, native modal queue and actual acknowledgement file                                                                                                       |
| Singleton, native show/minimize/hide, close/reopen, tray quit and window lifecycle                             | startup.spec.ts: STARTUP-SINGLETON, TRAY-SHOW-HIDE, TRAY-QUIT; preferences.spec.ts: WINDOW-LIFECYCLE                                                                                          | Actual native callbacks/windows; macOS recreates within its process, Windows/Linux quit on last close and retain saved state across fresh launch                        |
| Remote/Cast/ADB discovery, refresh, punctuation/literal values, duplicates                                     | discovery.spec.ts: DISCOVERY-_androidtvremote2._tcp, DISCOVERY-_googlecast._tcp, DISCOVERY-adb                                                                                                | Real loopback DNS responses through production Bonjour collector and rendered labels; Cast plus ADB ports merge                                                         |
| Empty/malformed/error discovery and refresh recovery                                                           | discovery.spec.ts: DISCOVERY-empty, DISCOVERY-malformed, DISCOVERY-error                                                                                                                      | UI emptiness, subsequent real scan                                                                                                                                      |
| Stable MAC, stale saved address migration, credential reuse                                                    | discovery.spec.ts: DISCOVERY-IDENTITY-MIGRATION                                                                                                                                               | Real mDNS/TLS reconnect from isolated stale-host state; saved identity and public certificate preserved; no listener rebind or network alias                            |
| Body/plus pairing, initial refusal, explicit trust, valid certificate-bound six-hex exchange                   | remote.spec.ts: PAIR-body, PAIR-plus                                                                                                                                                          | TLS/model paired authorization and public connected state                                                                                                               |
| Nonhex/invalid/no-session, bad checksum/certificate, rejected secret, missing response, retry/busy recovery    | failures.spec.ts: PAIR-INVALID, PAIR-FAILURE-pairing-reject, PAIR-FAILURE-pairing-silence; security.spec.ts: PAIR-CHECKSUM, PAIR-CERTIFICATE-REJECTION, PAIR-UI-NONHEX                        | Real production rejection and TLS/model authorization                                                                                                                   |
| Save/select/paired reconnect, persistence restart, remove and credential cleanup                               | remote.spec.ts: DEVICE-PERSISTENCE, REMOTE-RECOVERY; failures.spec.ts: RESET                                                                                                                  | Actual process restart, store, cert files and native renderer confirmation                                                                                              |
| Reset cancel/confirm and legacy cleanup                                                                        | failures.spec.ts: RESET                                                                                                                                                                       | Store and isolated historical directories                                                                                                                               |
| All mouse remote directions/select/home/back/media/volume/power                                                | remote.spec.ts: REMOTE-MOUSE                                                                                                                                                                  | Independent bounded TV navigation/media/power model                                                                                                                     |
| Keyboard remote controls and aliases                                                                           | remote.spec.ts: REMOTE-KEYBOARD, REMOTE-KEYBOARD-ALIASES; session.spec.ts: VOICE-KEYBOARD-g, VOICE-KEYBOARD-Enter, VOICE-KEYBOARD-Escape                                                      | Independent key/model state, production command metrics                                                                                                                 |
| Unicode text, empty guard, close, IME counters                                                                 | remote.spec.ts: TEXT-UNICODE                                                                                                                                                                  | TV text/counter model and UI disabled state                                                                                                                             |
| Text transport failure/recovery and negotiated capability absence                                              | session.spec.ts: TEXT-TRANSPORT, WIRE-CAPABILITY-ABSENCE                                                                                                                                      | Real TLS rejection/reconnect and server feature negotiation                                                                                                             |
| Voice waveform/session/rate, mouse start/stop, keyboard hold/release, pending/empty cleanup                    | remote.spec.ts: VOICE-WAVEFORM; session.spec.ts: VOICE-KEYBOARD-*, VOICE-PENDING-EMPTY                                                                                                        | Real PCM signal, independent voice state and public pending state                                                                                                       |
| Voice permission/device/audio-start/protocol-start/transport failure and retry                                 | failures.spec.ts: VOICE-CLEANUP-denied, VOICE-CLEANUP-granted; session.spec.ts: VOICE-TRANSPORT, VOICE-GETUSERMEDIA-DENIAL, VOICE-NATIVE-device-unavailable, VOICE-NATIVE-audio-context-start | Native mic decision, actual Chromium permission refusal, explicit negative-only native browser errors, unanswered protocol offer, TLS disconnect and production cleanup |
| Server app/power/metadata/ping events                                                                          | session.spec.ts: SERVER-METADATA-PING                                                                                                                                                         | TV state and actual inbound transport metric                                                                                                                            |
| Fragmentation/coalescing, corrupt/truncated frames, remote rejection/recovery                                  | failures.spec.ts: WIRE-fragment, WIRE-coalesce, WIRE-invalid-frame, WIRE-truncated-frame, WIRE-remote-reject                                                                                  | Actual independent TLS framing and public state                                                                                                                         |
| Actual queue burst/drop/failed-command/connect-fault metrics and lifecycle                                     | failures.spec.ts: METRICS-BURST, METRICS-FAILURE, METRICS-TRANSPORT-FAULT; remote.spec.ts: REMOTE-MOUSE, REMOTE-RECOVERY                                                                      | Synchronous real DOM event burst, real reconnect refusal/recovery, terminal metrics and bounded TV key count                                                            |
| Settings exclusive view, chord/key-release/shift-digit/persistence, default aliases/platform labels            | preferences.spec.ts: PREF-RECORD, PREF-CANCEL-*, PREF-DEFAULT-ALIASES-LABELS                                                                                                                  | UI and public preference state                                                                                                                                          |
| Cancel Escape/Tab/blur and shortcut restoration                                                                | preferences.spec.ts: PREF-CANCEL-Escape, PREF-CANCEL-Tab, PREF-CANCEL-blur                                                                                                                    | Real Electron shortcut ownership                                                                                                                                        |
| Login OS on/off/unknown/error precedence                                                                       | preferences.spec.ts: PREF-LOGIN-true, PREF-LOGIN-false, PREF-LOGIN-null, PREF-LOGIN-ERROR                                                                                                     | Native state file and public preference result                                                                                                                          |
| Shortcut conflict/disk rollback, renderer crash restoration                                                    | preferences.spec.ts: PREF-CONFLICT, PREF-DISK-ROLLBACK, PREF-CRASH                                                                                                                            | Actual competing registration, actual filesystem write failure and actual renderer process crash                                                                        |
| Background/manual/native-tray update none/available/check failure/no asset/dismiss/Update now                  | updater.spec.ts: UPDATE-CHECK-_, UPDATE-AVAILABLE-DISMISS, UPDATE-TRAY-MANUAL-_, UPDATE-TRAY-INSTALL                                                                                          | Real loopback release requests, installed menu callbacks, native modal choices and production state/files                                                               |
| Historical skipped-version input compatibility                                                                 | updater.spec.ts: UPDATE-LEGACY-SKIP                                                                                                                                                           | Explicit old-state input consumed by production check; not a nonexistent UI skip action                                                                                 |
| Download/install failure/recovery, progress and native disk effects                                            | updater.spec.ts: UPDATE-INSTALL-FAILURE-*, UPDATE-PROGRESS, UPDATE-NATIVE-FAILURE                                                                                                             | Real HTTP/ZIP/copy/files, status subscription and backup                                                                                                                |
| Install/rollback offer/cancel/dismiss/suppress/success/failure                                                 | updater.spec.ts: UPDATE-INSTALL-ROLLBACK, UPDATE-ROLLBACK-FAILURE, UPDATE-ROLLBACK-DISMISS-SUPPRESS                                                                                           | Native modal choices, real backup/restore and persistent suppression                                                                                                    |
| Update/rollback relaunch and next-launch installed metadata; DMG action                                        | updater.spec.ts: UPDATE-RELAUNCH, UPDATE-ROLLBACK-RELAUNCH, UPDATE-DMG                                                                                                                        | Native relaunch/open metadata plus actual new Electron process                                                                                                          |
| Invalid IPC arguments and foreign sender                                                                       | startup.spec.ts: IPC-ARGUMENTS, IPC-UNTRUSTED-SENDER                                                                                                                                          | Production public handlers from actual preload/window                                                                                                                   |
| Independent schema/golden/framing/crypto/TLS/model tests                                                       | emulator/emulator.spec.ts                                                                                                                                                                     | Independent vendored schemas, expected vectors and genuine TLS clients                                                                                                  |

## Narrow fidelity limits and current source boundaries

This is a functional regression guardrail, not a hardware/interoperability guarantee. Real Google TV firmware versions, vendor-specific remote features, network multicast behavior, real Bluetooth/Wi-Fi changes and TV microphone interpretation still require individually targeted physical-device checks. Synthetic wire messages and labels are not user captures.

Physical native dialog appearance/post-dismiss focus recovery, Login Items service writes/permissions, menu-bar placement/physical tray selection, system-wide physical shortcut delivery, TCC/device selection, signed installer/quarantine/Gatekeeper behavior, launching an actually installed signed `.app`, and a browser/DMG mount are native boundaries. Fixtures preserve application choices, execute real installed menu callbacks and assert concrete sandbox disk/relaunch metadata; they do not certify these physical OS effects. Automated tray tests simulate OS selection only, not the underlying application action.

`GoogleTvProvider.capabilities` advertises textInput/powerToggle unconditionally. WIRE-CAPABILITY-ABSENCE tests real reduced server negotiation and recovery, but does not claim the production UI hides text based on Google server negotiation. `TvAdapter` and the renderer enforce each provider's advertised command, text, power and microphone capabilities. The existing updater reads `skippedVersion` compatibility state but has no UI/public writer; UPDATE-LEGACY-SKIP explicitly seeds historical input and does not invent a user-facing skip action. Negative-only missing-device/native-start errors exercise the production capture error path; physical microphone selection/removal still requires a native check. Reachable failures remain hard assertions, never `test.skip`, conditional green tests or business-method mocks.

The adopted [LibreControl 1.0.2](https://github.com/LibreControl/google-tv/releases/tag/1.0.2) retains the immediate text-readiness and connection-lifecycle fixes from 1.0.1 and corrects odd-length RSA modulus encoding without weakening certificate-bound checksum validation. Upstream real-TLS regressions independently derive expected hashes from unsigned JWK integers and separately exercise genuine 2049-bit client and TV certificates; both failed before the fix and passed afterward. Its 31-test suite also covers delayed/nonzero and zero IME metadata, pending-text closure/reconnect and unsupported IME behavior. This desktop suite still uses an ordered transport setup barrier for the restored-capability scenario and exercises the published dependency through the actual Electron application; it does not claim that scenario independently proves the upstream immediate-readiness contract. The reported Streamer hash failure has no same-session certificate/code vector, so this demonstrated RSA defect is not an established diagnosis or resolution of that hardware report.

## Multi-TV providers

`multi-tv.spec.ts` runs the real Fire TV provider and published upstream library
through Electron IPC against an independent loopback HTTP/HTTPS receiver and
separate HTTP DIAL endpoint. It models PIN display/verification, authentication
tokens, status, keyboard state, key events and text. The DIAL case accepts launch
before its native TCP listener starts, covering cold pairing and token-based
reconnect without PIN retries. Assertions also cover activation failure preventing
native requests, credential-free DIAL headers, no activation for direct/mDNS
records, wrong-PIN recovery, cancellation, credential restoration after restart,
Unicode text, unsupported volume/microphone rejection, same-host platform
identities and switching away from an active Fire session.

The receiver is not Fire OS. The rendered Fire case exercises the real native
mDNS parser over loopback UDP, but not physical multicast/SSDP discovery,
DIAL interoperability, certificate trust provisioning, voice or hardware coverage.
The existing `MULTI-TV-APPLE-PIN` negative receiver still covers exact DNS
identity/ports, fresh `/pair-pin-start` despite corrupt saved credentials,
M1/M2, cancellation and explicit M4 rejection of M3. It is not the positive
pairing oracle.

New `apple-tv.spec.ts` acceptance and `emulator/apple-tv-receiver.ts` add an
independent loopback AirPlay HTTP and Companion TCP peer with distinct advertised
ports. `APPLE-SUCCESS` exercises both PINs through the actual Electron UI and
real provider/library: SRP server/client proofs, authenticated encrypted pairing
identities, OS-encrypted credentials, restart and authenticated Companion
reconnect without another PIN, encrypted HID commands, RTI Unicode text/replacement,
and forget/session cleanup. The peer uses Node crypto and its own TLV8, OPACK and
binary-plist codecs, not production encoders or successful provider stubs.
`APPLE-RETRY` asserts wrong-PIN rejection in both stages, second-stage
cancellation, clean retry and separate saved-device credential ownership.
`APPLE-AUTH-tamper`, `APPLE-AUTH-replay` and `APPLE-AUTH-counter` require rejected
encrypted replies to close the session before a key release can complete, then
authenticate a fresh session using the saved credentials.
`tests/unit/main/apple-crypto-vectors.test.ts` pins receiver/library AEAD to
RFC 8439, library Ed25519 to RFC 8032, and checks independently computed SRP
proofs, altered-proof rejection and wrong-PIN rejection.
The SRP checks use an independently implemented peer, not a published HAP SRP
known-answer vector; the published vectors cover AEAD and Ed25519 only.

All five Apple acceptance tests passed in real Electron against the independent
loopback receiver. Synthetic loopback pairing
does not certify physical Apple PIN display, firmware interoperability,
multicast behavior or hardware screen effects.
Production packaged-app discovery was separately observed against
physical Apple TV and Fire TV devices. These fixtures do not perform physical
PIN pairing. Separately, physical Apple pairing and authenticated reconnect were
historically exercised through the packaged app, with renderer H/mouse Home taps,
holds and blur cancellation using native transport. The operator confirmed Home
hold opened Control Center; TV-screen state was not captured. Physical Fire TV
pairing, connection and remote use were also confirmed by the operator in the
packaged app. Fire saved-token reconnect after app restart and the complete
control/text matrix remain unverified. Keychain-unavailable credential behavior
is not exercised by the wire fixture. None of these observations certifies the
complete hardware feature matrix.

### Release evidence boundary

The intended product release is v3.0.0, not a published release or a claim of
completed acceptance. Physical verification is explicitly deferred to the
[release acceptance checklist](../../DEVELOPMENT.md#v3-release-acceptance-checklist).
Keep its hardware, installed-package upgrade, Intel/arm64 native smoke and current
screenshots gates open until the operator records candidate-specific results.

In particular, fixture token restoration is not physical Fire reconnect evidence;
all five Apple two-stage loopback acceptance tests passed, covering successful
pairing/reconnect and authentication failures. This does not replace
candidate-specific physical pairing/reconnect checks. Successful
loopback HTTPS does not authenticate a physical Fire receiver's identity. Fire's
default self-signed/unpinned TLS is a trusted-LAN limitation. Electron OS-encrypted
Apple/Fire credential persistence does not imply the historical Google PEM private
keys are encrypted. Preserve those Google credentials during real package upgrades
and test reconnect without reset or re-pairing.
