// server.js
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cheerio = require('cheerio');

const sites = require('./sites');
const AuthorizedMedia = require('./authorized-media');
const SearchEngine = require('./search-engine');
const {
  searchSite,
  searchSiteWithMeta,
  clearCache,
  cleanTitle,
  decodeHtmlEntities,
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
const MEDIA_PAGE_TIMEOUT_MS = Math.max(3000, Number(process.env.MEDIA_PAGE_TIMEOUT_MS) || 10000);
const siteById = Object.fromEntries(sites.map((s) => [s.id, s]));
const USE_LOGO_AS_POSTER_FALLBACK = process.env.USE_LOGO_AS_POSTER_FALLBACK === '1';
const EXTRA_PROXY_HOSTS = (process.env.ALLOWED_MEDIA_HOSTS || process.env.EXTRA_PROXY_HOSTS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const SITE_META = {
  mallumv: { name: 'MalluMV', description: 'Malayalam & regional releases from MalluMV — direct HTTPS streams.' },
  dvdplay: { name: 'DVDPlay', description: 'Movies & series mirrors from DVDPlay — direct HTTPS streams.' },
  movienation: { name: 'MovieNation', description: 'Multi-language releases from MovieNation — direct HTTPS streams.' },
  pikahd: { name: 'PikaHD', description: 'Anime & series releases from PikaHD — direct HTTPS streams.' },
  katmoviehd: { name: 'KatMovieHD', description: 'Premium releases from KatMovieHD — direct HTTPS streams.' },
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

// Stremio has movie and series types; anime is a content category.
function isAnimeOnlySite(site) {
  return Array.isArray(site?.types) && site.types.includes('anime');
}


function buildManifest(baseUrl) {
  const localLogo = findLocalLogo();
  const logoUrl = localLogo ? `${baseUrl}/logo.png` : undefined;

  const catalogs = [
    {
      type: 'movie',
      id: 'streamzy_global_movie',
      name: 'Streamzy Global Movies',
      extra: [{ name: 'search', isRequired: true }, { name: 'skip', isRequired: false }],
      extraSupported: ['search', 'skip'],
    },
    {
      type: 'series',
      id: 'streamzy_global_series',
      name: 'Streamzy Global Series & Anime',
      extra: [{ name: 'search', isRequired: true }, { name: 'skip', isRequired: false }],
      extraSupported: ['search', 'skip'],
    },
  ];
  for (const s of sites) {
    if (isSiteSkipped(s)) continue;
    const siteName = getSiteName(s);
    catalogs.push({
      type: 'movie',
      id: `scrape_${s.id}`,
      name: isAnimeOnlySite(s) ? `${siteName} Anime Movies` : siteName,
      // Per-source catalogs remain browseable; search is centralized in the
      // combined catalogs below to avoid duplicated Stremio search cards.
      extra: [{ name: 'skip', isRequired: false }],
      extraSupported: ['skip'],
    });
    catalogs.push({
      type: 'series',
      id: `scrape_series_${s.id}`,
      name: isAnimeOnlySite(s) ? `${siteName} Anime` : `${siteName} Series`,
      extra: [{ name: 'skip', isRequired: false }],
      extraSupported: ['skip'],
    });
  }

  const hasBg = [
    path.join(__dirname, 'background.jpg'),
    path.join(__dirname, 'background.png'),
    path.join(__dirname, 'assets', 'background.jpg'),
    path.join(__dirname, 'assets', 'background.png'),
  ].some((f) => fs.existsSync(f));
  const backgroundUrl = hasBg ? `${baseUrl}/background.jpg` : undefined;

  return {
    id: 'org.stremio.streamzy',
    version: '4.8.3',
    name: 'Streamzy Streams',
    description: 'Global title search across configured movie, series and anime metadata catalogs.',
    ...(logoUrl ? { logo: logoUrl } : {}),
    ...(backgroundUrl ? { background: backgroundUrl } : {}),
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie', 'series'],
    catalogs,
    idPrefixes: ['tt', ...sites.filter((s) => !isSiteSkipped(s)).map((s) => `${s.id}:`)],
  };
}

app.get('/health', (req, res) => res.json({ ok: true, version: buildManifest(getBaseUrl(req)).version }));

app.get('/logo.png', (_req, res) => {
  const localLogo = findLocalLogo();
  if (!localLogo) return res.status(404).send('Logo file not found');
  res.setHeader('Content-Type', detectImageMime(localLogo));
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(localLogo).pipe(res);
});

app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  // Prevent Stremio or an intermediary from retaining an old manifest across deployments.
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.json(buildManifest(getBaseUrl(req)));
});

function withTimeout(promise, ms, label = 'timeout') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), Math.max(1, Number(ms) || 1));
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function qualityRank(q) {
  const map = { '4K': 60, '1440p': 50, '1080p': 40, '720p': 30, HD: 25, '480p': 20, SD: 15, '360p': 10, AUTO: 5 };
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

function catalogExtrasFromRequest(req) {
  const pathExtra = {};
  // Express decodes route params before exposing them. Parse the original URL
  // segment first so encoded ampersands in titles (for example "Law & Order")
  // remain part of the search value instead of becoming new parameters.
  const rawPath = String(req.originalUrl || '').split('?')[0];
  const segments = rawPath.split('/');
  const rawSegment = segments.length >= 5 ? segments[4].replace(/\.json$/i, '') : '';
  const rawExtra = rawSegment || req.params?.extra || '';
  for (const [key, value] of new URLSearchParams(String(rawExtra).replace(/^\?/, ''))) {
    pathExtra[key] = value;
  }
  return { ...pathExtra, ...(req.query || {}) };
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

async function searchAllConfiguredSites(query, type) {
  // Query every configured provider for both Stremio media types. Anime films
  // are movies too; PikaHD is not excluded from movie search.
  const active = sites.filter((site) => !isSiteSkipped(site));
  const outcomes = await Promise.allSettled(active.map(async (site) => {
    const startedAt = Date.now();
    const result = await withTimeout(searchSiteWithMeta(site, query), 35000);
    // Provider indexes frequently omit trustworthy movie/series metadata.
    // Do not discard a matching title based on words such as "series" or
    // "season" in its release title. Both Stremio catalogs can surface the
    // same match; the IMDb stream route still uses the requested media type.
    const ranked = SearchEngine.dedupeCandidates(result.items || [], query);
    const probes = Array.isArray(result.debug?.probes) ? result.debug.probes : [];
    const failedRequests = probes.filter((probe) => probe.error || (probe.htmlLen === 0 && probe.reason)).length;
    return {
      site,
      count: ranked.length,
      elapsedMs: Date.now() - startedAt,
      failedRequests,
      probeCount: probes.length,
      items: ranked.map((entry) => ({ ...entry.candidate, score: entry.score, sourceSite: site })),
      debug: result.debug || {},
    };
  }));

  const sourceStats = [];
  const rows = [];
  for (let i = 0; i < outcomes.length; i += 1) {
    const outcome = outcomes[i];
    const site = active[i];
    if (outcome.status === 'fulfilled') {
      sourceStats.push({
        site: site.id,
        status: outcome.value.count ? 'matched' : outcome.value.failedRequests ? 'no-match-with-errors' : 'no-results',
        count: outcome.value.count,
        failedRequests: outcome.value.failedRequests,
        probeCount: outcome.value.probeCount,
        elapsedMs: outcome.value.elapsedMs,
      });
      rows.push(...outcome.value.items);
    } else {
      sourceStats.push({ site: site.id, status: 'error', error: String(outcome.reason?.message || outcome.reason || 'search-failed') });
      console.warn(`[global-search] ${site.id} failed:`, outcome.reason?.message || outcome.reason);
    }
  }

  const grouped = new Map();
  for (const row of rows) {
    const normalized = SearchEngine.normalizeTitle(row.title);
    const year = (String(row.title || '').match(/\b(?:19|20)\d{2}\b/) || [])[0] || '';
    const key = SearchEngine.canonicalKey(row) || `${normalized}|${year}`;
    if (!key || key === '|') continue;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { ...row, sourceNames: [getSiteName(row.sourceSite)] });
    } else {
      if (!existing.sourceNames.includes(getSiteName(row.sourceSite))) existing.sourceNames.push(getSiteName(row.sourceSite));
      if ((row.score || 0) > (existing.score || 0)) {
        const names = existing.sourceNames;
        grouped.set(key, { ...row, sourceNames: names });
      }
    }
  }
  const unique = [...grouped.values()].sort((a, b) => (b.score || 0) - (a.score || 0));
  return { items: unique, sourceStats, totalMatches: rows.length };
}

