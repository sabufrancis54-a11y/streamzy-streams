# Streamzy v6.1.0 Patch Notes

- Bumped `package.json` version to `6.1.0`.
- Added per-host negative path caching (`_deadSearchPaths`) so `/search/{q}` 404s are skipped on subsequent variants.
- Treated high-overlap static latest-uploads dumps as `fallback-feed` (`fallbackFeed: true`) even without explicit "no results" text.
- Added feed-range signature deduplication (`feedRangeSignature`) in archive/pagination probes so static `?page=2` / `?paged=2` echoes are flagged as `duplicate-feed-range` instead of repeating work.
