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
const SearchEngine = require('./search-engine');
const {
  searchSite,
  searchSiteWithMeta,
  extractStreams,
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
const siteById = Object.fromEntries(sites.map((s) => [s.id, s]));
const USE_LOGO_AS_POSTER_FALLBACK = process.env.USE_LOGO_AS_POSTER_FALLBACK === '1';
const IN_APP_ONLY = process.env.IN_APP_ONLY === '1';
const ALLOW_ANY_PROXY_HOST = process.env.ALLOW_ANY_PROXY_HOST === '1';
const EXTRA_PROXY_HOSTS = (process.env.EXTRA_PROXY_HOSTS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const HAS_EXTERNAL_RENDERER = Boolean(
  process.env.FLARESOLVERR_URL ||
  process.env.BROWSERLESS_TOKEN ||
  process.env.SCRAPINGBEE_API_KEY
);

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

// Stremio exposes movie/series types; anime is a content category, not a
// separate Stremio type. Keep anime-only providers out of movie catalogs.
function isAnimeOnlySite(site) {
  return Array.isArray(site?.types) && site.types.includes('anime');
}

function isAnimeMetadata(meta) {
  const genres = Array.isArray(meta?.genres) ? meta.genres : [];
  const haystack = `${genres.join(' ')} ${meta?.description || ''}`.toLowerCase();
  return /\banime\b|\banimation\b/.test(haystack);
}

function buildManifest(baseUrl) {
  const localLogo = findLocalLogo();
  const logoUrl = localLogo ? `${baseUrl}/logo.png` : undefined;

  const catalogs = [
    {
      type: 'movie',
      id: 'streamzy_global_movie',
      name: 'Streamzy Global Movies',
      extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }],
      extraSupported: ['search', 'skip'],
    },
    {
      type: 'series',
      id: 'streamzy_global_series',
      name: 'Streamzy Global Series & Anime',
      extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }],
      extraSupported: ['search', 'skip'],
    },
  ];
  for (const s of sites) {
    if (isSiteSkipped(s)) continue;
    const siteName = getSiteName(s);
    if (!isAnimeOnlySite(s)) catalogs.push({
      type: 'movie',
      id: `scrape_${s.id}`,
      name: siteName,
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
    version: '4.8.1',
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
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json(buildManifest(getBaseUrl(req)));
});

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
  const active = sites.filter((site) => !isSiteSkipped(site) && !(type === 'movie' && isAnimeOnlySite(site)));
  const outcomes = await Promise.allSettled(active.map(async (site) => {
    const startedAt = Date.now();
    const result = await withTimeout(searchSiteWithMeta(site, query), 27500);
    const ranked = SearchEngine.dedupeCandidates(result.items || [], query)
      // Provider indexes often omit content-type metadata. Keep all relevant
      // matches in the series catalog rather than hiding untagged series titles.
      .filter((entry) => type === 'series' ? true : !looksLikeSeries(entry.candidate));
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

    const extra = { ...parseExtra(req.params.extra), ...req.query };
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
    if (isSiteSkipped(site) || (isAnimeOnlySite(site) && type !== 'series')) return res.json({ metas: [], cacheMaxAge: 120 });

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
    if (!site || (isAnimeOnlySite(site) && type !== 'series')) return res.json({ meta: null });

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

function classifyStreamKind(stream) {
  const label = `${stream?.name || ''} ${stream?.title || ''}`.toUpperCase();
  if (/\bEXT\b/.test(label) || (stream?.externalUrl && !stream?.url)) return 'EXT';
  if (/\bRESOLVE\b/.test(label)) return 'RESOLVE';
  if (/\bPROXY\b/.test(label)) return 'PROXY';
  return 'DIRECT';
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

function curateStreams(
  streams,
  {
    maxExternalPerSite = Number(process.env.MAX_EXTERNAL_PER_SITE) || 250,
    maxTotal = Number(process.env.MAX_TOTAL_STREAMS) || 1000,
  } = {}
) {
  const normalized = (streams || []).map((s) => ({
    ...s,
    title: decodeHtmlEntities(s.title || ''),
    name: decodeHtmlEntities(s.name || ''),
  }));

  const hasPlayableDirectOrProxy = normalized.some((s) => {
    const kind = classifyStreamKind(s);
    return (kind === 'DIRECT' || kind === 'PROXY') && Boolean(s?.url);
  });

  const deduped = [];
  const seen = new Set();
  const perReleaseKind = new Map();

  for (const s of normalized) {
    const target = s.url || s.externalUrl || '';
    if (!target || isBlockedUrl(target) || /\/sliderr?\//i.test(target)) continue;

    const kind = classifyStreamKind(s);
    if (hasPlayableDirectOrProxy && (kind === 'EXT' || kind === 'RESOLVE')) continue;

    const key = `${s.sourceSite || ''}|${kind}|${normalizeStreamTargetKey(target)}`;
    if (seen.has(key)) continue;

    const releaseLine = (s.releaseTitle || s.title || '').split('\n')[0].trim();
    const relKey = `${s.sourceSite || ''}|${kind}|${s.quality || 'AUTO'}|${releaseLine}`;
    if ((perReleaseKind.get(relKey) || 0) >= 1) continue;
    perReleaseKind.set(relKey, (perReleaseKind.get(relKey) || 0) + 1);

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
  const query = titleQueryFromUrl(pageUrl);

  try {
    const { streams, responseHosts } = await withTimeout(extractStreams(pageUrl, sourceSite), 35000);
    recordHosts(responseHosts);
    streams.forEach((s) => {
      const label = s.sourceSite || sourceLabel;
      if (query && s.releaseTitle && !titleMatchesTarget(s.releaseTitle, query)) return;
      out.push({ ...s, sourceSite: label });
    });
    if (streams.length) recordSiteSuccess(sourceSite.id);
  } catch (err) {
    console.error('[cross] source', sourceSite.id, err.message);
    recordSiteFailure(sourceSite.id);
  }

  if (query) {
    const others = sites.filter((s) => {
      if (s.id === sourceSite.id || isSiteSkipped(s)) return false;
      if (s.id === 'mallumv') return true;
      return HAS_EXTERNAL_RENDERER;
    });
    await Promise.allSettled(
      others.map(async (other) => {
        if (isSiteCoolingDown(other.id)) {
          console.log('[cross] circuit-skip', other.id);
          return;
        }
        try {
          const items = await withTimeout(searchSite(other, query), 12000);
          const matches = scoreCandidates(items, query).slice(0, 2);
          for (const match of matches) {
            const { streams, responseHosts } = await withTimeout(extractStreams(match.pageUrl, other), 24000);
            recordHosts(responseHosts);
            streams.forEach((s) => {
              const titleToCheck = s.releaseTitle || match.title || '';
              if (!titleMatchesTarget(titleToCheck, query)) return;
              out.push({ ...s, sourceSite: getSiteName(other) });
            });
          }
          if (matches.length) recordSiteSuccess(other.id);
        } catch (err) {
          console.error('[cross] other', other.id, err.message);
          recordSiteFailure(other.id);
        }
      })
    );
  }

  const seen = new Set();
  return out.filter((s) => {
    const target = s.url || s.externalUrl || '';
    if (!target || isBlockedUrl(target) || /\/sliderr?\//i.test(target)) return false;
    const key = `${s.sourceSite || ''}|${s.mirrorLabel || ''}|${normalizeStreamTargetKey(target)}`;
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
    const animeMeta = isAnimeMetadata(meta);
    const activeSites = sites.filter((s) => !isSiteSkipped(s) && (!isAnimeOnlySite(s) || animeMeta));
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
            const items = await withTimeout(searchSite(site, q), 11000);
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
              const { streams, responseHosts } = await withTimeout(extractStreams(match.pageUrl, site), 24000);
              recordHosts(responseHosts);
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

          const hasDirect = siteStreams.some((s) => s.url && isPlayableMediaUrl(s.url));
          for (const s of siteStreams) {
            if (!hasDirect && !s.url && s.externalUrl) {
              out.push({ ...s, _allowExternalFallback: true });
            } else {
              out.push(s);
            }
          }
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
  if (!u || typeof u !== 'string' || isBlockedUrl(u)) return false;
  if (/^https?:\/\/[^/]*drive\.google\.com\/file\/d\//i.test(u)) return false;
  if (/^https?:\/\/(www\.)?gofile\.io\/d\//i.test(u)) return false;
  if (/hubcloud\.[^/]+\/video\//i.test(u)) return false;
  return (
    /\.(m3u8|mp4|mkv|webm|m4v|mov|mpd)(\?|$)/i.test(u) ||
    /\/api\/file\/|googleusercontent\.com|\/stream|\/download|workers\.dev|pixeldrain\.(dev|com)\/api\/file/i.test(u)
  );
}

function isHtmlLandingPage(u) {
  return (
    /\/file\/[a-zA-Z0-9_-]+/i.test(u) ||
    /^https?:\/\/(www\.)?gofile\.io\/d\//i.test(u) ||
    /^https?:\/\/[^/]*drive\.google\.com\/file\/d\//i.test(u)
  );
}

function buildStreamObjects(s, baseUrl) {
  const sourceName = s.sourceSite || 'Streamzy';
  const q = s.quality || 'AUTO';
  const tags = [
    s.cbfc, s.sourceTag, s.hdrTag, s.codecTag,
    s.untouched ? 'UNTOUCHED' : '', s.audioTag,
    s.multiLang ? 'MULTI LANG' : '', s.langs ? `[${s.langs}]` : '',
    s.hasEsub ? 'ESub' : '', s.size || '', s.host,
  ].filter(Boolean);

  const header = cleanTitle(s.releaseTitle || sourceName, '');
  const detailLine = tags.join(' • ');
  const bingeGroup = `streamzy-${sourceName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${q.toLowerCase()}`;
  const rawUrl = s.url || s.externalUrl || '';

  if (s.url && isPlayableMediaUrl(s.url)) {
    const isHls = /\.m3u8/i.test(s.url);
    const isMkv = /\.mkv/i.test(s.url);
    let host = '';
    try { host = new URL(s.url).hostname; } catch (_) {}

    const noRefererHosts = /pixeldrain\.(com|dev)|googleusercontent\.com|drive\.google\.com|workers\.dev/i;
    const needsReferer = !noRefererHosts.test(host);
    const filename = (() => {
      try {
        const seg = decodeURIComponent(new URL(s.url).pathname.split('/').pop() || '');
        return /\.(m3u8|mp4|mkv|webm|m4v|mov|mpd|avi)$/i.test(seg) ? seg : undefined;
      } catch (_) {
        return undefined;
      }
    })();

    const directStream = {
      name: `${sourceName} • ${q}`,
      title: `${header}\n${detailLine}\nDirect HTTPS`,
      url: s.url,
      behaviorHints: {
        notWebReady: true,
        bingeGroup,
        ...(filename ? { filename } : {}),
        proxyHeaders: {
          request: {
            'User-Agent': USER_AGENT,
            ...(needsReferer && host ? { Referer: `https://${host}/` } : {}),
          },
        },
      },
    };
    const proxyStream = {
      name: `${sourceName} PROXY • ${q}`,
      title: `${header}\n${detailLine}\nProxy (Range + playlist support)`,
      url: `${baseUrl}/proxy?url=${encodeURIComponent(s.url)}`,
      behaviorHints: {
        notWebReady: true,
        bingeGroup,
        ...(filename ? { filename } : {}),
        proxyHeaders: {
          request: {
            'User-Agent': USER_AGENT,
            ...(host ? { Referer: `https://${host}/` } : {}),
          },
        },
      },
    };
    // HLS manifests often need their relative segments and key URIs rewritten
    // through the addon proxy, so prefer that entry while keeping direct fallback.
    return isHls ? [proxyStream, directStream] : [directStream, proxyStream];
  }

  if (!rawUrl || isBlockedUrl(rawUrl)) return [];

  if (IN_APP_ONLY && !s._allowExternalFallback) {
    if (isHtmlLandingPage(rawUrl)) return [];
    return [
      {
        name: `${sourceName} HTTP • ${q}`,
        title: `${header}\n${detailLine}\nHTTP stream mirror`,
        url: `${baseUrl}/proxy?url=${encodeURIComponent(rawUrl)}`,
        behaviorHints: { notWebReady: true, bingeGroup },
      },
    ];
  }

  const resolveUrl = `${baseUrl}/resolve?u=${encodeURIComponent(rawUrl)}`;
  const out = [
    {
      name: `${sourceName} EXT • ${q}`,
      title: `${header}\n${detailLine}\nExternal download`,
      externalUrl: rawUrl,
      behaviorHints: { notWebReady: true, bingeGroup },
    },
  ];
  if (!isHtmlLandingPage(rawUrl)) {
    out.push({
      name: `${sourceName} RESOLVE • ${q}`,
      title: `${header}\n${detailLine}\nHTTP unwrap on click`,
      url: resolveUrl,
      behaviorHints: { notWebReady: true, bingeGroup },
    });
  }
  return out;
}

app.get('/resolve', async (req, res) => {
  const target = req.query.u;
  if (!target || typeof target !== 'string' || isBlockedUrl(target)) {
    return res.status(400).send('Invalid url');
  }
  let u;
  try { u = new URL(target); } catch (_) { return res.status(400).send('Invalid url'); }
  if (isPrivateOrLocalHost(u.hostname)) return res.status(403).send('Private host blocked');

  try {
    const responseHosts = new Set();
    const pseudoSite = sites[0] || { id: 'streamzy', name: 'Streamzy' };
    const { html, finalUrl } = await fetchHtmlWithFallback(target, { renderJs: false, allowRenderer: false });
    if (finalUrl && !isBlockedUrl(finalUrl) && /\.(m3u8|mp4|mkv|webm|m4v|mov|mpd|avi)(\?|#|$)/i.test(finalUrl)) {
      return res.redirect(302, finalUrl);
    }
    const $ = cheerio.load(String(html || ''));
    const candidates = [];
    $('a[href], iframe[src], source[src], video[src]').each((_, el) => {
      const href = $(el).attr('href') || $(el).attr('src') || '';
      if (!href) return;
      try {
        const abs = new URL(href, finalUrl || target).toString();
        if (!isBlockedUrl(abs)) candidates.push(abs);
      } catch (_) {}
    });
    for (const cand of candidates) {
      if (/\.(m3u8|mp4|mkv|webm|m4v|mov|mpd|avi)(\?|#|$)/i.test(cand) || /workers\.dev|pixeldrain\.(dev|com)\/api\/file/i.test(cand)) {
        return res.redirect(302, cand);
      }
    }
    const extracted = await extractStreams(finalUrl || target, pseudoSite);
    recordHosts(extracted?.responseHosts || responseHosts);
    const direct = (extracted?.streams || []).find((st) => st.url && isPlayableMediaUrl(st.url));
    if (direct?.url) return res.redirect(302, direct.url);
    return res.status(422).type('text/plain').send('No direct media URL was detected. The supplied page is not a playable stream.');
  } catch (_) {
    return res.status(502).type('text/plain').send('Media resolution failed.');
  }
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
      if (!site || (isAnimeOnlySite(site) && type !== 'series')) return res.json({ streams: [] });
      const pageUrl = Buffer.from(baseId.slice(sep + 1), 'base64url').toString('utf8');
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
  const h = String(hostname || '').toLowerCase();
  return (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '0.0.0.0' ||
    h === '::1' ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)
  );
}

let _allowedCache = { t: 0, set: new Set() };
async function getAllowedHosts() {
  const now = Date.now();
  if (now - _allowedCache.t < 60 * 1000) {
    return new Set([..._allowedCache.set, ..._dynamicAllowedHosts, ...EXTRA_PROXY_HOSTS]);
  }
  const set = new Set([
    'archive.org', 'pixeldrain.com', 'pixeldrain.dev',
    'hubcloud.one', 'hubcloud.cx', 'hubcloud.ink', 'hubcloud.dad', 'hubcloud.mov',
    'hubcloud.xyz', 'hubcloud.club', 'hubcloud.day', 'hubcloud.fans',
    'gamerxyt.com', 'gdflix.dev', 'gdflix.dad', 'gdflix.io', 'new12.gdflix.io', 'gdflix.vip',
    'vikingfile.com', 'gadgetsweb.xyz',
    'drive.google.com', 'drive.usercontent.google.com', 'video-downloads.googleusercontent.com',
    'workers.dev', 'r2.dev',
    'kmhd.net', 'links.kmhd.me', 'movienation.mom', 'www.movienation.top', 'movienation.top',
  ]);
  for (const site of sites) {
    for (const seed of site.seeds || []) {
      try { set.add(new URL(seed).hostname); } catch (_) {}
    }
    for (const h of site.embedHosts || []) set.add(h.toLowerCase());
    try { set.add(new URL(await resolver.resolve(site)).hostname); } catch (_) {}
  }
  _allowedCache = { t: now, set };
  return new Set([...set, ..._dynamicAllowedHosts, ...EXTRA_PROXY_HOSTS]);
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
  if (!ALLOW_ANY_PROXY_HOST && !hostMatches(u.hostname, allowed)) return res.status(403).send(`Host not allowed: ${u.hostname}`);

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
      const rewritten = rewriteHlsPlaylist(playlist, target, getBaseUrl(req), allowed);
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

app.get('/debug/links', async (req, res) => {
  const site = siteById[req.query.site];
  const pageUrl = req.query.url;
  if (!site || !pageUrl) return res.status(400).json({ error: 'site and url required' });
  try {
    const { html, finalUrl, reason, rendererUsed } = await fetchHtmlWithFallback(pageUrl, {
      renderJs: site.id === 'katmoviehd' || req.query.js === '1',
      allowRenderer: true,
    });
    const $ = cheerio.load(String(html || ''));
    const links = [];
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href');
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      if (
        href &&
        !isBlockedUrl(href) &&
        (text || /download|drive|gofile|hubcloud|gdflix|vikingfile|mirror|stream|watch|internal|pixeldrain|kmhd/i.test(href))
      ) {
        links.push({ text: text.slice(0, 120), href });
      }
    });
    const iframeSrcs = [];
    $('iframe[src], embed[src], object[data]').each((_, el) => {
      const src = $(el).attr('src') || $(el).attr('data') || '';
      if (src) iframeSrcs.push(src);
    });
    const scriptCount = $('script').length;
    const sampleText = $('body').text().replace(/\s+/g, ' ').trim().slice(0, 600);
    res.json({
      htmlLen: String(html || '').length,
      finalUrl,
      reason,
      rendererUsed,
      shellDetected: /CleverCoreLoader|scripts\.cleverwebserver\.com/i.test(String(html || '')) || (links.length === 0 && iframeSrcs.length === 0),
      scriptCount,
      iframeSrcs: iframeSrcs.slice(0, 20),
      sampleText,
      linkCount: links.length,
      links: links.slice(0, 100),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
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
      allowAnyProxyHost: ALLOW_ANY_PROXY_HOST,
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
          <div class="sub">v4.8.1 · MalluMV · DVDPlay · MovieNation · PikaHD · KatMovieHD</div>
        </div>
      </div>

      <div class="row">
        <label>Install in Stremio</label>
        <div class="install">
          <input id="m" readonly value="${install}"/>
          <button class="primary" onclick="navigator.clipboard.writeText(document.getElementById('m').value)">Copy</button>
          <a class="btn ghost" href="${install}" target="_blank">Open manifest</a>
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
        Debug: <code>${baseUrl}/debug/search?site=mallumv&q=premam</code>
        · <code>${baseUrl}/debug/stream?imdb=tt3978720</code><br/>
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