async function catalogHandler(req, res) {
  try {
    const type = req.params.type;
    if (type !== 'movie' && type !== 'series') return res.json({ metas: [] });

    const extra = catalogExtrasFromRequest(req);
    const query = typeof extra.search === 'string' ? extra.search.trim() : '';
    const skip = Math.max(0, parseInt(extra.skip, 10) || 0);
    const baseUrl = getBaseUrl(req);

    const isGlobalCatalog = req.params.id === `streamzy_global_${type}`;
    if (isGlobalCatalog) {
      if (!query) return res.json({ metas: [], cacheMaxAge: 60 });
      const { items } = await searchAllConfiguredSites(query, type);
      const metas = items.slice(skip, skip + 30).map((item) => {
        const site = item.sourceSite;
        const name = cleanTitle(item.title, item.pageUrl);
        const poster = sanitizePoster(item.poster, baseUrl, undefined);
        return {
          id: `${site.id}:${Buffer.from(item.pageUrl).toString('base64url')}`,
          type,
          name,
          ...(poster ? { poster } : {}),
          description: item.sourceNames.length > 1
            ? `Found across ${item.sourceNames.join(', ')}`
            : `${getSiteName(site)} — ${getSiteDescription(site, type)}`,
        };
      });
      return res.json({ metas, cacheMaxAge: 60 });
    }

    const rawCatId = req.params.id.replace(/^scrape_(series_)?/, '');
    const site = siteById[rawCatId];
    if (!site) return res.json({ metas: [] });
    if (isSiteSkipped(site)) return res.json({ metas: [], cacheMaxAge: 120 });

    const rawItems = await searchSite(site, query);
    const rankedItems = query ? SearchEngine.dedupeCandidates(rawItems, query).map((entry) => entry.candidate) : rawItems;
    const filtered = query
      ? rankedItems
      : rawItems.filter((it) => (type === 'series' ? looksLikeSeries(it) : !looksLikeSeries(it)));
    const pool = filtered;
    const metas = pool.slice(skip, skip + 30).map((it) => {
      const name = cleanTitle(it.title, it.pageUrl);
      const poster = sanitizePoster(it.poster, baseUrl, undefined);
      return {
        id: `${site.id}:${Buffer.from(it.pageUrl).toString('base64url')}`,
        type,
        name,
        ...(poster ? { poster } : {}),
        description: `${getSiteName(site)} — ${getSiteDescription(site, type)}`,
      };
    });

    res.json({ metas, cacheMaxAge: query ? 60 : 120 });
  } catch (err) {
    console.error('[catalog]', err.message);
    res.json({ metas: [], cacheMaxAge: 30 });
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
    if (!AuthorizedMedia.isAllowedProviderPage(pageUrl, site)) return res.json({ meta: null });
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
      title = cleanTitle(
        rawHeading.replace(/\s*[-|–—]\s*(MalluMV|DVDPlay|MovieNation|PikaHD|KatMovieHD).*$/i, ''),
        pageUrl
      );
      const og = $('meta[property="og:image"]').attr('content') || $('meta[name="twitter:image"]').attr('content') || '';
      const img =
        $('article img, .post img, .entry-content img, img').first().attr('data-src') ||
        $('article img, .post img, .entry-content img, img').first().attr('src') ||
        '';
      poster = sanitizePoster(og || img, pageUrl, poster) || poster;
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
  return SearchEngine.normalizeTitle(s);
}

function titleQueryFromUrl(pageUrl) {
  try {
    const segs = new URL(pageUrl).pathname.split('/').filter(Boolean);
    const last = (segs[segs.length - 1] || '').replace(/\.(html?|xhtml|php|aspx?)$/i, '').replace(/[-_]+/g, ' ').trim();
    return normTitle(last).split(' ').filter(Boolean).slice(0, 8).join(' ');
  } catch (_) {
    return '';
  }
}

function titleTokenSet(value) {
  return SearchEngine.tokens(value);
}

function titleMatchesTarget(candidateTitle, targetQuery) {
  return SearchEngine.titleMatch({ title: candidateTitle }, targetQuery).matched;
}

function scoreCandidates(items, query) {
  const ranked = SearchEngine.rankCandidates(items || [], query);
  const seen = new Set();
  return ranked.map((entry) => entry.candidate).filter((item) => {
    let key = String(item.pageUrl || '');
    try {
      const url = new URL(key);
      url.hash = '';
      key = url.toString().replace(/\/$/, '').toLowerCase();
    } catch (_) {}
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}


const _siteCircuit = new Map();
const DISABLE_CIRCUIT_BREAKER = process.env.DISABLE_CIRCUIT_BREAKER === '1';
const CIRCUIT_FAIL_THRESHOLD = Number(process.env.CIRCUIT_FAIL_THRESHOLD) || 10;
const CIRCUIT_COOLDOWN_MS = (Number(process.env.CIRCUIT_COOLDOWN_SEC) || 30) * 1000;

function isSiteCoolingDown(siteId) {
  if (DISABLE_CIRCUIT_BREAKER) return false;
  const st = _siteCircuit.get(siteId);
  if (!st) return false;
  if (Date.now() > st.until) {
    _siteCircuit.delete(siteId);
    return false;
  }
  return true;
}

function recordSiteFailure(siteId) {
  if (DISABLE_CIRCUIT_BREAKER) return;
  const st = _siteCircuit.get(siteId) || { fails: 0, until: 0 };
  st.fails += 1;
  if (st.fails >= CIRCUIT_FAIL_THRESHOLD) {
    st.until = Date.now() + CIRCUIT_COOLDOWN_MS;
    console.warn(`[circuit] cooling down ${siteId} for ${Math.round(CIRCUIT_COOLDOWN_MS / 1000)}s after ${st.fails} failures`);
  }
  _siteCircuit.set(siteId, st);
}

function recordSiteSuccess(siteId) {
  _siteCircuit.delete(siteId);
}


function normalizeStreamTargetKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref|source|token|ts|sig)/i.test(key)) u.searchParams.delete(key);
    }
    u.hash = '';
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.hostname.toLowerCase()}${pathname}?${u.searchParams.toString()}`;
  } catch (_) {
    return String(rawUrl || '').trim();
  }
}

function curateStreams(streams, { maxTotal = Number(process.env.MAX_TOTAL_STREAMS) || 1000 } = {}) {
  const normalized = (streams || []).filter((stream) =>
    stream && AuthorizedMedia.isDirectMediaUrl(stream.url) && !isBlockedUrl(stream.url)
  ).map((stream) => ({
    ...stream,
    title: decodeHtmlEntities(stream.title || ''),
    name: decodeHtmlEntities(stream.name || ''),
  }));

  const deduped = [];
  const seen = new Set();
  for (const stream of sortStreams(normalized)) {
    const key = `${stream.sourceSite || ''}|${normalizeStreamTargetKey(stream.url)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(stream);
    if (deduped.length >= maxTotal) break;
  }
  return deduped;
}

