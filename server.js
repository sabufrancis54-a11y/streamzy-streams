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
  closeBrowser,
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
const USE_LOGO_AS_POSTER_FALLBACK = process.env.USE_LOGO_AS_POSTER_FALLBACK === '1';
const IN_APP_ONLY = process.env.IN_APP_ONLY !== '0';
const BRIDGE_IN_APP_ONLY = process.env.BRIDGE_IN_APP_ONLY !== '0';

const SITE_META = {
  mallumv: {
    name: 'MalluMV',
    description:
      'Malayalam & regional releases from MalluMV. In-app direct/proxy streams appear when unlocked; pair a debrid or bridge addon for locker-gated titles.',
  },
  dvdplay: {
    name: 'DVDPlay',
    description:
      'Movies & series mirrors from DVDPlay. In-app direct/proxy streams appear when unlocked; pair a debrid or bridge addon for locker-gated titles.',
  },
};

function getSiteName(site) {
  return SITE_META[site.id]?.name || site.name;
}

function getSiteDescription(site, type) {
  const base = SITE_META[site.id]?.description || `${site.name} releases.`;
  return type ? `${base} (${type})` : base;
}

const LOGO_CANDIDATES = [
  path.join(__dirname, 'logo.png'),
  path.join(__dirname, 'logo'),
  path.join(__dirname, 'assets', 'logo.png'),
  path.join(__dirname, 'assets', 'logo'),
  path.join(__dirname, 'logo.jpg'),
  path.join(__dirname, 'assets', 'logo.jpg'),
];

function findLocalLogo() {
  for (const p of LOGO_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function detectImageMime(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const sig = Buffer.alloc(8);
    fs.readSync(fd, sig, 0, 8, 0);
    fs.closeSync(fd);
    if (sig[0] === 0x89 && sig[1] === 0x50 && sig[2] === 0x4e && sig[3] === 0x47) return 'image/png';
    if (sig[0] === 0xff && sig[1] === 0xd8) return 'image/jpeg';
    if (sig[0] === 0x52 && sig[1] === 0x49 && sig[2] === 0x46 && sig[3] === 0x46) return 'image/webp';
  } catch (_) {}
  return 'image/png';
}

function getBaseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.get('host');
  return `${proto}://${host}`;
}

function buildManifest(baseUrl) {
  const localLogo = findLocalLogo();
  const logoUrl = localLogo ? `${baseUrl}/logo.png` : undefined;

  const catalogs = [];
  for (const s of sites) {
    const siteName = getSiteName(s);
    catalogs.push({
      type: 'movie',
      id: `scrape_${s.id}`,
      name: siteName,
      extra: [
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false },
      ],
      extraSupported: ['search', 'skip'],
    });
    catalogs.push({
      type: 'series',
      id: `scrape_series_${s.id}`,
      name: `${siteName} Series`,
      extra: [
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false },
      ],
      extraSupported: ['search', 'skip'],
    });
  }

  return {
    id: 'org.stremio.streamzy',
    version: '3.7.4',
    name: 'Streamzy Streams',
    description:
      'In-app movies & series streams from MalluMV and DVDPlay. Blocks external/social redirects; pair a debrid or bridge addon for locker-gated titles.',
    ...(logoUrl ? { logo: logoUrl } : {}),
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie', 'series'],
    catalogs,
    idPrefixes: ['tt', ...sites.map((s) => `${s.id}:`)],
  };
}

app.get('/logo.png', (_req, res) => {
  const localLogo = findLocalLogo();
  if (!localLogo) return res.status(404).send('Logo file not found');
  res.setHeader('Content-Type', detectImageMime(localLogo));
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(localLogo).pipe(res);
});

app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.json(buildManifest(getBaseUrl(req)));
});

