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
} = require('./scraper');

const app = express();
app.use(cors());
app.set('trust proxy', true);

const PORT = Number(process.env.PORT) || 7000;
const siteById = Object.fromEntries(sites.map((s) => [s.id, s]));
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SITE_META = {
  mallumv: { name: 'MalluMV', description: 'Malayalam & regional releases from MalluMV — HTTP streams.' },
  dvdplay: { name: 'DVDPlay', description: 'Movies & series mirrors from DVDPlay — HTTP streams.' },
  movienation: { name: 'MovieNation', description: 'Releases from MovieNation — HTTP streams.' },
  pikahd: { name: 'PikaHD', description: 'Anime & releases from PikaHD — HTTP streams.' },
  katmoviehd: { name: 'KatMovieHD', description: 'Releases from KatMovieHD — HTTP streams.' },
};

function getSiteName(site) {
  return SITE_META[site.id]?.name || site.name;
}

function getBaseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}

function buildManifest(baseUrl) {
  const logoPath = [
    path.join(__dirname, 'logo.png'),
    path.join(__dirname, 'assets', 'logo.png'),
  ].find((p) => fs.existsSync(p));

  const catalogs = [];
  for (const s of sites) {
    const siteName = getSiteName(s);
    catalogs.push(
      {
        type: 'movie',
        id: `scrape_${s.id}`,
        name: siteName,
        extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }],
        extraSupported: ['search', 'skip'],
      },
      {
        type: 'series',
        id: `scrape_series_${s.id}`,
        name: `${siteName} Series`,
        extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }],
        extraSupported: ['search', 'skip'],
      }
    );
  }

  return {
    id: 'org.stremio.streamzy',
    version: '4.6.0',
    name: 'Streamzy Streams',
    description: 'All extracted download links as HTTP streams across MalluMV, DVDPlay, MovieNation, PikaHD, and KatMovieHD.',
    ...(logoPath ? { logo: `${baseUrl}/logo.png` } : {}),
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie', 'series'],
    catalogs,
    idPrefixes: ['tt', ...sites.map((s) => `${s.id}:`)],
  };
}

app.get('/manifest.json', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json(buildManifest(getBaseUrl(req)));
});

function qualityRank(q) {
  return ({ '4K': 60, '1440p': 50, '1080p': 40, '720p': 30, HD: 25, '480p': 20, '360p': 10, AUTO: 5 })[q] || 0;
}

function sortStreams(streams) {
  return streams.slice().sort((a, b) => {
    const pa = a.url ? 0 : 1;
    const pb = b.url ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const qd = qualityRank(b.quality) - qualityRank(a.quality);
    if (qd !== 0) return qd;
    return (b.sizeBytes || 0) - (a.sizeBytes || 0);
  });
}

function parseExtra(extraStr) {
  const out = {};
  if (!extraStr) return out;
  for (const part of extraStr.split('&')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    try { out[part.slice(0, eq)] = decodeURIComponent(part.slice(eq + 1)); }
    catch (_) { out[part.slice(0, eq)] = part.slice(eq + 1); }
  }
  return out;
}

async function catalogHandler(req, res) {
  const type = req.params.type;
  const site = siteById[req.params.id.replace(/^scrape_(series_)?/, '')];
  if (!site || (type !== 'movie' && type !== 'series')) return res.json({ metas: [] });

  const extra = { ...parseExtra(req.params.extra), ...req.query };
  const query = typeof extra.search === 'string' ? extra.search.trim() : '';
  const skip = Math.max(0, parseInt(extra.skip, 10) || 0);
  const items = await searchSite(site, query);
  const siteName = getSiteName(site);

  const metas = items.slice(skip, skip + 30).map((it) => ({
    id: `${site.id}:${Buffer.from(it.pageUrl).toString('base64url')}`,
    type,
    name: cleanTitle(it.title, it.pageUrl),
    ...(it.poster && !isBlockedUrl(it.poster) ? { poster: it.poster } : {}),
    description: `${siteName} — ${SITE_META[site.id]?.description || ''}`,
  }));

  res.json({ metas, cacheMaxAge: 120 });
}

app.get('/catalog/:type/:id.json', catalogHandler);
app.get('/catalog/:type/:id/:extra.json', catalogHandler);

