# Optional reporting privacy

GTV Remote offers separate, optional usage and error reporting. Both are off by default and require independent consent. Remote-control features work without either option.

## Usage reporting

When enabled, the app sends Aptabase events named `first_consented_activation`, `activity_day`, and `provider_used_day`. Fields include timestamp, schema version, stable/beta/unknown release channel, a direct-protocol SDK marker, coarse operating-system family, app version, and (for provider events) TV family; they do not include TV identifiers or names. Activity/provider events are daily and use an ephemeral in-memory protocol session that rotates daily.

Aptabase derives a daily identity from request IP address and User-Agent. Its published retention is up to five years, and individual event deletion is unavailable through the service.

## Error reporting

When enabled, Sentry receives sanitized error categories, app-relative stack-frame locations, process, release, and structured renderer-exit information. The app does not send native crash dumps.

Sentry Developer advertises a 30-day lookback; that does not mean all stored copies are deleted after 30 days.

## Data boundaries and delivery

Uploaded fields exclude TV IDs, names, IP addresses, model, PIN, token, text, audio, logs, raw paths, and raw exception content. Network endpoints still observe the request IP address even when it is not included in event payload fields. Vendors may also receive request metadata such as User-Agent.

Reports use bounded in-flight requests, are memory-only, and are best effort; there is no disk-backed queue or automatic retry backlog. Requests have timeouts, and offline reports may be dropped. Turning reporting off aborts unsent work where possible, but cannot recall bytes already sent. If saving a withdrawal fails, that reporting stream stays off for this run and the app warns that the change may not survive restart. Enabling requires successful preference persistence. The app does not collect an uninstall event or an exact census of installed copies.

If source-map uploads are configured, private upload tokens must stay in CI and are never embedded in the app.

## Vendor information

- [Aptabase privacy policy](https://aptabase.com/legal/privacy) · [Aptabase pricing and retention](https://aptabase.com/pricing)
- [Sentry privacy policy](https://sentry.io/privacy/) · [Sentry pricing and retention](https://sentry.io/pricing/)
