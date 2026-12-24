# Streamzy 4.8.1

## Search and provider reliability

This maintenance release keeps the original five providers and the existing per-source catalog IDs while improving discovery and troubleshooting:

- Every configured provider seed is considered (up to `MAX_SEARCH_BASES`, default `8`), not only the first two domains.
- Domain probes run in parallel, reject common challenge pages, and cache only a responding origin.
- Search requests run across all candidate origins with bounded concurrency and per-request timeouts.
- Blogger JSON feeds and JSONP feeds are parsed as structured results.
- WordPress REST search and post responses are parsed as structured results.
- Atom/RSS entries and generic same-origin title links are supported in addition to the existing card selectors.
- Each source returns an independent status and request diagnostics; one provider failure does not cancel the other providers.
- The series catalog no longer hides a relevant result solely because the source omitted season/series keywords in its title.

### Search diagnostics

Use these endpoints after deployment:

```text
/debug/search?site=movienation&q=Mutiny
/debug/search-all?q=Mutiny&type=movie
/debug/search-all?q=Mutiny&type=series
/debug/status
/debug/clearcache
```

`/debug/search` reports the provider status, bases attempted, targets attempted, failed requests, and per-target parser/response diagnostics. `unavailable` means all attempted probes failed; `no-results` means the provider responded but no matching title was discovered.

## Playback and proxy

- Direct media URLs with supported media extensions remain available as direct Stremio streams.
- HLS playlists (`.m3u8`) are offered through the addon proxy first; relative segment and key URIs on the playlist host (and already-approved hosts) are rewritten through the proxy.
- Byte-range headers and the upstream range/content headers are preserved for supported media responses.
- The proxy rejects HTML landing pages instead of passing them off as playable media.
- The `/resolve` route reports a clear 422 response when it cannot identify a direct media URL, rather than redirecting the player to a non-playable HTML page.

This does not guarantee that every provider item can be played. A source page may have no direct media URL, a host may be offline, or the selected media host may require an unsupported application-specific flow. No DRM, captcha, paywall, login, or access-control bypass is implemented. Use only media that you are authorized to access and stream.

## Runtime and tuning

Node.js `>=20.18.1` is required by the locked Cheerio dependency.

| Variable | Default | Purpose |
|---|---:|---|
| `SEARCH_BUDGET_MS` | `22000` | Total search budget for one provider |
| `MAX_SEARCH_BASES` | `8` | Maximum provider domains attempted per search |
| `SEARCH_PATH_CAP` | `6` | Maximum generated search URLs per domain |
| `SEARCH_CONCURRENCY` | `14` | Concurrent search requests per provider |
| `SEARCH_REQUEST_TIMEOUT_MS` | `4500` | Timeout for one search request |
| `MAX_SEARCH_RENDERER_CALLS` | `3` | Optional rendered search requests |
| `MAX_DOMAIN_PROBES` | `8` | Domain candidates probed concurrently |
| `DOMAIN_PROBE_TIMEOUT_MS` | `4500` | Timeout for one domain probe |

Optional renderer environment variables remain supported: `FLARESOLVERR_URL`, `BROWSERLESS_TOKEN`, `BROWSERLESS_URL`, and `SCRAPINGBEE_API_KEY`. Configure them only for services you control or are authorized to use.

## Install and verify

```powershell
npm ci
npm test
npm start
```

Then verify `/health`, `/manifest.json`, and `/debug/search-all?q=Mutiny&type=movie` on the deployed service. The included tests use fixtures and mocked transport; they do not claim live provider availability or playback verification.
