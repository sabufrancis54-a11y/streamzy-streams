'use strict';

const express = require('express');
const cors = require('cors');
const axios = require('axios');

const sites = require('./sites');
const resolver = require('./resolver');
const { searchSite, extractStreams, closeBrowser, clearCache } = require('./scraper');

const app = express();
app.use(cors());
app.set('trust proxy', true);

app.use((req, _res, next) => {
  console.log(new Date().toISOString() + ' ' + req.method + ' ' + req.originalUrl);
  next();
});

const PORT = Number(process.env.PORT) || 7000;
const siteById = Object.fromEntries(sites.map((s) => [s.id, s]));

function qualityRank(q) {
  const map = {
    '4K': 60,
    '1440p': 50,
    '1080p': 40,
    '720p': 30,
    'HD': 25,
    '480p': 20,
    'SD': 15,
    '360p': 10,
    'AUTO': 5,
  };
  return map[q] || 0;
}

function sortStreams(streams) {
  return streams.slice().sort((a, b) => {
    const pa = a.url ? 0 : 1;
    const pb = b.url ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const ra = qualityRank(a.quality);
    const rb = qualityRank(b.quality);
    if (ra !== rb) return rb - ra;
    const sa = a.sizeBytes || 0;
    const sb = b.sizeBytes || 0;
    if (sa !== sb) return sb - sa;
    return String(a.sourceSite || '').localeCompare(String(b.sourceSite || ''));
  });
}

const manifest = {
  id: 'org.stremio.streamzy',
  version: '3.6.0',
  name: 'Streamzy Streams',
  description: 'Streams & download links from MalluMV + DVDPlay — source tagged, quality sorted.',
  logo: 'https://upload.wikimedia.org/wikipedia/commons/1/18/Play_icon.svg',
  resources: ['catalog', 'meta', 'stream'],
  types: ['movie'],
  catalogs: sites.map((s) => ({
    type: 'movie',
    id: 'scrape_' + s.id,
    name: s.name,
    extra: [
      { name: 'search', isRequired: false },
      { name: 'skip', isRequired: false },
    ],
  })),
  idPrefixes: ['tt', ...sites.map((s) => s.id + ':')],
};

app.get('/manifest.json', (_req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.json(manifest);
});

function parseExtra(extraStr) {
  const out = {};
  if (!extraStr) return out;
  for (const part of extraStr.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq === -1) {
      out[part] = '';
    } else {
      const k = part.slice(0, eq);
      let v = part.slice(eq + 1);
      try { v = decodeURIComponent(v); } catch (_) {}
      out[k] = v;
    }
  }
  return out;
}