app.get('/meta/:type/:id.json', async (req, res) => {
  const raw = decodeURIComponent(req.params.id);
  if (raw.startsWith('tt')) return res.json({ meta: null });
  const sep = raw.indexOf(':');
  const site = siteById[raw.slice(0, sep)];
  if (!site) return res.json({ meta: null });
  const pageUrl = Buffer.from(raw.slice(sep + 1), 'base64url').toString('utf8');
  const name = cleanTitle('', pageUrl);
  const meta = { id: raw, type: req.params.type, name, description: SITE_META[site.id]?.description || '' };
  if (req.params.type === 'series') meta.videos = [{ id: raw, title: name, season: 1, episode: 1 }];
  else meta.behaviorHints = { defaultVideoId: raw };
  res.json({ meta });
});

const _dynamicAllowedHosts = new Set();
function recordHosts(hosts) {
  for (const h of hosts || []) if (h) _dynamicAllowedHosts.add(String(h).toLowerCase());
}

function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function pickBestMatch(items, query) {
  const qTokens = normTitle(query).split(' ').filter((t) => t.length >= 2);
  if (!qTokens.length) return null;
  let best = null;
  let bestScore = 0;
  for (const it of items) {
    const n = normTitle(it.title);
    const score = qTokens.reduce((acc, t) => acc + (n.includes(t) ? 1 : 0), 0);
    if (score > bestScore) { bestScore = score; best = it; }
  }
  return bestScore >= Math.max(1, Math.ceil(qTokens.length * 0.5)) ? best : null;
}

async function extractAcrossSites(sourceSite, pageUrl) {
  const out = [];
  const { streams, responseHosts } = await extractStreams(pageUrl, sourceSite);
  recordHosts(responseHosts);
  streams.forEach((s) => out.push({ ...s, sourceSite: getSiteName(sourceSite) }));

  const query = cleanTitle('', pageUrl);
  const others = sites.filter((s) => s.id !== sourceSite.id && !s.skipInSearch);
  await Promise.allSettled(
    others.map(async (other) => {
      const items = await searchSite(other, query);
      const match = pickBestMatch(items, query);
      if (!match) return;
      const r = await extractStreams(match.pageUrl, other);
      recordHosts(r.responseHosts);
      r.streams.forEach((s) => out.push({ ...s, sourceSite: getSiteName(other) }));
    })
  );

  const seen = new Set();
  return out.filter((s) => {
    const target = s.url || s.externalUrl || s.rawUrl || '';
    if (!target || isBlockedUrl(target)) return false;
    const key = `${s.sourceSite}|${s.mirrorLabel || ''}|${target}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function extractFromImdbId(imdbId, type) {
  const cinemetaType = type === 'series' ? 'series' : 'movie';
  const r = await axios.get(`https://v3-cinemeta.strem.io/meta/${cinemetaType}/${imdbId}.json`, {
    timeout: 8000,
    validateStatus: () => true,
  });
  const meta = r.data?.meta;
  if (!meta?.name) return [];

  const out = [];
  await Promise.allSettled(
    sites.filter((s) => !s.skipInSearch).map(async (site) => {
      const items = await searchSite(site, meta.name);
      const match = pickBestMatch(items, meta.name);
      if (!match) return;
      const extracted = await extractStreams(match.pageUrl, site);
      recordHosts(extracted.responseHosts);
      extracted.streams.forEach((s) => out.push({ ...s, sourceSite: getSiteName(site) }));
    })
  );
  return out;
}

function buildHttpStreamObjects(s, baseUrl) {
  const sourceName = s.sourceSite || 'Streamzy';
  const q = s.quality || 'AUTO';
  const header = cleanTitle(s.releaseTitle || s.mirrorLabel || sourceName, '');
  const detail = [
    s.sourceTag, s.hdrTag, s.codecTag, s.audioTag,
    s.langs ? `[${s.langs}]` : '', s.hasEsub ? 'ESub' : '', s.size || '', s.host || '',
  ].filter(Boolean).join(' • ');
  const bingeGroup = `streamzy-${sourceName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${q.toLowerCase()}`;

  const rawTarget = s.url || s.externalUrl || s.rawUrl;
  if (!rawTarget || isBlockedUrl(rawTarget)) return [];

  const proxyUrl = `${baseUrl}/proxy?url=${encodeURIComponent(rawTarget)}`;
  if (s.url) {
    return [
      {
        name: `${sourceName} • ${q}`,
        title: `${header}\n${detail}\nDirect HTTP`,
        url: s.url,
        behaviorHints: { notWebReady: /\.(m3u8|mkv|avi)/i.test(s.url), bingeGroup },
      },
      {
        name: `${sourceName} PROXY • ${q}`,
        title: `${header}\n${detail}\nHTTP Proxy`,
        url: proxyUrl,
        behaviorHints: { notWebReady: /\.(m3u8|mkv|avi)/i.test(s.url), bingeGroup },
      },
    ];
  }

  // Expose every non-direct download link as an HTTP stream entry via /proxy (follows/streams HTTP response)
  return [
    {
      name: `${sourceName} LINK • ${q}`,
      title: `${header}\n${detail}\nHTTP Link`,
      url: proxyUrl,
      behaviorHints: { notWebReady: true, bingeGroup },
    },
  ];
}

