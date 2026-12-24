# Streamzy v6.0.0 Patch Notes

- Bumped `package.json` version to `6.0.0`.
- Updated `search-engine.js`: added `includeArchive` / `broad` second-pass matching (`tier: 'archive' | 'broad'`), stripped `page-XXXX-` slug prefixes, kept strict primary matching.
- Updated `resolver.js`: added `serverError` flag and fast 180s cooldown for `500`/5xx responses (e.g. `mallumv.live`).
- Updated `scraper.js`: preserved `statusCode` in probes, tagged latest-uploads-only responses as `fallback-feed` (`fallbackFeed: true`), added colon-split query variants, preferred primary `dvdplay` mirror for query fan-out, and added archive/pagination probing (`?paged=2`, `?page=2`, `/page/2/`, `/page/3/`, `/category/movies/`, `/category/series/`, `/tag/...`).
- Wire `includeArchive` / `broad` and `6.0.0` in `server.js` before pushing.