function qualityRank(q) {
  const map = { '4K': 60, '1440p': 50, '1080p': 40, '720p': 30, 'HD': 25, '480p': 20, 'SD': 15, '360p': 10, 'AUTO': 5 };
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

function sanitizePoster(poster, baseUrl, logoUrl) {
  if (!poster || typeof poster !== 'string' || isBlockedUrl(poster)) {
    return USE_LOGO_AS_POSTER_FALLBACK ? logoUrl : undefined;
  }
  let u = poster.trim();
  if (u.startsWith('//')) u = `https:${u}`;
  if (u.startsWith('/')) u = `${baseUrl}${u}`;
  if (!/^https?:\/\//i.test(u) || isBlockedUrl(u)) {
    return USE_LOGO_AS_POSTER_FALLBACK ? logoUrl : undefined;
  }
  if (/(logo|icon|favicon|sprite|avatar|placeholder|blank|spacer|popcorn|\.svg(\?|$))/i.test(u)) {
    return USE_LOGO_AS_POSTER_FALLBACK ? logoUrl : undefined;
  }
  return u;
}

function looksLikeSeries(item) {
  const txt = `${item.title || ''} ${item.pageUrl || ''}`;
  return /\b(season|s\d{1,2}|ep\.?\s*\d+|episode|series|web\s*series|tv\s*show|complete)\b/i.test(txt);
}

async function catalogHandler(req, res) {
  try {
    const type = req.params.type;
    if (type !== 'movie' && type !== 'series') return res.json({ metas: [] });

    const rawCatId = req.params.id.replace(/^scrape_(series_)?/, '');
    const site = siteById[rawCatId];
    if (!site) return res.json({ metas: [] });

    const extra = { ...parseExtra(req.params.extra), ...req.query };
    const query = typeof extra.search === 'string' ? extra.search.trim() : '';
    const skip = Math.max(0, parseInt(extra.skip, 10) || 0);
    const baseUrl = getBaseUrl(req);
    const logoUrl = buildManifest(baseUrl).logo;

    const rawItems = await searchSite(site, query);
    const filtered = query
      ? rawItems
      : rawItems.filter((it) => (type === 'series' ? looksLikeSeries(it) : !looksLikeSeries(it)));
    const pool = filtered.length ? filtered : rawItems;

    const siteName = getSiteName(site);
    const siteDesc = getSiteDescription(site, type);

    const metas = pool.slice(skip, skip + 30).map((it) => {
      const name = cleanTitle(it.title, it.pageUrl);
      const poster = sanitizePoster(it.poster, baseUrl, logoUrl);
      return {
        id: `${site.id}:${Buffer.from(it.pageUrl).toString('base64url')}`,
        type,
        name,
        ...(poster ? { poster } : {}),
        description: `${siteName} — ${siteDesc}`,
      };
    });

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
    const type = req.params.type;
    if (type !== 'movie' && type !== 'series') return res.json({ meta: null });
    const raw = decodeURIComponent(req.params.id);
    if (raw.startsWith('tt')) return res.json({ meta: null });

    const sep = raw.indexOf(':');
    const site = siteById[raw.slice(0, sep)];
    if (!site) return res.json({ meta: null });

    const pageUrl = Buffer.from(raw.slice(sep + 1), 'base64url').toString('utf8');
    const baseUrl = getBaseUrl(req);
    const logoUrl = buildManifest(baseUrl).logo;

    let title = cleanTitle('', pageUrl);
    let poster = sanitizePoster('', baseUrl, logoUrl);

    try {
      const { html } = await fetchHtmlWithFallback(pageUrl, { renderJs: false });
      const $ = cheerio.load(String(html || ''));
      const rawHeading =
        $('h1, .entry-title, .post-title, .movie-title').first().text() ||
        $('meta[property="og:title"]').attr('content') ||
        $('title').first().text() ||
        '';
      title = cleanTitle(rawHeading.replace(/\s*[-|–]\s*(MalluMV|DVDPlay).*$/i, ''), pageUrl);

      const og =
        $('meta[property="og:image"]').attr('content') ||
        $('meta[name="twitter:image"]').attr('content') ||
        '';
      const img =
        $('article img, .post img, .entry-content img, img').first().attr('data-src') ||
        $('article img, .post img, .entry-content img, img').first().attr('src') ||
        '';
      poster = sanitizePoster(og || img, pageUrl, poster) || poster;
    } catch (_) {}

    const meta = {
      id: raw,
      type,
      name: title,
      ...(poster ? { poster } : {}),
      description: getSiteDescription(site, type),
    };

    if (type === 'series') {
      meta.videos = [{ id: raw, title, season: 1, episode: 1 }];
    } else {
      meta.behaviorHints = { defaultVideoId: raw };
    }

    res.json({ meta });
  } catch (err) {
    console.error('[meta]', err.message);
    res.json({ meta: null });
  }
});

function normTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/\b(true|web-?dl|webrip|hdrip|bluray|bdrip|dvdrip|predvd|cam|4k|2160p|1080p|720p|480p|hevc|x265|x264|atmos|esub|malayalam|tamil|hindi|telugu|kannada|untouched|season|episode|s\d{1,2}|e\d{1,2})\b/gi, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function titleQueryFromUrl(pageUrl) {
  try {
    const segs = new URL(pageUrl).pathname.split('/').filter(Boolean);
    const last = (segs[segs.length - 1] || '')
      .replace(/\.(html?|xhtml|php|aspx?)$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    return normTitle(last).split(' ').filter(Boolean).slice(0, 4).join(' ');
  } catch (_) {
    return '';
  }
}

function pickBestMatch(items, query) {
  const normQ = normTitle(query);
  const qTokens = new Set(normQ.split(' ').filter((t) => t.length >= 2));
  if (!qTokens.size) return null;
  let best = null;
  let bestScore = 0;
  for (const it of items) {
    const normItem = normTitle(it.title);
    let score = normItem.split(' ').filter((t) => qTokens.has(t)).length;
    if (normQ && normItem && (normItem.includes(normQ) || normQ.includes(normItem))) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return bestScore >= 1 ? best : null;
}

const _dynamicAllowedHosts = new Set();
function recordHosts(hosts) {
  for (const h of hosts || []) if (h) _dynamicAllowedHosts.add(String(h).toLowerCase());
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function extractAcrossSites(sourceSite, pageUrl) {
  const out = [];
  const sourceLabel = getSiteName(sourceSite);
  try {
    const { streams, responseHosts } = await withTimeout(extractStreams(pageUrl, sourceSite), 25000);
    recordHosts(responseHosts);
    streams.forEach((s) => out.push({ ...s, sourceSite: s.sourceSite || sourceLabel }));
  } catch (err) {
    console.error('[cross] source', sourceSite.id, err.message);
  }

  const query = titleQueryFromUrl(pageUrl);
  if (query) {
    const others = sites.filter((s) => s.id !== sourceSite.id);
    await Promise.allSettled(others.map(async (other) => {
      const items = await withTimeout(searchSite(other, query), 10000);
      const match = pickBestMatch(items, query);
      if (!match) return;
      const { streams, responseHosts } = await withTimeout(extractStreams(match.pageUrl, other), 20000);
      recordHosts(responseHosts);
      streams.forEach((s) => out.push({ ...s, sourceSite: getSiteName(other) }));
    }));
  }

  const seen = new Set();
  return out.filter((s) => {
    const target = s.url || s.externalUrl || '';
    if (!target || isBlockedUrl(target)) return false;
    const key = `${s.sourceSite || ''}|${s.mirrorLabel || ''}|${target}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function extractFromImdbId(imdbId, type) {
  try {
    const cinemetaType = type === 'series' ? 'series' : 'movie';
    const r = await axios.get(`https://v3-cinemeta.strem.io/meta/${cinemetaType}/${imdbId}.json`, {
      timeout: 6000,
      validateStatus: () => true,
    });
    const title = r.data && r.data.meta && r.data.meta.name;
    if (!title) return [];
    const out = [];
    await Promise.allSettled(sites.map(async (site) => {
      try {
        const items = await withTimeout(searchSite(site, title), 10000);
        const match = pickBestMatch(items, title);
        if (!match) return;
        const { streams, responseHosts } = await withTimeout(extractStreams(match.pageUrl, site), 20000);
        recordHosts(responseHosts);
        streams.forEach((s) => out.push({ ...s, sourceSite: getSiteName(site) }));
      } catch (_) {}
    }));
    return out;
  } catch (_) {
    return [];
  }
}

function isPlayableMediaUrl(u) {
  if (!u || typeof u !== 'string' || isBlockedUrl(u)) return false;
  if (/^https?:\/\/[^/]*drive\.google\.com\/file\/d\//i.test(u)) return false;
  if (/^https?:\/\/(www\.)?gofile\.io\/d\//i.test(u)) return false;
  if (/hubcloud\.[^/]+\/video\//i.test(u)) return false;
  return (
    /\.(m3u8|mp4|mkv|webm|m4v|mov|mpd)(\?|$)/i.test(u) ||
    /\/api\/file\/|googleusercontent\.com\/|\/stream|\/download|workers\.dev/i.test(u)
  );
}

async function fetchBridgeStreams(type, id) {
  const base = (process.env.EXTERNAL_STREAM_BRIDGE_URL || '').replace(/\/+$/, '');
  if (!base) return [];
  try {
    const r = await axios.get(`${base}/stream/${type}/${encodeURIComponent(id)}.json`, {
      timeout: 8000,
      validateStatus: (s) => s >= 200 && s < 300,
    });
    const list = Array.isArray(r.data?.streams) ? r.data.streams : [];
    return list
      .filter((st) => {
        if (!st || typeof st.url !== 'string') return false;
        if (isBlockedUrl(st.url)) return false;
        return BRIDGE_IN_APP_ONLY ? isPlayableMediaUrl(st.url) : true;
      })
      .map((st) => ({
        sourceSite: st.name || 'Bridge',
        releaseTitle: st.title || 'Paired Stream Bridge',
        url: st.url,
        quality: st.quality || 'AUTO',
      }));
  } catch (_) {
    return [];
  }
}

function buildStreamObjects(s, baseUrl) {
  const sourceName = s.sourceSite || 'Streamzy';
  const q = s.quality || 'AUTO';
  const tags = [
    s.cbfc,
    s.sourceTag,
    s.hdrTag,
    s.codecTag,
    s.untouched ? 'UNTOUCHED' : '',
    s.audioTag,
    s.multiLang ? 'MULTI LANG' : '',
    s.langs ? `[${s.langs}]` : '',
    s.hasEsub ? 'ESub' : '',
    s.size ? `📦 ${s.size}` : '',
    s.host,
  ].filter(Boolean);

  const header = cleanTitle(s.releaseTitle || sourceName, '');
  const detailLine = tags.join(' • ');
  const bingeGroup = `streamzy-${sourceName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${q.toLowerCase()}`;

  if (s.url && isPlayableMediaUrl(s.url)) {
    const isHls = /\.m3u8/i.test(s.url);
    const isMkv = /\.mkv/i.test(s.url);
    const hints = { notWebReady: isHls || isMkv, bingeGroup };
    return [
      {
        name: `${sourceName} • ${q}`,
        title: `${header}\n${detailLine}\nIn-App Direct`,
        url: s.url,
        behaviorHints: hints,
      },
      {
        name: `${sourceName} PROXY • ${q}`,
        title: `${header}\n${detailLine}\nIn-App Proxy`,
        url: `${baseUrl}/proxy?url=${encodeURIComponent(s.url)}`,
        behaviorHints: hints,
      },
    ];
  }

  if (IN_APP_ONLY) return [];

  const extTarget = s.externalUrl || s.url;
  if (extTarget && !isBlockedUrl(extTarget)) {
    return [
      {
        name: `${sourceName} EXT • ${q}`,
        title: `${header}\n${detailLine}\nExternal Mirror`,
        externalUrl: extTarget,
        behaviorHints: { bingeGroup },
      },
    ];
  }
  return [];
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
      const parts = raw.split(':');
      const baseId = parts.length >= 2 ? `${parts[0]}:${parts[1]}` : raw;
      const sep = baseId.indexOf(':');
      const site = siteById[baseId.slice(0, sep)];
      if (!site) return res.json({ streams: [] });
      const pageUrl = Buffer.from(baseId.slice(sep + 1), 'base64url').toString('utf8');
      extracted = await extractAcrossSites(site, pageUrl);
    }

    const bridgeItems = await fetchBridgeStreams(type, raw);
    const combined = [...extracted, ...bridgeItems];
    const streams = sortStreams(combined).flatMap((s) => buildStreamObjects(s, baseUrl));
    res.json({ streams, cacheMaxAge: 1800 });
  } catch (err) {
    console.error('[stream]', err.message);
    res.json({ streams: [] });
  }
});

let _allowedCache = { t: 0, set: new Set() };
async function getAllowedHosts() {
  const now = Date.now();
  if (now - _allowedCache.t < 60 * 1000) return new Set([..._allowedCache.set, ..._dynamicAllowedHosts]);
  const set = new Set([
    'archive.org', 'pixeldrain.com', 'pixeldrain.dev',
    'hubcloud.one', 'hubcloud.cx', 'hubcloud.ink', 'hubcloud.dad', 'hubcloud.mov',
    'gdflix.dev', 'gdflix.dad', 'vikingfile.com',
    'gadgetsweb.xyz', 'gamerxyt.com',
    'drive.google.com', 'drive.usercontent.google.com', 'video-downloads.googleusercontent.com',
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
  for (const h of allowedSet) if (hostname.endsWith(`.${h}`)) return true;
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
    const headers = { 'User-Agent': 'Mozilla/5.0', Referer: req.headers.referer || `https://${u.hostname}/` };
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await axios({
      url: target,
      method: 'GET',
      responseType: 'stream',
      maxRedirects: 8,
      timeout: 30000,
      validateStatus: () => true,
      headers,
    });
    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    }
    upstream.data.pipe(res);
  } catch (_) {
    if (!res.headersSent) res.status(502).send('Upstream error');
  }
});

app.get('/debug/links', async (req, res) => {
  const site = siteById[req.query.site];
  const pageUrl = req.query.url;
  if (!site || !pageUrl) return res.status(400).json({ error: 'site and url required' });
  try {
    const { html } = await fetchHtmlWithFallback(pageUrl, { renderJs: false });
    const $ = cheerio.load(String(html || ''));
    const links = [];
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href');
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      if (href && !isBlockedUrl(href) && (text || /download|drive|gofile|hubcloud|gdflix|vikingfile|mirror|stream|watch/i.test(href))) {
        links.push({ text: text.slice(0, 120), href });
      }
    });
    const imgs = [];
    $('img').each((_, el) => {
      imgs.push({
        src: $(el).attr('src') || '',
        dataSrc: $(el).attr('data-src') || '',
        alt: ($(el).attr('alt') || '').slice(0, 80),
      });
    });
    res.json({ linkCount: links.length, links: links.slice(0, 80), imgs: imgs.slice(0, 25) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/debug/clearcache', (_req, res) => {
  clearCache();
  res.json({ ok: true, cleared: true });
});

app.get('/', (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.type('text/plain').send(`Streamzy Streams v3.7.4\nInstall: ${baseUrl}/manifest.json\n`);
});

app.use((_req, res) => res.status(404).send('Not found'));

const server = app.listen(PORT, '0.0.0.0', () => console.log(`Addon ready on ${PORT}`));
async function shutdown() { server.close(); await closeBrowser(); process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