app.get('/stream/:type/:id.json', async (req, res) => {
  try {
    const type = req.params.type;
    if (type !== 'movie' && type !== 'series') return res.json({ streams: [] });
    const raw = decodeURIComponent(req.params.id);
    const baseUrl = getBaseUrl(req);

    let extracted = [];
    if (raw.startsWith('tt')) {
      extracted = await extractFromImdbId(raw, type);
    } else {
      const baseId = raw.split(':').slice(0, 2).join(':');
      const sep = baseId.indexOf(':');
      const site = siteById[baseId.slice(0, sep)];
      if (!site) return res.json({ streams: [] });
      const pageUrl = Buffer.from(baseId.slice(sep + 1), 'base64url').toString('utf8');
      extracted = await extractAcrossSites(site, pageUrl);
    }

    const streams = sortStreams(extracted).flatMap((s) => buildHttpStreamObjects(s, baseUrl));
    res.json({ streams, cacheMaxAge: 1800 });
  } catch (err) {
    console.error('[stream]', err.message);
    res.json({ streams: [] });
  }
});

async function getAllowedHosts() {
  const set = new Set(['archive.org', 'pixeldrain.com', 'pixeldrain.dev', 'gamerxyt.com', 'workers.dev', 'r2.dev', ..._dynamicAllowedHosts]);
  for (const site of sites) {
    for (const h of site.embedHosts || []) set.add(h.toLowerCase());
    for (const seed of site.seeds || []) {
      try { set.add(new URL(seed).hostname.toLowerCase()); } catch (_) {}
    }
  }
  return set;
}

function hostMatches(hostname, allowedSet) {
  const h = String(hostname || '').toLowerCase();
  if (allowedSet.has(h)) return true;
  for (const allowed of allowedSet) if (h.endsWith(`.${allowed}`)) return true;
  return false;
}

app.get('/proxy', async (req, res) => {
  const target = req.query.url;
  if (!target || typeof target !== 'string' || isBlockedUrl(target)) return res.status(400).send('Invalid url');
  let u;
  try { u = new URL(target); } catch (_) { return res.status(400).send('Invalid url'); }

  const allowed = await getAllowedHosts();
  if (!hostMatches(u.hostname, allowed)) return res.status(403).send(`Host not allowed: ${u.hostname}`);

  try {
    const headers = { 'User-Agent': USER_AGENT, Referer: `${u.origin}/`, Accept: '*/*' };
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await axios({
      url: target,
      method: 'GET',
      responseType: 'stream',
      maxRedirects: 8,
      timeout: 45000,
      validateStatus: () => true,
      headers,
    });
    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    upstream.data.pipe(res);
  } catch (_) {
    if (!res.headersSent) res.status(502).send('Upstream error');
  }
});

app.get('/debug/links', async (req, res) => {
  const site = siteById[req.query.site];
  const pageUrl = req.query.url;
  if (!site || !pageUrl) return res.status(400).json({ error: 'site and url required' });
  const { html, finalUrl } = await fetchHtmlWithFallback(pageUrl, { renderJs: site.id === 'katmoviehd' });
  const $ = cheerio.load(String(html || ''));
  const links = [];
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (href && !isBlockedUrl(href)) links.push({ text: text.slice(0, 140), href });
  });
  res.json({ finalUrl, linkCount: links.length, links: links.slice(0, 150) });
});

app.get('/debug/search', async (req, res) => {
  const site = siteById[req.query.site || 'mallumv'];
  if (!site) return res.status(400).json({ error: 'bad site' });
  const items = await searchSite(site, req.query.q || '');
  res.json({ count: items.length, items: items.slice(0, 30) });
});

app.get('/debug/clearcache', (_req, res) => {
  clearCache();
  res.json({ ok: true, cleared: true });
});

app.listen(PORT, '0.0.0.0', () => console.log(`Streamzy addon ready on ${PORT}`));
