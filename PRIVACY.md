# Reporting privacy

GTV Remote offers separate usage and error reporting. Both are on by default for a new profile and can be turned off independently in Settings. Existing saved choices, including opt-outs, are preserved. A stream is unavailable when its public build key is not configured. Remote-control features work without either stream.

## Usage reporting

When enabled, the app sends PostHog events named `first_activation`, `activity_day`, `provider_used_day`, and `reporting_disabled`. Events contain only the documented event fields: timestamp, app version, coarse operating-system family, release channel, event schema and (for provider use) TV family. They exclude TV identifiers and names.

Each profile receives a stable random installation UUID, stored locally and preserved across app updates. It is not shared by the installer or across separate profiles. The installation ID makes an installation—not a person—distinct. Counts and DAU/MAU therefore represent distinct installation IDs seen during the relevant period, not people or an exact count of installed copies; one person may use multiple profiles/installations, and people may share a profile.

There is no session replay, autocapture, or hardware-data collection. PostHog receives request network metadata, including the request IP address; the application does not put IP addresses in event fields. Usage reporting is configured for PostHog's EU host using a public project token (the `phc_…` project token, not a personal `phx_…` token). Project administrators must disable IP data capture; events include `$geoip_disable: true` to prevent geolocation enrichment. PostHog advertises an EU free tier with up to 1 million events per month and no credit card required; verify current terms before relying on quotas.

Turning usage reporting off aborts pending usage requests and makes one final best-effort `reporting_disabled` notification with the same installation ID. The notification may not arrive, and previously delivered bytes cannot be recalled. Normal shutdown sends no usage event.

## Error reporting

When enabled, Sentry receives sanitized error categories, app-relative stack-frame locations, process, release, and structured renderer-exit information. Arbitrary messages, local paths, TV data, logs, audio, breadcrumbs, session replay, tracing and native crash dumps are excluded. This deliberately limits forensic detail.

Sentry Developer advertises a 30-day lookback; that does not mean all stored copies are deleted after 30 days. Before enabling ingestion, the Sentry project's **Prevent Storing of IP Addresses** setting (`scrubIPAddresses: true`) must be enabled; Sentry may add sender IP server-side otherwise.

## Data boundaries and delivery

Uploaded fields exclude TV IDs, names, IP addresses, model, PIN, token, text, audio, logs, raw paths, and raw exception content. Network endpoints still observe request IP addresses even when they are not included in event payload fields. Vendors may also receive request metadata such as User-Agent.

Reports use bounded in-flight requests, are memory-only, and are best effort; there is no disk-backed queue or automatic retry backlog. Requests have timeouts, and offline reports may be dropped. Turning reporting off aborts unsent work where possible, but cannot recall bytes already sent. If saving a withdrawal fails, that reporting stream stays off for this run and the app warns that the change may not survive restart. Enabling requires successful preference persistence. The app does not collect an uninstall event or an exact census of installed copies.

If source-map uploads are configured, private upload tokens must stay in CI and are never embedded in the app.

## Vendor information

- [PostHog privacy](https://posthog.com/privacy) · [PostHog pricing](https://posthog.com/pricing)
- [Sentry privacy policy](https://sentry.io/privacy/) · [Sentry pricing and retention](https://sentry.io/pricing/) · [Sentry data management](https://docs.sentry.io/platforms/javascript/guides/electron/data-management/)