async function extractAuthorizedStreamsFromPage(pageUrl, site, releaseTitle = '') {
  if (!AuthorizedMedia.isAllowedProviderPage(pageUrl, site)) {
    throw new Error('Provider page host is not configured for this source');
  }
  const { html, finalUrl, reason } = await fetchHtmlWithFallback(pageUrl, {
    renderJs: false,
    allowRenderer: false,
    timeoutMs: MEDIA_PAGE_TIMEOUT_MS,
  });
  if (!html) return { streams: [], reason: reason || 'empty-page' };
  const resolvedPage = finalUrl || pageUrl;
  if (!AuthorizedMedia.isAllowedProviderPage(resolvedPage, site)) {
    throw new Error('Provider redirected outside its configured page domains');
  }

  const urls = AuthorizedMedia.extractDirectMediaUrls(html, resolvedPage, site);
  const streams = urls.map((url) => {
    let host = '';
    try { host = new URL(url).hostname; } catch (_) {}
    const quality = (url.match(/(?:^|[._-])(2160p|4k|1440p|1080p|720p|480p|360p)(?:[._-]|$)/i) || [])[1]?.toUpperCase() || 'AUTO';
    return {
      url,
      host,
      quality,
      releaseTitle: releaseTitle || cleanTitle('', resolvedPage),
      sourceSite: getSiteName(site),
    };
  });
  return { streams, reason: streams.length ? 'direct-media-found' : 'no-authorized-direct-media-url' };
}

