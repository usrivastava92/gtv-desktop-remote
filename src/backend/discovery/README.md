# `discovery/` - device discovery

Google discovery lives in `src/main/device/discovery.ts`, using pinned portable
`bonjour-service` rather than an OS subprocess. Raw TXT identities and advertised
ports feed the existing remote/Cast/ADB host merge and saved-ID matching.
Deterministic collector tests cover timeout/cancellation/dedup; integration fixtures
answer real loopback DNS queries without requiring a TV or querying a real NIC.
