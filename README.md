# Streamzy Streams 4.8.3

Streamzy is a Stremio addon with combined title search across the five configured provider catalogs, source-specific catalogs, metadata cards, and HTTP playback for direct media URLs that the operator is authorized to serve.

## What changed in 4.8.3

- Fixed the global-search runtime failure: `server.js` used `withTimeout()` without defining it. Global catalog search and IMDb stream lookup now have a shared timeout helper.
- Synchronized `package.json`, `package-lock.json`, and the manifest version. The mismatched lockfile version could make clean Render installs fail.
- Added `extraSupported` declarations for both global search catalogs and made the Stremio install deep link visible on the landing page.
- Preserved encoded ampersands and other URL-escaped characters in Stremio catalog search terms.
- Queries every configured source independently; one provider outage does not cancel results from the other providers.
- Searches every configured seed mirror (up to `MAX_SEARCH_BASES`) and checks the compact spelling early (for example, `Ray Gunn` and `RayGunn`).
- Adds structured Blogger JSON/JSONP, WordPress REST, Atom/RSS, and generic same-origin HTML title parsing.
- Avoids dropping matching results because a provider omitted reliable movie/series type metadata. Both Stremio catalogs can surface a matching result rather than hiding it.
- Adds a direct-media parser for `<video>`, `<source>`, approved video metadata, and direct media URLs in first-party player configuration.
- Stremio stream objects contain a real `url` and only use direct media files/playlists. HTML download pages and third-party landing pages are not mislabeled as playable streams.
- Supports HLS playlist proxying, relative segment/key rewriting, range headers, upstream redirect validation, and an explicit media-host allowlist.
- Adds regression tests for manifest shape, all-five-source global search isolation, joined title spelling, mirror coverage, and authorized direct-media extraction.

## Install locally

Requirements: Node.js 20.18.1 or newer (the included `.node-version` is 22.16.0).

```bash
npm ci
npm test
npm start
```

Then open:

- `/health` — service and addon version
- `/manifest.json` — Stremio manifest
- `/debug/search-all?q=Ray%20Gunn&type=movie` — combined provider diagnostics
- `/debug/search?site=movienation&q=Ray%20Gunn` — one provider's search diagnostics
- `/debug/status` — provider circuit state
- `/debug/media?site=mallumv&url=https%3A%2F%2F...` — direct-media detection for an authorized provider page

The home page (`/`) includes the `stremio://` install link and a copyable HTTPS manifest URL.

## Render deployment

Use:

- Build command: `npm ci --omit=dev`
- Start command: `npm start`
- Health check path: `/health`

The lockfile root version now matches `package.json`. Do not manually change only one of those files when bumping the release version.

## Search tuning

| Environment variable | Default | Purpose |
|---|---:|---|
| `SEARCH_BUDGET_MS` | `30000` | Per-provider total search budget |
| `MAX_SEARCH_BASES` | `12` | Maximum configured mirror origins attempted |
| `SEARCH_PATH_CAP` | `18` | Search URL cap per mirror |
| `SEARCH_CONCURRENCY` | `18` | Per-provider request concurrency |
| `SEARCH_REQUEST_TIMEOUT_MS` | `3500` | Timeout for one search request |
| `MAX_SEARCH_RENDERER_CALLS` | `3` | Optional rendered-search requests; set `0` to disable |
| `MAX_DOMAIN_PROBES` | `8` | Resolver probe concurrency/cap |
| `DOMAIN_PROBE_TIMEOUT_MS` | `4500` | One domain probe timeout |
| `MEDIA_PAGE_TIMEOUT_MS` | `10000` | Timeout reading a provider title page |

## Authorized media hosts

A provider page can expose direct `.m3u8`, `.mp4`, `.mkv`, `.webm`, `.m4v`, `.mov`, or `.mpd` URLs on its own configured domain. For a CDN that you own or are licensed to proxy, set `ALLOWED_MEDIA_HOSTS` to a comma-separated list of hostnames (no scheme or path), for example:

```text
ALLOWED_MEDIA_HOSTS=media.example.com,cdn.example.com
```

The addon does not unwrap third-party download-host landing pages or bypass logins, captchas, DRM, paywalls, or other access controls. Only direct media URLs from configured provider pages or explicitly approved media hosts are emitted as Stremio streams. Keep the CDN allowlist limited to hosts you control or are authorized to distribute.

## Verification scope

The included automated tests use fixture HTML/JSON and mocked provider requests. They validate route structure, global-search isolation, query matching, parsing, and direct-media filtering. They do **not** prove that every configured domain is currently online, that every title exists in a provider index, or that every media host is compatible with Stremio. Those require live provider credentials/availability and a playback test on the deployed service.
