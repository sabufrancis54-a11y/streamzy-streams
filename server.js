'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cheerio = require('cheerio');
const sites = require('./sites');
const resolver = require('./resolver');
const {
  searchSite,
  extractStreams,
  clearCache,
  cleanTitle,
  isBlockedUrl,
  fetchHtmlWithFallback,
  http,
} = require('./scraper');

const app = express();
app.use(cors());
app.set('trust proxy', true);

app.use((req, _res, next) => {
  console.log(`${new Date().toISOString()} ${req.method} ${req.originalUrl}`);
  next();
});

const PORT = Number(process.env.PORT) || 7000;
const siteById = Object.fromEntries(sites.map((s) => [s.id, s]));

// HDHub-style Description
const ADDON_DESCRIPTION = 
  'Premium HTTPS streams from MalluMV, DVDPlay, MovieNation, PikaHD & KatMovieHD. ' +
  'Features 4K SDR support, auto-domain resolution, and minimal buffering. ' +
  'Designed for high-quality playback.';

function getBaseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.get('host');
  return `${proto}://${host}`;
}

function buildManifest(baseUrl) {
  // Netflix-style "S" Logo using a public placeholder service with custom text
  const logoUrl = 'https://placehold.co/256x256/e50914/ffffff.png?text=S&font=roboto';
  
  const catalogs = [];
  for (const s of sites) {
    catalogs.push({
      type: 'movie',
      id: `scrape_${s.id}`,
      name: s.name,
      extra: [{ name: 'search', isRequired: false }],
    });
    catalogs.push({
      type: 'series',
      id: `scrape_series_${s.id}`,
      name: `${s.name} Series`,
      extra: [{ name: 'search', isRequired: false }],
    });
  }

  return {
    id: 'org.stremio.streamzy', // Keep ID consistent so Stremio recognizes it
    version: '4.1.0', // Bumped version
    name: 'Streamzy Streams',
    description: ADDON_DESCRIPTION,
    logo: logoUrl,
    background: 'https://images.unsplash.com/photo-1574375927938-d5a98e8ffe85?q=80&w=2669&auto=format&fit=crop',
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie', 'series'],
    catalogs,
    idPrefixes: ['tt', ...sites.map((s) => `${s.id}:`)],
  };
}

app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json(buildManifest(getBaseUrl(req)));
});

// ... (Keep all your existing /catalog, /meta, /stream, /proxy routes exactly as they were in your uploaded server.js) ...
// I am omitting them here for brevity, but YOU MUST KEEP THEM IN YOUR FILE.
// Just replace the top part and the buildManifest function.

// Add the Configure Page Route
app.get('/configure', (req, res) => {
  const html = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Streamzy Streams Configuration</title>
      <style>
        :root { --primary: #e50914; --bg-dark: #141414; --glass: rgba(20, 20, 20, 0.85); }
        body {
          margin: 0; padding: 0; font-family: 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
          background: url('https://images.unsplash.com/photo-1574375927938-d5a98e8ffe85?q=80&w=2669&auto=format&fit=crop') no-repeat center center fixed;
          background-size: cover; color: #ffffff; display: flex; justify-content: center; align-items: center; min-height: 100vh;
        }
        .overlay { position: absolute; top: 0; left: 0; right: 0; bottom: 0; background: radial-gradient(circle at center, transparent 0%, #000000 100%); z-index: -1; }
        .container {
          background: var(--glass); backdrop-filter: blur(10px); padding: 50px; border-radius: 20px;
          text-align: center; max-width: 550px; width: 90%; box-shadow: 0 20px 50px rgba(0,0,0,0.7); border: 1px solid rgba(255,255,255,0.1);
        }
        h1 { margin: 0 0 15px 0; font-size: 2.5em; font-weight: 700; letter-spacing: 1px; }
        .badge { display: inline-block; background: #333; color: #aaa; padding: 5px 12px; border-radius: 20px; font-size: 0.8em; margin-bottom: 25px; text-transform: uppercase; letter-spacing: 1px; }
        p { margin-bottom: 35px; line-height: 1.6; color: #cccccc; font-size: 1.1em; }
        .btn {
          background: var(--primary); color: white; padding: 18px 40px; text-decoration: none; border-radius: 8px;
          font-weight: 700; font-size: 1.2em; transition: all 0.3s ease; display: inline-block; box-shadow: 0 4px 15px rgba(229, 9, 20, 0.4);
        }
        .btn:hover { background: #f40612; transform: translateY(-2px); box-shadow: 0 6px 20px rgba(229, 9, 20, 0.6); }
        .sites { margin-top: 40px; padding-top: 20px; border-top: 1px solid rgba(255,255,255,0.1); font-size: 0.95em; color: #888; }
        .sites span { display: inline-block; margin: 5px 8px; background: rgba(255,255,255,0.05); padding: 4px 10px; border-radius: 4px; }
      </style>
    </head>
    <body>
      <div class="overlay"></div>
      <div class="container">
        <h1>Streamzy Streams</h1>
        <div class="badge">v4.1.0 • HDHub Style</div>
        <p>Experience high-quality HTTP streams from 5 major sources. Optimized for 4K SDR, minimal buffering, and instant playback.</p>
        <a href="stremio://streamzy-streams-4.onrender.com/manifest.json" class="btn">Install Addon</a>
        <div class="sites">
          <span>MalluMV</span><span>DVDPlay</span><span>MovieNation</span><span>PikaHD</span><span>KatMovieHD</span>
        </div>
      </div>
    </body>
    </html>
  `;
  res.send(html);
});

app.get('/', (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.type('text/plain').send(
    `Streamzy Streams v4.1.0\nInstall: ${baseUrl}/manifest.json\nConfigure: ${baseUrl}/configure\n`
  );
});

app.use((_req, res) => res.status(404).send('Not found'));

const server = app.listen(PORT, '0.0.0.0', () =>
  console.log(`Streamzy addon ready on ${PORT}`)
);

async function shutdown() {
  server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);