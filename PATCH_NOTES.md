# Streamzy v5.1.0 Patch Notes

- Bumped package/manifest version to `5.1.0`.
- Included `package.json`, `resolver.js`, `render-build.sh`, `puppeteer.config.cjs`, `.gitignore`.
- Reminder: copy your `sites.js` into the repo root before deploying to Render (`server.js` requires `./sites`).
- For `katmoviehd` / `movienation.mom` `403` blocks on Render, set an external renderer env var (`FLARESOLVERR_URL`, `BROWSERLESS_TOKEN`, or `SCRAPINGBEE_API_KEY`).