async function extractAcrossSites(sourceSite, pageUrl) {
  const out = [];
  const query = titleQueryFromUrl(pageUrl);

  const extractOne = async (site, candidateUrl, title) => {
    if (isSiteCoolingDown(site.id)) return;
    try {
      const result = await withTimeout(
        extractAuthorizedStreamsFromPage(candidateUrl, site, title),
        MEDIA_PAGE_TIMEOUT_MS + 1500
      );
      for (const stream of result.streams) {
        if (query && !titleMatchesTarget(stream.releaseTitle || title || '', query)) continue;
        out.push(stream);
      }
      if (result.streams.length) recordSiteSuccess(site.id);
    } catch (err) {
      console.warn(`[media] ${site.id}: ${err.message}`);
      recordSiteFailure(site.id);
    }
  };

  await extractOne(sourceSite, pageUrl, cleanTitle('', pageUrl));

  // Cross-source discovery is isolated per site. Only direct media URLs from
  // configured provider pages / explicitly approved media hosts are surfaced.
  if (query) {
    const others = sites.filter((site) => site.id !== sourceSite.id && !isSiteSkipped(site));
    await Promise.allSettled(others.map(async (site) => {
      try {
        const { items } = await withTimeout(searchSite(site, query), 30000);
        const matches = scoreCandidates(items, query).slice(0, 3);
        await Promise.allSettled(matches.map((match) => extractOne(site, match.pageUrl, match.title)));
      } catch (err) {
        console.warn(`[media-search] ${site.id}: ${err.message}`);
        recordSiteFailure(site.id);
      }
    }));
  }

  const seen = new Set();
  return out.filter((stream) => {
    if (!stream.url || !AuthorizedMedia.isDirectMediaUrl(stream.url) || isBlockedUrl(stream.url)) return false;
    const key = `${stream.sourceSite}|${normalizeStreamTargetKey(stream.url)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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
    if (!meta?.name) {
      console.log('[imdb] no cinemeta for', imdbId);
      return [];
    }

    const title = meta.name;
    const year = meta.year || String(meta.releaseInfo || '').slice(0, 4);
    // Keep all configured sources in the cross-provider pass. An anime title
    // may be classified as movie or series by Cinemeta and should not silently
    // remove PikaHD (or another configured source) from the search.
    const activeSites = sites.filter((s) => !isSiteSkipped(s));
    console.log('[imdb] searching', title, year || '', season ? `S${season}E${episode || ''}` : '', `across ${activeSites.length} sites`);

    const out = [];
    await Promise.allSettled(
      activeSites.map(async (site) => {
        if (isSiteCoolingDown(site.id)) {
          console.log('[imdb] circuit-skip', site.id);
          return;
        }
        try {
          const candidates = [];
          const seenPages = new Set();

          const collectForQuery = async (q) => {
            const items = await withTimeout(searchSite(site, q), 32000);
            for (const m of scoreCandidates(items, title)) {
              if (!seenPages.has(m.pageUrl)) {
                seenPages.add(m.pageUrl);
                candidates.push(m);
              }
            }
          };

          await collectForQuery(title);
          if (!candidates.length && year) {
            await collectForQuery(`${title} ${year}`);
          }
          if (!candidates.length && season) {
            await collectForQuery(`${title} S${String(season).padStart(2, '0')}`);
          }

          if (!candidates.length) {
            console.log('[imdb] no match on', site.id, 'for', title);
            return;
          }

          const siteStreams = [];
          await Promise.allSettled(
            candidates.slice(0, 4).map(async (match) => {
              const { streams } = await withTimeout(
                extractAuthorizedStreamsFromPage(match.pageUrl, site, match.title || title),
                MEDIA_PAGE_TIMEOUT_MS + 1500
              );
              for (const s of streams) {
                const candidateLabel = s.releaseTitle || match.title || '';
                if (!titleMatchesTarget(candidateLabel, title)) continue;
                // year is soft preference only — do not drop streams when year text differs

                siteStreams.push({
                  ...s,
                  sourceSite: getSiteName(site),
                  releaseTitle: season && episode
                    ? `${s.releaseTitle || title} • S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
                    : s.releaseTitle || title,
                });
              }
            })
          );

          out.push(...siteStreams.filter((stream) => isPlayableMediaUrl(stream.url)));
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

