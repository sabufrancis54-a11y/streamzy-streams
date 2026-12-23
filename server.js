// server.js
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
  searchSiteWithMeta,
  extractStreams,
  clearCache,
  cleanTitle,
  isBlockedUrl,
  fetchHtmlWithFallback,
} = require('./scraper');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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

const SITE_META = {
  mallumv: { name: 'MalluMV', description: 'Malayalam & regional releases from MalluMV — HTTP streams.' },
  dvdplay: { name: 'DVDPlay', description: 'Movies & series mirrors from DVDPlay — HTTP streams.' },
  movienation: { name: 'MovieNation', description: 'Multi-language releases from MovieNation — HTTP streams.' },
  pikahd: { name: 'PikaHD', description: 'HD, series & anime releases from PikaHD — HTTP streams.' },
  katmoviehd: { name: 'KatMovieHD', description: 'Premium releases from KatMovieHD — HTTP streams.' },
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

let _logoCache = { t: 0, path: null };
function findLocalLogo() {
  const now = Date.now();
  if (now - _logoCache.t < 60000) return _logoCache.path;
  const found = LOGO_CANDIDATES.find((p) => fs.existsSync(p)) || null;
  _logoCache = { t: now, path: found };
  return found;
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

function isSiteSkipped(site) {
  return Boolean(site?.disabled || site?.skipInSearch);
}

function buildManifest(baseUrl) {
  const localLogo = findLocalLogo();
  const logoUrl = localLogo ? `${baseUrl}/logo.png` : undefined;

  const catalogs = [];
  for (const s of sites) {
    if (isSiteSkipped(s)) continue;
    const siteName = getSiteName(s);
    catalogs.push(
      { type: 'movie', id: `scrape_${s.id}`, name: siteName, extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }], extraSupported: ['search', 'skip'] },
      { type: 'series', id: `scrape_series_${s.id}`, name: `${siteName} Series`, extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }], extraSupported: ['search', 'skip'] }
    );
  }

  return {
    id: 'org.stremio.streamzy',
    version: '4.6.0',
    name: 'Streamzy Streams',
    description: 'All extracted download links as HTTP streams across MalluMV, DVDPlay, MovieNation, PikaHD & KatMovieHD.',
    ...(logoUrl ? { logo: logoUrl } : {}),
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie', 'series'],
    catalogs,
    idPrefixes: ['tt', ...sites.filter((s) => !isSiteSkipped(s)).map((s) => `${s.id}:`)],
  };
}

app.get('/health', (_req, res) => res.json({ ok: true }));

app.get('/logo.png', (_req, res) => {
  const localLogo = findLocalLogo();
  if (!localLogo) return res.status(404).send('Logo file not found');
  res.setHeader('Content-Type', detectImageMime(localLogo));
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(localLogo).pipe(res);
});

app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json(buildManifest(getBaseUrl(req)));
});

function qualityRank(q) {
  return ({ '4K': 60, '1440p': 50, '1080p': 40, '720p': 30, HD: 25, '480p': 20, SD: 15, '360p': 10, AUTO: 5 })[q] || 0;
}

function sortStreams(streams) {
  return streams.slice().sort((a, b) => {
    const pa = a.url ? 0 : 1;
    const pb = b.url ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const qd = qualityRank(b.quality) - qualityRank(a.quality);
    if (qd !== 0) return qd;
    const sd = (b.sizeBytes || 0) - (a.sizeBytes || 0);
    if (sd !== 0) return sd;
    return String(a.sourceSite || '').localeCompare(String(b.sourceSite || ''));
  });
}

