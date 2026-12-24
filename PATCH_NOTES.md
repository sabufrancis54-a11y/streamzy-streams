# Streamzy v5.2.0 Patch Notes

- Bumped package version to `5.2.0`.
- Includes `package.json`, `resolver.js`, `search-engine.js`, `render-build.sh`, `puppeteer.config.cjs`, `.gitignore`.
- Apply the `fetchHtmlWithFallback` (403/WAF status & renderer policy) + `unpackPackerJs` guard in `scraper.js`, `5.2.0` manifest version + `normalizeAndShapeStreams` in `server.js`, and keep your `sites.js` in the repo root before pushing.