function isPlayableMediaUrl(u) {
  return AuthorizedMedia.isDirectMediaUrl(u) && !isBlockedUrl(u);
}


function buildStreamObjects(stream, baseUrl) {
  if (!stream?.url || !isPlayableMediaUrl(stream.url)) return [];
  const sourceName = stream.sourceSite || 'Streamzy';
  const quality = stream.quality || 'AUTO';
  const title = cleanTitle(stream.releaseTitle || sourceName, '');
  const tags = [stream.codecTag, stream.audioTag, stream.langs, stream.size].filter(Boolean);
  const details = tags.join(' • ');
  const bingeGroup = `streamzy-${sourceName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${quality.toLowerCase()}`;
  let host = '';
  try { host = new URL(stream.url).hostname; } catch (_) {}
  const filename = (() => {
    try {
      const part = decodeURIComponent(new URL(stream.url).pathname.split('/').pop() || '');
      return /\.(?:m3u8|mp4|mkv|webm|m4v|mov|mpd)$/i.test(part) ? part : undefined;
    } catch (_) { return undefined; }
  })();
  const hints = {
    notWebReady: true,
    bingeGroup,
    ...(filename ? { filename } : {}),
    proxyHeaders: { request: { 'User-Agent': USER_AGENT, ...(host ? { Referer: `https://${host}/` } : {}) } },
  };
  const direct = {
    name: `${sourceName} • ${quality}`,
    title: `${title}${details ? `\n${details}` : ''}\nDirect media`,
    url: stream.url,
    behaviorHints: hints,
  };
  const proxied = {
    name: `${sourceName} PROXY • ${quality}`,
    title: `${title}${details ? `\n${details}` : ''}\nHTTPS proxy (Range / HLS)`,
    url: `${baseUrl}/proxy?url=${encodeURIComponent(stream.url)}`,
    behaviorHints: hints,
  };
  return /\.m3u8(?:$|[?#])/i.test(stream.url) ? [proxied, direct] : [direct, proxied];
}

app.get('/resolve', (_req, res) => {
  res.status(410).type('text/plain').send('Legacy landing-page resolver is disabled. Provide a direct media URL from an authorized source.');
});

app.get('/stream/:type/:id.json', async (req, res) => {
  try {
    const type = req.params.type;
    if (type !== 'movie' && type !== 'series') return res.json({ streams: [] });
    const raw = decodeURIComponent(req.params.id);
    const baseUrl = getBaseUrl(req);

    console.log('[stream] request', type, raw);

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
      if (!AuthorizedMedia.isAllowedProviderPage(pageUrl, site)) return res.json({ streams: [] });
      extracted = await extractAcrossSites(site, pageUrl);
    }

    const curated = curateStreams(extracted);
    const streams = curated.flatMap((s) => buildStreamObjects(s, baseUrl));
    console.log('[stream] returning', streams.length, 'streams for', raw);
    res.json({ streams, cacheMaxAge: 1800 });
  } catch (err) {
    console.error('[stream]', err.message);
    res.json({ streams: [] });
  }
});

function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::' || host === '0.0.0.0') return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return /^(?:fc|fd|fe80):/i.test(host);
}