function parseExtra(extraStr) {
  const out = {};
  if (!extraStr) return out;
  for (const part of extraStr.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq === -1) out[part] = '';
    else {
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
  if (!/^https?:\/\//i.test(u) || isBlockedUrl(u)) return USE_LOGO_AS_POSTER_FALLBACK ? logoUrl : undefined;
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
    const site = siteById[req.params.id.replace(/^scrape_(series_)?/, '')];
    if (!site || isSiteSkipped(site)) return res.json({ metas: [], cacheMaxAge: 120 });

    const extra = { ...parseExtra(req.params.extra), ...req.query };
    const query = typeof extra.search === 'string' ? extra.search.trim() : '';
    const skip = Math.max(0, parseInt(extra.skip, 10) || 0);
    const baseUrl = getBaseUrl(req);
    const logoUrl = findLocalLogo() ? `${baseUrl}/logo.png` : undefined;

    const rawItems = await searchSite(site, query);
    const filtered = query
      ? rawItems
      : rawItems.filter((it) => (type === 'series' ? looksLikeSeries(it) : !looksLikeSeries(it)));
    const pool = filtered.length ? filtered : rawItems;

    const metas = pool.slice(skip, skip + 30).map((it) => ({
      id: `${site.id}:${Buffer.from(it.pageUrl).toString('base64url')}`,
      type,
      name: cleanTitle(it.title, it.pageUrl),
      ...(sanitizePoster(it.poster, baseUrl, logoUrl) ? { poster: sanitizePoster(it.poster, baseUrl, logoUrl) } : {}),
      description: `${getSiteName(site)} — ${getSiteDescription(site, type)}`,
    }));

    res.json({ metas, cacheMaxAge: 120 });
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
    const logoUrl = findLocalLogo() ? `${baseUrl}/logo.png` : undefined;

    let title = cleanTitle('', pageUrl);
    let poster = sanitizePoster('', baseUrl, logoUrl);
    try {
      const { html } = await fetchHtmlWithFallback(pageUrl, { renderJs: false, allowRenderer: false });
      const $ = cheerio.load(String(html || ''));
      const rawHeading =
        $('h1, .entry-title, .post-title, .movie-title, .mainTitle').first().text() ||
        $('meta[property="og:title"]').attr('content') ||
        $('title').first().text() ||
        '';
      title = cleanTitle(rawHeading, pageUrl);
      const og = $('meta[property="og:image"]').attr('content') || $('meta[name="twitter:image"]').attr('content') || '';
      poster = sanitizePoster(og, pageUrl, poster) || poster;
    } catch (_) {}

    const meta = { id: raw, type, name: title, ...(poster ? { poster } : {}), description: getSiteDescription(site, type) };
    if (type === 'series') meta.videos = [{ id: raw, title, season: 1, episode: 1 }];
    else meta.behaviorHints = { defaultVideoId: raw };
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
    .replace(
      /\b(true|web-?dl|webrip|hdrip|bluray|bdrip|brrip|dvdrip|predvd|cam|4k|2160p|1080p|720p|480p|hevc|x265|x264|atmos|esub|malayalam|tamil|hindi|telugu|kannada|untouched|season|episode|s\d{1,2}|e\d{1,2}|hq|full\s*movie)\b/gi,
      ' '
    )
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function titleQueryFromUrl(pageUrl) {
  try {
    const segs = new URL(pageUrl).pathname.split('/').filter(Boolean);
    const last = (segs[segs.length - 1] || '').replace(/\.(html?|xhtml|php|aspx?)$/i, '').replace(/[-_]+/g, ' ').trim();
    return normTitle(last).split(' ').filter(Boolean).slice(0, 5).join(' ');
  } catch (_) {
    return '';
  }
}

function scoreCandidates(items, query) {
  const normQ = normTitle(query);
  const qTokens = normQ.split(' ').filter((t) => t.length >= 2);
  if (!qTokens.length) return [];
  const minScore = qTokens.length === 1 ? 2 : qTokens.length * 2;

  return items
    .map((it) => {
      const normItem = normTitle(`${it.title || ''} ${titleQueryFromUrl(it.pageUrl || '')}`);
      const itemTokens = new Set(normItem.split(' ').filter((t) => t.length >= 2));
      let score = 0;
      for (const t of qTokens) if (itemTokens.has(t)) score += 2;
      if (normQ && normItem && (normItem.includes(normQ) || normQ.includes(normItem))) score += 4;
      return { item: it, score, normLen: normItem.length };
    })
    .filter((x) => x.score >= minScore)
    .sort((a, b) => b.score - a.score || a.normLen - b.normLen)
    .map((x) => x.item);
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

const _siteCircuit = new Map();
const CIRCUIT_FAIL_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 3 * 60 * 1000;

function isSiteCoolingDown(siteId) {
  const st = _siteCircuit.get(siteId);
  if (!st) return false;
  if (Date.now() > st.until) { _siteCircuit.delete(siteId); return false; }
  return true;
}

function recordSiteFailure(siteId) {
  const st = _siteCircuit.get(siteId) || { fails: 0, until: 0 };
  st.fails += 1;
  if (st.fails >= CIRCUIT_FAIL_THRESHOLD) st.until = Date.now() + CIRCUIT_COOLDOWN_MS;
  _siteCircuit.set(siteId, st);
}

function recordSiteSuccess(siteId) {
  _siteCircuit.delete(siteId);
}

function curateStreams(streams, { maxExternalPerSite = 60, maxTotal = 300 } = {}) {
  const deduped = [];
  const seen = new Set();
  for (const s of streams || []) {
    const target = s.url || s.externalUrl || '';
    if (!target || isBlockedUrl(target)) continue;
    const key = `${s.sourceSite || ''}|${s.releaseTitle || ''}|${s.mirrorLabel || ''}|${target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(s);
  }

  const bySite = new Map();
  for (const s of deduped) {
    const key = s.sourceSite || 'Streamzy';
    if (!bySite.has(key)) bySite.set(key, []);
    bySite.get(key).push(s);
  }

  const buckets = [];
  for (const [, list] of bySite.entries()) {
    const directs = sortStreams(list.filter((x) => x.url));
    const externals = sortStreams(list.filter((x) => !x.url && x.externalUrl)).slice(0, maxExternalPerSite);
    buckets.push([...directs, ...externals]);
  }

  const curated = [];
  let idx = 0;
  let added = true;
  while (added && curated.length < maxTotal) {
    added = false;
    for (const b of buckets) {
      if (idx < b.length && curated.length < maxTotal) {
        curated.push(b[idx]);
        added = true;
      }
    }
    idx += 1;
  }
  return curated;
}

async function extractAcrossSites(sourceSite, pageUrl) {
  const out = [];
  const sourceLabel = getSiteName(sourceSite);
  try {
    const { streams, responseHosts } = await withTimeout(extractStreams(pageUrl, sourceSite), 35000);
    recordHosts(responseHosts);
    streams.forEach((s) => out.push({ ...s, sourceSite: s.sourceSite || sourceLabel }));
    if (streams.length) recordSiteSuccess(sourceSite.id);
  } catch (err) {
    console.error('[cross] source', sourceSite.id, err.message);
    recordSiteFailure(sourceSite.id);
  }

  const query = titleQueryFromUrl(pageUrl);
  if (query) {
    const others = sites.filter((s) => s.id !== sourceSite.id && !isSiteSkipped(s));
    await Promise.allSettled(
      others.map(async (other) => {
        if (isSiteCoolingDown(other.id)) return;
        try {
          const items = await withTimeout(searchSite(other, query), 12000);
          const matches = scoreCandidates(items, query).slice(0, 2);
          for (const match of matches) {
            const { streams, responseHosts } = await withTimeout(extractStreams(match.pageUrl, other), 24000);
            recordHosts(responseHosts);
            streams.forEach((s) => out.push({ ...s, sourceSite: getSiteName(other) }));
          }
          if (matches.length) recordSiteSuccess(other.id);
        } catch (err) {
          console.error('[cross] other', other.id, err.message);
          recordSiteFailure(other.id);
        }
      })
    );
  }
  return out;
}

function parseImdbStreamId(raw) {
  const parts = String(raw || '').split(':');
  return {
    imdbId: parts[0],
    season: parts[1] ? parseInt(parts[1], 10) || null : null,
    episode: parts[2] ? parseInt(parts[2], 10) || null : null,
  };
}

async function extractFromImdbId(rawId, type) {
  try {
    const { imdbId, season, episode } = parseImdbStreamId(rawId);
    const cinemetaType = type === 'series' ? 'series' : 'movie';
    const r = await axios.get(`https://v3-cinemeta.strem.io/meta/${cinemetaType}/${imdbId}.json`, {
      timeout: 8000,
      validateStatus: () => true,
    });
    const meta = r.data?.meta;
    if (!meta?.name) return [];

    const title = meta.name;
    const year = meta.year || String(meta.releaseInfo || '').slice(0, 4);
    const activeSites = sites.filter((s) => !isSiteSkipped(s));
    const out = [];

    await Promise.allSettled(
      activeSites.map(async (site) => {
        if (isSiteCoolingDown(site.id)) return;
        try {
          const candidates = [];
          const seenPages = new Set();

          const collectForQuery = async (q) => {
            const items = await withTimeout(searchSite(site, q), 11000);
            for (const m of scoreCandidates(items, title)) {
              if (!seenPages.has(m.pageUrl)) {
                seenPages.add(m.pageUrl);
                candidates.push(m);
              }
            }
          };

          await collectForQuery(title);
          if (!candidates.length && year) await collectForQuery(`${title} ${year}`);
          if (!candidates.length && season) await collectForQuery(`${title} S${String(season).padStart(2, '0')}`);

          await Promise.allSettled(
            candidates.slice(0, 2).map(async (match) => {
              const { streams, responseHosts } = await withTimeout(extractStreams(match.pageUrl, site), 24000);
              recordHosts(responseHosts);
              for (const s of streams) {
                out.push({
                  ...s,
                  sourceSite: getSiteName(site),
                  releaseTitle: season && episode
                    ? `${s.releaseTitle || title} • S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
                    : s.releaseTitle || title,
                });
              }
            })
          );
          recordSiteSuccess(site.id);
        } catch (err) {
          console.error('[imdb]', site.id, err.message);
          recordSiteFailure(site.id);
        }
      })
    );
    return out;
  } catch (err) {
    console.error('[imdb] fatal', err.message);
    return [];
  }
}

function buildStreamObjects(s, baseUrl) {
  const sourceName = s.sourceSite || 'Streamzy';
  const q = s.quality || 'AUTO';
  const header = cleanTitle(s.releaseTitle || s.mirrorLabel || sourceName, '');
  const detailLine = [
    s.cbfc, s.sourceTag, s.hdrTag, s.codecTag, s.audioTag,
    s.langs ? `[${s.langs}]` : '', s.hasEsub ? 'ESub' : '', s.size || '', s.host || '',
  ].filter(Boolean).join(' • ');
  const bingeGroup = `streamzy-${sourceName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${q.toLowerCase()}`;
  const rawUrl = s.url || s.externalUrl || '';
  if (!rawUrl || isBlockedUrl(rawUrl)) return [];

  const proxyUrl = `${baseUrl}/proxy?url=${encodeURIComponent(rawUrl)}`;
  if (s.url) {
    let host = '';
    try { host = new URL(s.url).hostname; } catch (_) {}
    const noRefererHosts = /pixeldrain\.(com|dev)|googleusercontent\.com|drive\.google\.com|workers\.dev/i;
    const needsReferer = !noRefererHosts.test(host);

    return [
      {
        name: `${sourceName} • ${q}`,
        title: `${header}\n${detailLine}\nDirect HTTP`,
        url: s.url,
        behaviorHints: {
          notWebReady: true,
          bingeGroup,
          proxyHeaders: {
            request: {
              'User-Agent': USER_AGENT,
              ...(needsReferer && host ? { Referer: `https://${host}/` } : {}),
            },
          },
        },
      },
      {
        name: `${sourceName} PROXY • ${q}`,
        title: `${header}\n${detailLine}\nHTTP Proxy`,
        url: proxyUrl,
        behaviorHints: { notWebReady: true, bingeGroup },
      },
    ];
  }

  return [
    {
      name: `${sourceName} HTTP • ${q}`,
      title: `${header}\n${detailLine}\nHTTP Link`,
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

    const extracted = raw.startsWith('tt')
      ? await extractFromImdbId(raw, type)
      : await (() => {
          const parts = raw.split(':');
          const baseId = parts.length >= 2 ? `${parts[0]}:${parts[1]}` : raw;
          const sep = baseId.indexOf(':');
          const site = siteById[baseId.slice(0, sep)];
          if (!site) return [];
          const pageUrl = Buffer.from(baseId.slice(sep + 1), 'base64url').toString('utf8');
          return extractAcrossSites(site, pageUrl);
        })();

    const curated = curateStreams(extracted);
    const streams = curated.flatMap((s) => buildStreamObjects(s, baseUrl));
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
    'archive.org', 'pixeldrain.com', 'pixeldrain.dev', 'gamerxyt.com', 'workers.dev', 'r2.dev',
    'kmhd.net', 'links.kmhd.me', 'movienation.mom', 'www.movienation.top', 'movienation.top',
  ]);
  for (const site of sites) {
    for (const h of site.embedHosts || []) set.add(h.toLowerCase());
    for (const seed of site.seeds || []) {
      try { set.add(new URL(seed).hostname.toLowerCase()); } catch (_) {}
    }
    try { set.add(new URL(await resolver.resolve(site)).hostname.toLowerCase()); } catch (_) {}
  }
  _allowedCache = { t: now, set };
  return new Set([...set, ..._dynamicAllowedHosts]);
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

  let upstream;
  try {
    const headers = { 'User-Agent': USER_AGENT, Referer: `${u.origin}/`, Accept: '*/*' };
    if (req.headers.range) headers.Range = req.headers.range;
    upstream = await axios({
      url: target,
      method: 'GET',
      responseType: 'stream',
      maxRedirects: 8,
      timeout: 45000,
      validateStatus: () => true,
      headers,
    });
    req.on('close', () => { try { upstream?.data?.destroy?.(); } catch (_) {} });
    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    upstream.data.pipe(res);
  } catch (_) {
    try { upstream?.data?.destroy?.(); } catch (_) {}
    if (!res.headersSent) res.status(502).send('Upstream error');
  }
});

app.get('/debug/links', async (req, res) => {
  const site = siteById[req.query.site];
  const pageUrl = req.query.url;
  if (!site || !pageUrl) return res.status(400).json({ error: 'site and url required' });
  const { html, finalUrl, reason, rendererUsed } = await fetchHtmlWithFallback(pageUrl, { renderJs: site.id === 'katmoviehd', allowRenderer: true });
  const $ = cheerio.load(String(html || ''));
  const links = [];
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (href && !isBlockedUrl(href)) links.push({ text: text.slice(0, 140), href });
  });
  res.json({ htmlLen: String(html || '').length, finalUrl, reason, rendererUsed, linkCount: links.length, links: links.slice(0, 150) });
});

app.get('/debug/search', async (req, res) => {
  const site = siteById[req.query.site || 'mallumv'];
  if (!site) return res.status(400).json({ error: 'bad site' });
  const { items, debug } = await searchSiteWithMeta(site, req.query.q || '');
  res.json({ count: items.length, items: items.slice(0, 30), debug });
});

app.get('/debug/stream', async (req, res) => {
  const imdb = req.query.imdb;
  const type = req.query.type || 'movie';
  if (!imdb) return res.status(400).json({ error: 'imdb required' });
  const extracted = await extractFromImdbId(imdb, type);
  const curated = curateStreams(extracted);
  res.json({ count: curated.length, streams: curated.slice(0, 50) });
});

app.get('/debug/status', (_req, res) => {
  const circuits = {};
  for (const s of sites) {
    circuits[s.id] = { skipInSearch: isSiteSkipped(s), coolingDown: isSiteCoolingDown(s.id), state: _siteCircuit.get(s.id) || null };
  }
  res.json({ ok: true, version: '4.6.0', circuits });
});

app.get('/debug/clearcache', (_req, res) => {
  clearCache();
  _siteCircuit.clear();
  res.json({ ok: true, cleared: true });
});

app.get('/', (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.type('text/plain').send(`Streamzy Streams v4.6.0\nInstall: ${baseUrl}/manifest.json\n`);
});

app.use((_req, res) => res.status(404).send('Not found'));

const server = app.listen(PORT, '0.0.0.0', () => console.log(`Streamzy addon ready on ${PORT}`));
async function shutdown() { server.close(); process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
