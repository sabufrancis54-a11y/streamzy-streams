# Streamzy 4.8.0

## Search-engine maintenance build

This build adds a provider-agnostic metadata search layer and two combined Stremio search catalogs:

- `Streamzy Global Movies`
- `Streamzy Global Series & Anime`

Each configured source is queried independently and in parallel. A timeout or error from one source is recorded and does not cancel the other source searches. Combined results are relevance-ranked and deduplicated by normalized title and release year. The existing per-source catalogs remain available for browsing; search is centralized in the two combined catalogs to avoid repeated provider requests and duplicate search cards.

Title matching is shared between the catalog and IMDb candidate-ranking paths. It handles punctuation, Unicode accents and non-Latin scripts, joined/split words (for example `Ray Gunn` / `RayGunn`), small spelling errors, years, season/episode qualifiers, release tags, and alternate-title fields when a source supplies them. Matching has explicit coverage thresholds to avoid returning unrelated results.

`GET /debug/search-all?q=TITLE&type=movie|series` reports per-source match/no-result/failure state, request failures, result counts, elapsed time, and unique matches. Example:

```text
/debug/search-all?q=Ray%20Gunn&type=movie
```

## Scope and limitations

- This is not a promise that every title worldwide exists in the configured sources. Results depend on provider indexes being searchable and accessible.
- The source-specific download-link extraction logic and external download-host resolution code were not expanded in this build. Search listing requests and shared metadata title matching were improved; direct media extraction remains unchanged. No captcha, DRM, paywall, or access-control bypass was added.
- No third-party provider can be assumed available; use `/debug/search-all` to see which sources returned results or failed.
- The global catalogs deduplicate matching title cards across sources and label the source sites found. Each card's stream route remains tied to its selected source page, using the project's existing stream behavior.
- Stremio's standard catalog types here remain `movie` and `series`; anime is grouped under series. Live TV is not implemented.
- The proxy should only be used for media the operator is authorized to access and stream.

## Runtime

Node.js `>=20.18.1` is required by the locked Cheerio dependency. Set `SEARCH_BUDGET_MS` to adjust the per-source search budget (default 18 seconds), and `SEARCH_PATH_CAP` to adjust how many generated search URLs are tried per base (default 8, fetched with bounded concurrency).

```powershell
npm ci
npm test
npm start
```

Then verify `/health` and `/manifest.json`.