let _allowedCache = { t: 0, set: new Set() };
async function getAllowedHosts() {
  const now = Date.now();
  if (now - _allowedCache.t < 60 * 1000) return new Set(_allowedCache.set);
  const allowed = new Set(EXTRA_PROXY_HOSTS);
  for (const site of sites) {
    for (const seed of site.seeds || []) {
      try { allowed.add(new URL(seed).hostname.toLowerCase()); } catch (_) {}
    }
    for (const host of AuthorizedMedia.configuredMediaHosts(site)) allowed.add(host);
  }
  _allowedCache = { t: now, set: allowed };
  return new Set(allowed);
}

function hostMatches(hostname, allowedSet) {
  hostname = String(hostname || '').toLowerCase();
  if (allowedSet.has(hostname)) return true;
  for (const h of allowedSet) if (hostname.endsWith(`.${h}`)) return true;
  return false;
}

function rewriteHlsPlaylist(source, playlistUrl, baseUrl, allowedHosts) {
  const playlistHost = (() => { try { return new URL(playlistUrl).hostname.toLowerCase(); } catch (_) { return ''; } })();
  const rewrite = (raw) => {
    const value = String(raw || '').trim();
    if (!value || /^(?:data:|skd:|urn:)/i.test(value)) return value;
    try {
      const absolute = new URL(value, playlistUrl);
      if (!['http:', 'https:'].includes(absolute.protocol) || isPrivateOrLocalHost(absolute.hostname)) return value;
      const host = absolute.hostname.toLowerCase();
      if (host !== playlistHost && !hostMatches(host, allowedHosts)) return absolute.toString();
      return `${baseUrl}/proxy?url=${encodeURIComponent(absolute.toString())}`;
    } catch (_) { return value; }
  };

  return String(source || '').split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('#')) {
      return line.replace(/URI=("|')([^"']+)\1/gi, (_match, quote, uri) => `URI=${quote}${rewrite(uri)}${quote}`);
    }
    return rewrite(trimmed);
  }).join('\n');
}