function sanitizePoster(poster, baseUrl) {
  if (!poster || typeof poster !== 'string') return undefined;
  let u = poster.trim();
  if (u.startsWith('//')) u = 'https:' + u;
  if (u.startsWith('/')) u = baseUrl + u;
  if (!/^https?:\/\//i.test(u)) return undefined;
  if (/(logo|icon|favicon|sprite|avatar|placeholder|blank|spacer|\.svg(\?|$))/i.test(u)) {
    return undefined;
  }
  return u;
}

function titleFromPageUrl(pageUrl) {
  try {
    const seg = new URL(pageUrl).pathname.split('/').filter(Boolean).pop() || '';
    return seg
      .replace(/\.(html?|xhtml|php|aspx?)$/i, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Untitled';
  } catch (_) {
    return 'Untitled';
  }
}

async function catalogHandler(req, res) {
  try {
    if (req.params.type !== 'movie') return res.json({ metas: [] });
    const site = siteById[req.params.id.replace(/^scrape_/, '')];
    if (!site) return res.json({ metas: [] });

    const extra = { ...parseExtra(req.params.extra), ...req.query };
    const query = typeof extra.search === 'string' ? extra.search : '';
    const skip = Math.max(0, parseInt(extra.skip, 10) || 0);
    const baseUrl = req.protocol + '://' + req.get('host');

    const items = await searchSite(site, query);
    const metas = items.slice(skip, skip + 30).map((it) => ({
      id: site.id + ':' + Buffer.from(it.pageUrl).toString('base64url'),
      type: 'movie',
      name: it.title || titleFromPageUrl(it.pageUrl),
      poster: sanitizePoster(it.poster, baseUrl),
      description: `${site.name} catalog`,
    }));

    res.json({ metas, cacheMaxAge: 60 });
  } catch (err) {
    console.error('[catalog]', err.message);
    res.json({ metas: [] });
  }
}

app.get('/catalog/:type/:id.json', catalogHandler);
app.get('/catalog/:type/:id/:extra.json', catalogHandler);

app.get('/meta/:type/:id.json', async (req, res) => {
  try {
    if (req.params.type !== 'movie') return res.json({ meta: null });
    const raw = decodeURIComponent(req.params.id);
    if (raw.startsWith('tt')) return res.json({ meta: null });

    const sep = raw.indexOf(':');
    const site = siteById[raw.slice(0, sep)];
    if (!site) return res.json({ meta: null });

    const pageUrl = Buffer.from(raw.slice(sep + 1), 'base64url').toString('utf8');
    res.json({
      meta: {
        id: raw,
        type: 'movie',
        name: titleFromPageUrl(pageUrl),
        description: `${site.name} movie`,
        behaviorHints: { defaultVideoId: raw },
      },
    });
  } catch (err) {
    console.error('[meta]', err.message);
    res.json({ meta: null });
  }
});

function titleQueryFromUrl(pageUrl) {
  try {
    const segs = new URL(pageUrl).pathname.split('/').filter(Boolean);
    const last = (segs[segs.length - 1] || '')
      .replace(/\.(html?|xhtml|php|aspx?)$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    return last.split(' ').slice(0, 3).join(' ');
  } catch (_) { return ''; }
}

function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function pickBestMatch(items, query) {
  const qTokens = new Set(normTitle(query).split(' ').filter((t) => t.length >= 3));
  if (!qTokens.size) return null;
  let best = null;
  let bestScore = 0;
  for (const it of items) {
    const score = normTitle(it.title).split(' ').filter((t) => qTokens.has(t)).length;
    if (score > bestScore) { bestScore = score; best = it; }
  }
  return bestScore >= 1 ? best : null;
}

const _dynamicAllowedHosts = new Set();

function recordHosts(hosts) {
  for (const h of hosts || []) {
    if (h) _dynamicAllowedHosts.add(String(h).toLowerCase());
  }
}

async function extractAcrossSites(sourceSite, pageUrl) {
  const out = [];
  try {
    const { streams, responseHosts } = await extractStreams(pageUrl, sourceSite);
    recordHosts(responseHosts);
    streams.forEach((s) => out.push(Object.assign({}, s, { sourceSite: s.sourceSite || sourceSite.name })));
  } catch (err) {
    console.error('[cross] source', sourceSite.id, err.message);
  }

  const query = titleQueryFromUrl(pageUrl);
  if (query) {
    const others = sites.filter((s) => s.id !== sourceSite.id);
    await Promise.all(others.map(async (other) => {
      try {
        const items = await searchSite(other, query);
        const match = pickBestMatch(items, query);
        if (!match) return;
        const { streams, responseHosts } = await extractStreams(match.pageUrl, other);
        recordHosts(responseHosts);
        streams.forEach((s) => out.push(Object.assign({}, s, { sourceSite: other.name })));
      } catch (err) {
        console.error('[cross]', other.id, err.message);
      }
    }));
  }

  const seen = new Set();
  return out.filter((s) => {
    const key = `${s.sourceSite || ''}|${s.url || s.externalUrl || ''}`;
    if ((!s.url && !s.externalUrl) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function extractFromImdbId(imdbId) {
  try {
    const r = await axios.get(`https://v3-cinemeta.strem.io/meta/movie/${imdbId}.json`, {
      timeout: 6000,
      validateStatus: () => true,
    });
    const title = r.data && r.data.meta && r.data.meta.name;
    if (!title) return [];
    const out = [];
    await Promise.all(sites.map(async (site) => {
      try {
        const items = await searchSite(site, title);
        const match = pickBestMatch(items, title) || items[0];
        if (!match) return;
        const { streams, responseHosts } = await extractStreams(match.pageUrl, site);
        recordHosts(responseHosts);
        streams.forEach((s) => out.push(Object.assign({}, s, { sourceSite: site.name })));
      } catch (_) {}
    }));
    return out;
  } catch (_) {
    return [];
  }
}

function buildStreamObjects(s, baseUrl) {
  const sourceName = s.sourceSite || 'Streamzy';
  const q = s.quality || 'AUTO';
  const tags = [
    s.sourceTag,
    s.hdrTag,
    s.codecTag,
    s.untouched ? 'UNTOUCHED' : '',
    s.audioTag,
    s.langs,
    s.hasEsub ? 'ESub' : '',
    s.size,
    s.host,
  ].filter(Boolean);
  const line1 = `${sourceName} • ${tags.join(' • ') || 'Release'}`;

  if (s.url) {
    const isHls = /\.m3u8/i.test(s.url);
    return [
      {
        name: `${sourceName} • ${q}`,
        title: `${line1}\nDirect stream${isHls ? ' • HLS' : ''}`,
        url: s.url,
        behaviorHints: { notWebReady: isHls },
      },
      {
        name: `${sourceName} PROXY • ${q}`,
        title: `${line1}\nProxied stream${isHls ? ' • HLS' : ''}`,
        url: `${baseUrl}/proxy?url=${encodeURIComponent(s.url)}`,
        behaviorHints: { notWebReady: isHls },
      },
    ];
  }

  if (s.externalUrl) {
    return [{
      name: `${sourceName} DL • ${q}`,
      title: `${line1}\nExternal download link`,
      externalUrl: s.externalUrl,
    }];
  }
  return [];
}

app.get('/stream/:type/:id.json', async (req, res) => {
  try {
    if (req.params.type !== 'movie') return res.json({ streams: [] });
    const raw = decodeURIComponent(req.params.id);
    const baseUrl = req.protocol + '://' + req.get('host');

    let extracted = [];
    if (raw.startsWith('tt')) {
      extracted = await extractFromImdbId(raw);
    } else {
      const sep = raw.indexOf(':');
      const site = siteById[raw.slice(0, sep)];
      if (!site) return res.json({ streams: [] });
      const pageUrl = Buffer.from(raw.slice(sep + 1), 'base64url').toString('utf8');
      extracted = await extractAcrossSites(site, pageUrl);
    }

    const streams = sortStreams(extracted).flatMap((s) => buildStreamObjects(s, baseUrl));
    res.json({ streams, cacheMaxAge: 1800 });
  } catch (err) {
    console.error('[stream]', err.message);
    res.json({ streams: [] });
  }
});

let _allowedCache = { t: 0, set: new Set() };
async function getAllowedHosts() {
  const now = Date.now();
  if (now - _allowedCache.t < 60 * 1000) {
    return new Set([..._allowedCache.set, ..._dynamicAllowedHosts]);
  }
  const set = new Set([
    'archive.org',
    'pixeldrain.com',
    'pixeldrain.dev',
    'hubcloud.one',
    'hubcloud.cx',
    'hubcloud.ink',
    'hubcloud.dad',
    'gadgetsweb.xyz',
    'gamerxyt.com',
    'drive.google.com',
    'drive.usercontent.google.com',
    'video-downloads.googleusercontent.com',
  ]);
  for (const site of sites) {
    for (const seed of site.seeds || []) { try { set.add(new URL(seed).hostname); } catch (_) {} }
    for (const h of site.embedHosts || []) set.add(h.toLowerCase());
    try { set.add(new URL(await resolver.resolve(site)).hostname); } catch (_) {}
  }
  _allowedCache = { t: now, set };
  return new Set([...set, ..._dynamicAllowedHosts]);
}

function hostMatches(hostname, allowedSet) {
  hostname = hostname.toLowerCase();
  if (allowedSet.has(hostname)) return true;
  for (const h of allowedSet) if (hostname.endsWith('.' + h)) return true;
  return false;
}

function rewriteM3u8(text, manifestUrl, proxyBase) {
  let baseUrl;
  try { baseUrl = new URL(manifestUrl); } catch (_) { return text; }

  return text
    .split(/\r?\n/)
    .map((line) => {
      line = line.replace(/URI="([^"]+)"/g, (match, uri) => {
        try {
          const abs = new URL(uri, baseUrl).toString();
          return 'URI="' + proxyBase + '/proxy?url=' + encodeURIComponent(abs) + '"';
        } catch (_) { return match; }
      });
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return line;
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        return proxyBase + '/proxy?url=' + encodeURIComponent(abs);
      } catch (_) { return line; }
    })
    .join('\n');
}

app.get('/proxy', async (req, res) => {
  const target = req.query.url;
  if (!target || typeof target !== 'string') return res.status(400).send('Missing url');
  let u;
  try { u = new URL(target); } catch (_) { return res.status(400).send('Invalid url'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return res.status(400).send('Bad protocol');

  const allowed = await getAllowedHosts();
  if (!hostMatches(u.hostname, allowed)) return res.status(403).send('Host not allowed: ' + u.hostname);

  const proxyBase = req.protocol + '://' + req.get('host');

  try {
    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    };
    if (req.headers.range) headers.Range = req.headers.range;
    headers.Referer = req.headers.referer || ('https://' + u.hostname + '/');

    const upstream = await axios({
      url: target,
      method: 'GET',
      responseType: 'stream',
      maxRedirects: 8,
      timeout: 30000,
      validateStatus: () => true,
      headers,
    });

    const ct = String(upstream.headers['content-type'] || '').toLowerCase();
    const isM3u8 = /\.m3u8(\?|$)/i.test(target) || ct.includes('mpegurl') || ct.includes('m3u8');

    if (isM3u8 && upstream.status < 400) {
      const chunks = [];
      upstream.data.on('data', (c) => chunks.push(c));
      upstream.data.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        res.status(upstream.status);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-store');
        res.send(rewriteM3u8(body, target, proxyBase));
      });
      upstream.data.on('error', () => res.destroy());
      return;
    }

    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');

    upstream.data.pipe(res);
    upstream.data.on('error', () => res.destroy());
    res.on('close', () => upstream.data.destroy());
  } catch (_) {
    if (!res.headersSent) res.status(502).send('Upstream error');
  }
});

app.get('/debug/resolve', async (req, res) => {
  const site = siteById[req.query.site];
  if (!site) return res.status(400).json({ error: 'unknown site', sites: Object.keys(siteById) });
  const fresh = req.query.refresh === '1';
  const base = fresh ? await resolver.refresh(site) : await resolver.resolve(site);
  res.json({ site: site.id, base, seeds: site.seeds, cached: resolver.loadCache()[site.id] || null });
});

app.get('/debug/search', async (req, res) => {
  const site = siteById[req.query.site];
  if (!site) return res.status(400).json({ error: 'unknown site' });
  try {
    const items = await searchSite(site, req.query.q || '');
    res.json({ site: site.id, query: req.query.q || '', count: items.length, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/debug/extract', async (req, res) => {
  const site = siteById[req.query.site];
  if (!site) return res.status(400).json({ error: 'unknown site' });
  const pageUrl = req.query.url;
  if (!pageUrl) return res.status(400).json({ error: 'missing url param' });
  try {
    const { streams, responseHosts } = await extractStreams(pageUrl, site, req.query.fresh === '1');
    recordHosts(responseHosts);
    const sorted = sortStreams(streams);
    res.json({ site: site.id, pageUrl, streamCount: sorted.length, streams: sorted, responseHosts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/debug/cross', async (req, res) => {
  const site = siteById[req.query.site];
  if (!site) return res.status(400).json({ error: 'unknown site' });
  const pageUrl = req.query.url;
  if (!pageUrl) return res.status(400).json({ error: 'missing url param' });
  try {
    const streams = await extractAcrossSites(site, pageUrl);
    const sorted = sortStreams(streams);
    res.json({ site: site.id, pageUrl, count: sorted.length, streams: sorted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/debug/clearcache', (_req, res) => {
  clearCache();
  res.json({ ok: true, cleared: true });
});

app.get('/', (req, res) => {
  res.type('text/plain').send(
    'Streamzy Streams — Stremio addon (v3.6)\n\nInstall URL:\n  ' +
      req.protocol +
      '://' +
      req.get('host') +
      '/manifest.json\n'
  );
});

app.use((_req, res) => res.status(404).send('Not found'));

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log('Addon ready: http://localhost:' + PORT + '/manifest.json');
});

async function shutdown() {
  server.close();
  await closeBrowser();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
