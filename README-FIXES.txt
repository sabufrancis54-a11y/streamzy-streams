Streamzy 4.7.1 - safe maintenance patch

Changes in this build:
- Candidate matching no longer returns arbitrary top results when no title tokens match.
- Title matching now requires a meaningful token overlap instead of accepting any one shared word.
- IMDb search now lets the year/season fallback run when the first title search has no genuine match.
- The anime-only PikaHD provider is kept out of the generic movie catalog and is not queried for non-anime IMDb metadata.
- PikaHD catalog/meta/stream routes are limited to the series catalog path because Stremio's standard catalog types are movie and series; the provider's source config labels it anime-only.
- Proxy response lifecycle no longer destroys a healthy upstream stream on the incoming request's close event; it preserves range-related headers and handles upstream stream errors.
- Version bumped to 4.7.1.

Important scope note:
The site-specific scraper/extractor code and the external download-host extraction flow have not been modified. This patch does not add scraping, download-link unwrapping, DRM/captcha bypass, or conversion of third-party copyrighted downloads into streams. The existing site-specific extraction behavior therefore remains subject to those providers' availability and terms. The proxy should be used only with media you are authorized to access and stream.

Install:
1. Extract the ZIP.
2. Run: npm ci
3. Run: npm start
4. Open /health and /manifest.json on your deployment to verify the server starts.

Note: Syntax checks passed for server.js, scraper.js, resolver.js, and sites.js. A live integration test against third-party providers was not run.