async function readStreamLimited(stream, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('playlist-too-large');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

app.get('/proxy', async (req, res) => {
  const target = req.query.url;
  if (!target || typeof target !== 'string' || isBlockedUrl(target)) return res.status(400).send('Invalid url');
  let u;
  try { u = new URL(target); } catch (_) { return res.status(400).send('Invalid url'); }
  if (!['http:', 'https:'].includes(u.protocol) || isPrivateOrLocalHost(u.hostname)) return res.status(403).send('Host blocked');

  const allowed = await getAllowedHosts();
  if (!hostMatches(u.hostname, allowed)) return res.status(403).send(`Host not allowed: ${u.hostname}`);

  let upstream;
  try {
    const headers = { 'User-Agent': USER_AGENT, Referer: `${u.protocol}//${u.hostname}/`, Accept: '*/*' };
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

    const contentType = String(upstream.headers?.['content-type'] || '').toLowerCase();
    const finalUrl = upstream.request?.res?.responseUrl || upstream.request?._redirectable?._currentUrl || target;
    let finalHost = '';
    try { finalHost = new URL(finalUrl).hostname; } catch (_) {}
    if (!finalHost || isPrivateOrLocalHost(finalHost) || !hostMatches(finalHost, allowed)) {
      upstream.data.destroy();
      return res.status(403).type('text/plain').send('Upstream redirect host is not approved.');
    }
    const looksLikePlaylist = /mpegurl|vnd\.apple\.mpegurl/i.test(contentType) || /\.m3u8(?:\?|#|$)/i.test(u.pathname);
    if (upstream.status >= 400) {
      for (const h of ['content-type', 'retry-after']) if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
      res.status(upstream.status);
      upstream.data.pipe(res);
      return;
    }

    if (looksLikePlaylist) {
      const playlist = await readStreamLimited(upstream.data);
      if (!/^\s*#EXTM3U/m.test(playlist)) return res.status(502).type('text/plain').send('Upstream did not return a valid HLS playlist.');
      const rewritten = rewriteHlsPlaylist(playlist, finalUrl, getBaseUrl(req), allowed);
      res.status(upstream.status);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
      res.send(rewritten);
      return;
    }

    if (/text\/html|application\/xhtml\+xml/i.test(contentType)) {
      upstream.data.destroy();
      return res.status(415).type('text/plain').send('The upstream returned an HTML page, not a playable media stream.');
    }
    const mediaTypeAllowed = /^(?:video\/|audio\/|application\/(?:octet-stream|mp4|dash\+xml|vnd\.apple\.mpegurl)|binary\/octet-stream)/i.test(contentType);
    const directMediaPath = AuthorizedMedia.isDirectMediaUrl(target);
    if (!mediaTypeAllowed && !directMediaPath) {
      upstream.data.destroy();
      return res.status(415).type('text/plain').send('The upstream response is not a supported media type.');
    }

    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
    res.on('close', () => {
      if (!res.writableEnded) {
        try { upstream?.data?.destroy?.(); } catch (_) {}
      }
    });
    upstream.data.on('error', () => {
      if (!res.headersSent) res.status(502);
      res.end();
    });
    upstream.data.pipe(res);
  } catch (err) {
    try { upstream?.data?.destroy?.(); } catch (_) {}
    console.error('[proxy]', err.message || err);
    if (!res.headersSent) res.status(502).send(err.message === 'playlist-too-large' ? 'HLS playlist too large' : 'Upstream error');
  }
});

app.get('/debug/media', async (req, res) => {
  const site = siteById[req.query.site];
  const pageUrl = req.query.url;
  if (!site || !pageUrl) return res.status(400).json({ error: 'site and url required' });
  if (!AuthorizedMedia.isAllowedProviderPage(pageUrl, site)) return res.status(403).json({ error: 'provider page host not configured' });
  try {
    const title = String(req.query.title || cleanTitle('', pageUrl));
    const result = await extractAuthorizedStreamsFromPage(pageUrl, site, title);
    res.json({ site: site.id, pageUrl, count: result.streams.length, reason: result.reason, streams: result.streams });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/debug/search', async (req, res) => {
  const site = siteById[req.query.site || 'mallumv'];
  const q = req.query.q || '';
  if (!site) return res.status(400).json({ error: 'bad site' });
  const t0 = Date.now();
  try {
    const result = await withTimeout(searchSiteWithMeta(site, q), 50000);
    const { items, debug } = result;
    res.json({
      count: items.length,
      items: items.slice(0, 20),
      debug: {
        ...debug,
        skipInSearch: isSiteSkipped(site),
        circuitCoolingDown: isSiteCoolingDown(site.id),
        elapsedMs: Date.now() - t0,
      },
    });
  } catch (err) {
    res.status(err.message === 'timeout' ? 504 : 500).json({
      error: err.message,
      siteId: site.id,
      query: q,
      skipInSearch: isSiteSkipped(site),
      circuitCoolingDown: isSiteCoolingDown(site.id),
      elapsedMs: Date.now() - t0,
    });
  }
});

app.get('/debug/search-all', async (req, res) => {
  const query = String(req.query.q || '').trim();
  const type = req.query.type === 'series' ? 'series' : 'movie';
  if (!query) return res.status(400).json({ error: 'q is required', example: '/debug/search-all?q=Ray%20Gunn&type=movie' });
  const startedAt = Date.now();
  try {
    const result = await searchAllConfiguredSites(query, type);
    res.json({
      query,
      type,
      version: buildManifest(getBaseUrl(req)).version,
      totalRawMatches: result.totalMatches,
      uniqueMatches: result.items.length,
      sources: result.sourceStats,
      elapsedMs: Date.now() - startedAt,
      results: result.items.slice(0, 50).map((item) => ({
        title: item.title,
        url: item.pageUrl,
        matchedSources: item.sourceNames,
        score: item.score,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message, query, type, elapsedMs: Date.now() - startedAt });
  }
});

app.get('/debug/stream', async (req, res) => {
  const imdb = req.query.imdb;
  const type = req.query.type || 'movie';
  if (!imdb) return res.status(400).json({ error: 'imdb required' });
  try {
    const extracted = await extractFromImdbId(imdb, type);
    const curated = curateStreams(extracted);
    res.json({ count: curated.length, streams: curated.slice(0, 50) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/debug/status', async (req, res) => {
  const circuits = {};
  for (const s of sites) {
    circuits[s.id] = {
      skipInSearch: isSiteSkipped(s),
      coolingDown: isSiteCoolingDown(s.id),
      state: _siteCircuit.get(s.id) || null,
    };
  }
  res.json({
    ok: true,
    version: buildManifest(getBaseUrl(req)).version,
    config: {
      disableCircuitBreaker: DISABLE_CIRCUIT_BREAKER,
      circuitFailThreshold: CIRCUIT_FAIL_THRESHOLD,
      circuitCooldownSec: Math.round(CIRCUIT_COOLDOWN_MS / 1000),
      approvedMediaHosts: [...EXTRA_PROXY_HOSTS],
      extraProxyHosts: EXTRA_PROXY_HOSTS,
    },
    circuits,
  });
});

app.get('/debug/reset-circuit', (_req, res) => {
  _siteCircuit.clear();
  clearCache();
  res.json({ ok: true, reset: true });
});

app.get('/debug/clearcache', (_req, res) => {
  clearCache();
  _siteCircuit.clear();
  res.json({ ok: true, cleared: true });
});

app.get('/background.jpg', (_req, res) => {
  const bg = [
    path.join(__dirname, 'background.jpg'),
    path.join(__dirname, 'background.png'),
    path.join(__dirname, 'assets', 'background.jpg'),
    path.join(__dirname, 'assets', 'background.png'),
  ].find((f) => fs.existsSync(f));
  if (!bg) return res.status(404).send('no background');
  res.setHeader('Content-Type', detectImageMime(bg));
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(bg).pipe(res);
});

app.get('/', (req, res) => {
  const baseUrl = getBaseUrl(req);
  const install = `${baseUrl}/manifest.json`;
  const stremioInstall = `stremio://${req.get('host')}/manifest.json`;
  const hasBg = [
    path.join(__dirname, 'background.jpg'),
    path.join(__dirname, 'background.png'),
    path.join(__dirname, 'assets', 'background.jpg'),
    path.join(__dirname, 'assets', 'background.png'),
  ].some((f) => fs.existsSync(f));
  const logo = findLocalLogo() ? `${baseUrl}/logo.png` : '';
  const bgCss = hasBg
    ? `background: linear-gradient(rgba(0,0,0,.72), rgba(0,0,0,.85)), url('${baseUrl}/background.jpg') center/cover fixed;`
    : 'background: radial-gradient(ellipse at top, #1a1a2e 0%, #0d0d14 70%);';

  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Streamzy Streams</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{min-height:100vh;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#f2f2f2;${bgCss}}
  .wrap{max-width:720px;margin:0 auto;padding:48px 20px 64px}
  .card{background:rgba(18,18,28,.82);border:1px solid rgba(255,255,255,.08);border-radius:16px;padding:28px 24px;backdrop-filter:blur(10px);box-shadow:0 20px 50px rgba(0,0,0,.45)}
  .brand{display:flex;align-items:center;gap:14px;margin-bottom:18px}
  .brand img{width:56px;height:56px;border-radius:12px;object-fit:cover}
  h1{font-size:1.55rem;font-weight:700;letter-spacing:.2px}
  .sub{opacity:.7;font-size:.92rem;margin-top:4px}
  .row{margin-top:22px}
  label{display:block;font-size:.78rem;text-transform:uppercase;letter-spacing:.08em;opacity:.55;margin-bottom:8px}
  .install{display:flex;gap:8px;flex-wrap:wrap}
  input{flex:1;min-width:200px;background:#0c0c14;border:1px solid rgba(255,255,255,.12);color:#fff;border-radius:10px;padding:12px 14px;font-size:.92rem}
  button,a.btn{appearance:none;border:0;border-radius:10px;padding:12px 16px;font-weight:600;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center}
  .primary{background:#6c5ce7;color:#fff}
  .primary:hover{background:#7f71ef}
  .ghost{background:rgba(255,255,255,.08);color:#fff}
  .sites{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-top:10px}
  .chip{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:10px 12px;font-size:.88rem}
  .chip b{display:block;margin-bottom:2px}
  .chip span{opacity:.55;font-size:.78rem}
  .foot{margin-top:22px;opacity:.5;font-size:.8rem;line-height:1.5}
  code{background:rgba(255,255,255,.08);padding:1px 6px;border-radius:4px}
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="brand">
        ${logo ? `<img src="${logo}" alt="logo"/>` : ''}
        <div>
          <h1>Streamzy Streams</h1>
          <div class="sub">v4.8.3 · MalluMV · DVDPlay · MovieNation · PikaHD · KatMovieHD</div>
        </div>
      </div>

      <div class="row">
        <label>Install in Stremio</label>
        <div class="install">
          <input id="m" readonly value="${install}"/>
          <a class="btn primary" href="${stremioInstall}">Install in Stremio</a>
          <button class="primary" onclick="navigator.clipboard.writeText(document.getElementById('m').value)">Copy URL</button>
          <a class="btn ghost" href="${install}" target="_blank" rel="noopener">Open manifest</a>
        </div>
      </div>

      <div class="row">
        <label>Sources (auto domain rotation)</label>
        <div class="sites">
          <div class="chip"><b>MalluMV</b><span>movies / regional</span></div>
          <div class="chip"><b>DVDPlay</b><span>movies / series</span></div>
          <div class="chip"><b>MovieNation</b><span>multi-lang</span></div>
          <div class="chip"><b>PikaHD</b><span>anime</span></div>
          <div class="chip"><b>KatMovieHD</b><span>premium mirrors</span></div>
        </div>
      </div>

      <div class="foot">
        Global search uses IMDb IDs and queries <b>all 5 sites</b> in parallel.<br/>
        Domains auto-update via seed probe cache.<br/>
        Debug: <code>${baseUrl}/debug/search-all?q=Ray%20Gunn&type=movie</code>
        · <code>${baseUrl}/debug/status</code><br/>
        Drop <code>logo.png</code> and <code>background.jpg</code> next to server.js for branding.
      </div>
    </div>
  </div>
</body>
</html>`);
});

app.use((_req, res) => res.status(404).send('Not found'));

const server = app.listen(PORT, '0.0.0.0', () => console.log(`Streamzy addon ready on ${PORT}`));
async function shutdown() {
  server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
