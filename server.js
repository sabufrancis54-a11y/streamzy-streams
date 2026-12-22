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
const USE_LOGO_AS_POSTER_FALLBACK = process.env.USE_LOGO_AS_POSTER_FALLBACK === '1';
const IN_APP_ONLY = process.env.IN_APP_ONLY !== '0';

const SITE_META = {
  mallumv: { name: 'MalluMV', description: 'Malayalam & regional releases from MalluMV — direct HTTPS streams.' },
  dvdplay: { name: 'DVDPlay', description: 'Movies & series mirrors from DVDPlay — direct HTTPS streams.' },
  movienation: { name: 'MovieNation', description: 'Multi-language releases from MovieNation — direct HTTPS streams.' },
  pikahd: { name: 'PikaHD', description: 'HD & 4K releases from PikaHD — direct HTTPS streams.' },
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
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0]
    .trim();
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
// Netflix-style "S" logo as self-contained SVG data URI (no external dependency)
const netflixLogo =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">' +
    '<rect width="256" height="256" fill="#000000"/>' +
    '<path d="M80 50 L80 206 L112 206 L112 110 L144 206 L176 206 L176 50 L144 50 L144 146 L112 50 Z" fill="#E50914"/>' +
    '</svg>'
  );

return {
id: 'org.stremio.streamzy',
version: '4.5.0',
name: 'Streamzy Streams',
description:
  'Premium HTTPS streams from MalluMV, DVDPlay, MovieNation, PikaHD & KatMovieHD. ' +
  'Supports movies, series, anime & more. Features 4K SDR, auto-domain resolution, and minimal buffering.',
logo: logoUrl || netflixLogo,
background: 'https://images.unsplash.com/photo-1574375927938-d5a98e8ffe85?q=80&w=2669&auto=format&fit=crop',
resources: ['catalog', 'meta', 'stream'],
types: ['movie', 'series', 'anime', 'other'],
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
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json(buildManifest(getBaseUrl(req)));
});

function qualityRank(q) {
  const map = {
    '4K': 60,
    '1440p': 50,
    '1080p': 40,
    '720p': 30,
    HD: 25,
    '480p': 20,
    SD: 15,
    '360p': 10,
    AUTO: 5,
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
      try {
        v = decodeURIComponent(v);
      } catch (_) {}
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
  return /\b(season|s\d{1,2}|ep\.?\s*\d+|episode|series|web\s*series|tv\s*show|complete)\b/i.test(
    txt
  );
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

    // For IMDb IDs we let Cinemeta handle meta; return null so Stremio uses its own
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
        $('h1, .entry-title, .post-title, .movie-title, .mainTitle').first().text() ||
        $('meta[property="og:title"]').attr('content') ||
        $('title').first().text() ||
        '';
      title = cleanTitle(
        rawHeading.replace(/\s*[-|–]\s*(MalluMV|DVDPlay|MalluMv).*$/i, ''),
        pageUrl
      );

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
    const last = (segs[segs.length - 1] || '')
      .replace(/\.(html?|xhtml|php|aspx?)$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    return normTitle(last).split(' ').filter(Boolean).slice(0, 5).join(' ');
  } catch (_) {
    return '';
  }
}

function pickBestMatch(items, query) {
  const normQ = normTitle(query);
  const qTokens = normQ.split(' ').filter((t) => t.length >= 2);
  if (!qTokens.length) return null;

  let best = null;
  let bestScore = 0;

  for (const it of items) {
    const normItem = normTitle(it.title);
    const itemTokens = new Set(normItem.split(' ').filter((t) => t.length >= 2));

    let score = 0;
    for (const t of qTokens) {
      if (itemTokens.has(t)) score += 2;
      else if (normItem.includes(t)) score += 1;
    }
    // Strong bonus for full phrase match
    if (normQ && normItem && (normItem.includes(normQ) || normQ.includes(normItem))) score += 4;
    // Prefer shorter titles when scores equal (less noise)
    if (score > bestScore || (score === bestScore && score > 0 && normItem.length < (best ? normTitle(best.title).length : 999))) {
      bestScore = score;
      best = it;
    }
  }

  // Require at least half the query tokens matched
  const minScore = Math.max(2, Math.ceil(qTokens.length * 0.6));
  return bestScore >= minScore ? best : null;
}

const _dynamicAllowedHosts = new Set();
function recordHosts(hosts) {
  for (const h of hosts || []) if (h) _dynamicAllowedHosts.add(String(h).toLowerCase());
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function extractAcrossSites(sourceSite, pageUrl) {
  const out = [];
  const sourceLabel = getSiteName(sourceSite);
  try {
    const { streams, responseHosts } = await withTimeout(
      extractStreams(pageUrl, sourceSite),
      28000
    );
    recordHosts(responseHosts);
    streams.forEach((s) => out.push({ ...s, sourceSite: s.sourceSite || sourceLabel }));
  } catch (err) {
    console.error('[cross] source', sourceSite.id, err.message);
  }

  const query = titleQueryFromUrl(pageUrl);
  if (query) {
    const others = sites.filter((s) => s.id !== sourceSite.id);
    await Promise.allSettled(
      others.map(async (other) => {
        try {
          const items = await withTimeout(searchSite(other, query), 12000);
          const match = pickBestMatch(items, query);
          if (!match) return;
          const { streams, responseHosts } = await withTimeout(
            extractStreams(match.pageUrl, other),
            22000
          );
          recordHosts(responseHosts);
          streams.forEach((s) => out.push({ ...s, sourceSite: getSiteName(other) }));
        } catch (_) {}
      })
    );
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
    const r = await axios.get(
      `https://v3-cinemeta.strem.io/meta/${cinemetaType}/${imdbId}.json`,
      {
        timeout: 8000,
        validateStatus: () => true,
      }
    );
    const meta = r.data && r.data.meta;
    if (!meta || !meta.name) {
      console.log('[imdb] no cinemeta for', imdbId);
      return [];
    }
    const title = meta.name;
    const year = meta.year || (meta.releaseInfo || '').toString().slice(0, 4);
    const searchQueries = [title];
    if (year) searchQueries.push(`${title} ${year}`);
    console.log('[imdb] searching', title, year || '', 'across sites');
    const out = [];

    await Promise.allSettled(
      sites.map(async (site) => {
        try {
          let streamsFound = false;
          // Try up to 3 search queries (e.g., "Mutiny", "Mutiny 2026")
          for (const q of searchQueries) {
            if (streamsFound) break;
            
            const items = await withTimeout(searchSite(site, q), 14000);
            
            // Get the top 3 best matches instead of just 1
            const normQ = normTitle(q);
            const qTokens = normQ.split(' ').filter((t) => t.length >= 2);
            
            const scoredItems = items.map(it => {
              const normItem = normTitle(it.title);
              const itemTokens = new Set(normItem.split(' ').filter((t) => t.length >= 2));
              let score = 0;
              for (const t of qTokens) {
                if (itemTokens.has(t)) score += 2;
                else if (normItem.includes(t)) score += 1;
              }
              if (normQ && normItem && (normItem.includes(normQ) || normQ.includes(normItem))) score += 4;
              return { item: it, score };
            }).filter(x => x.score >= 2).sort((a, b) => b.score - a.score);

            // Try the top 3 matches until we find streams
            for (let i = 0; i < Math.min(3, scoredItems.length); i++) {
              const match = scoredItems[i].item;
              console.log(`[imdb] trying match ${i+1} on ${site.id} -> ${match.pageUrl}`);
              
              const { streams, responseHosts } = await withTimeout(
                extractStreams(match.pageUrl, site),
                28000
              );
              
              if (streams && streams.length > 0) {
                recordHosts(responseHosts);
                streams.forEach((s) => out.push({ ...s, sourceSite: getSiteName(site) }));
                streamsFound = true;
                console.log(`[imdb] SUCCESS: found ${streams.length} streams on ${site.id}`);
                break; // Stop trying other matches on this site, we got streams
              }
            }
            
            if (!streamsFound) {
              console.log(`[imdb] no streams found on ${site.id} for ${q}`);
            }
          }
        } catch (err) {
          console.error('[imdb]', site.id, err.message);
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
    /\/api\/file\/|googleusercontent\.com|\/stream|\/download|workers\.dev|pixeldrain\.(dev|com)\/api\/file/i.test(
      u
    )
  );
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
    s.size ? `${s.size}` : '',
    s.host,
  ].filter(Boolean);

  const header = cleanTitle(s.releaseTitle || sourceName, '');
  const detailLine = tags.join(' • ');
  const bingeGroup = `streamzy-${sourceName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${q.toLowerCase()}`;

  if (s.url && isPlayableMediaUrl(s.url)) {
    const isHls = /\.m3u8/i.test(s.url);
    const isMkv = /\.mkv/i.test(s.url);
    const hints = {
      notWebReady: isHls || isMkv,
      bingeGroup,
    };
    // Prefer proxy for hosts that often need Referer
    const needsProxy =
      /pixeldrain|hubcloud|gamerxyt|workers\.dev|googleusercontent/i.test(s.url);

    const streams = [
      {
        name: `${sourceName} • ${q}`,
        title: `${header}\n${detailLine}\nDirect HTTPS`,
        url: s.url,
        behaviorHints: hints,
      },
    ];
    if (needsProxy) {
      streams.push({
        name: `${sourceName} PROXY • ${q}`,
        title: `${header}\n${detailLine}\nProxy`,
        url: `${baseUrl}/proxy?url=${encodeURIComponent(s.url)}`,
        behaviorHints: hints,
      });
    }
    return streams;
  }

  if (IN_APP_ONLY) return [];

  const extTarget = s.externalUrl || s.url;
  if (extTarget && !isBlockedUrl(extTarget)) {
    return [
      {
        name: `${sourceName} EXT • ${q}`,
        title: `${header}\n${detailLine}\nExternal`,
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

    console.log('[stream] request', type, raw);

    let extracted = [];
    if (raw.startsWith('tt')) {
      // Global search / IMDb path — this is the critical path for HDHub-style behaviour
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

    const streams = sortStreams(extracted).flatMap((s) => buildStreamObjects(s, baseUrl));
    console.log('[stream] returning', streams.length, 'streams for', raw);
    res.json({ streams, cacheMaxAge: 1800 });
  } catch (err) {
    console.error('[stream]', err.message);
    res.json({ streams: [] });
  }
});

let _allowedCache = { t: 0, set: new Set() };
async function getAllowedHosts() {
  const now = Date.now();
  if (now - _allowedCache.t < 60 * 1000)
    return new Set([..._allowedCache.set, ..._dynamicAllowedHosts]);
  const set = new Set([
    'archive.org',
    'pixeldrain.com',
    'pixeldrain.dev',
    'hubcloud.one',
    'hubcloud.cx',
    'hubcloud.ink',
    'hubcloud.dad',
    'hubcloud.mov',
    'hubcloud.xyz',
    'hubcloud.club',
    'hubcloud.day',
    'hubcloud.fans',
    'gamerxyt.com',
    'gdflix.dev',
    'gdflix.dad',
    'gdflix.io',
    'vikingfile.com',
    'gadgetsweb.xyz',
    'drive.google.com',
    'drive.usercontent.google.com',
    'video-downloads.googleusercontent.com',
    'workers.dev',
    'r2.dev',
  ]);
  for (const site of sites) {
    for (const seed of site.seeds || []) {
      try {
        set.add(new URL(seed).hostname);
      } catch (_) {}
    }
    for (const h of site.embedHosts || []) set.add(h.toLowerCase());
    try {
      set.add(new URL(await resolver.resolve(site)).hostname);
    } catch (_) {}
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
  if (!target || typeof target !== 'string' || isBlockedUrl(target))
    return res.status(400).send('Invalid url');
  let u;
  try {
    u = new URL(target);
  } catch (_) {
    return res.status(400).send('Invalid url');
  }
  const allowed = await getAllowedHosts();
  if (!hostMatches(u.hostname, allowed))
    return res.status(403).send(`Host not allowed: ${u.hostname}`);

  try {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: `https://${u.hostname}/`,
      Accept: '*/*',
    };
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

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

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
      if (
        href &&
        !isBlockedUrl(href) &&
        (text || /download|drive|gofile|hubcloud|gdflix|vikingfile|mirror|stream|watch|internal|pixeldrain/i.test(href))
      ) {
        links.push({ text: text.slice(0, 120), href });
      }
    });
    res.json({ linkCount: links.length, links: links.slice(0, 100) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/debug/search', async (req, res) => {
  const site = siteById[req.query.site || 'mallumv'];
  const q = req.query.q || '';
  if (!site) return res.status(400).json({ error: 'bad site' });
  try {
    const items = await searchSite(site, q);
    res.json({ count: items.length, items: items.slice(0, 20) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/debug/stream', async (req, res) => {
  const imdb = req.query.imdb;
  const type = req.query.type || 'movie';
  if (!imdb) return res.status(400).json({ error: 'imdb required' });
  try {
    const extracted = await extractFromImdbId(imdb, type);
    res.json({ count: extracted.length, streams: extracted.slice(0, 15) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/debug/clearcache', (_req, res) => {
  clearCache();
  res.json({ ok: true, cleared: true });
});

app.get('/configure', (req, res) => {
  const baseUrl = getBaseUrl(req);
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Streamzy Streams — Install</title>
<style>
  :root { --primary:#e50914; --glass:rgba(15,15,15,0.82); }
  * { box-sizing:border-box; }
  body {
    margin:0; padding:0;
    font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;
    background:url('https://images.unsplash.com/photo-1574375927938-d5a98e8ffe85?q=80&w=2669&auto=format&fit=crop') no-repeat center center fixed;
    background-size:cover;
    color:#fff;
    min-height:100vh;
    display:flex; justify-content:center; align-items:center;
  }
  .overlay { position:fixed; inset:0; background:radial-gradient(circle at center, transparent 0%, #000 120%); z-index:-1; }
  .card {
    background:var(--glass);
    backdrop-filter:blur(14px);
    -webkit-backdrop-filter:blur(14px);
    padding:48px 40px;
    border-radius:22px;
    text-align:center;
    max-width:560px; width:92%;
    border:1px solid rgba(255,255,255,0.08);
    box-shadow:0 30px 80px rgba(0,0,0,0.7);
  }
  .logo {
    width:88px; height:88px; margin:0 auto 18px;
    background:#000; border-radius:16px;
    display:flex; align-items:center; justify-content:center;
    box-shadow:0 8px 30px rgba(229,9,20,0.45);
  }
  .logo svg { width:60px; height:60px; }
  h1 { margin:0 0 8px; font-size:2.2em; font-weight:800; letter-spacing:0.5px; }
  .badge {
    display:inline-block; background:#222; color:#bbb;
    padding:5px 12px; border-radius:20px; font-size:0.75em;
    text-transform:uppercase; letter-spacing:1.5px; margin-bottom:22px;
  }
  p.desc { color:#cfcfcf; font-size:1.05em; line-height:1.6; margin:0 0 28px; }
  .btn {
    display:inline-block;
    background:var(--primary); color:#fff;
    padding:16px 38px; text-decoration:none;
    border-radius:8px; font-weight:700; font-size:1.15em;
    box-shadow:0 6px 20px rgba(229,9,20,0.5);
    transition:transform .2s, box-shadow .2s, background .2s;
  }
  .btn:hover { background:#f40612; transform:translateY(-2px); box-shadow:0 10px 28px rgba(229,9,20,0.7); }
  .sites {
    margin-top:34px; padding-top:22px;
    border-top:1px solid rgba(255,255,255,0.08);
    font-size:0.9em; color:#888;
  }
  .sites span {
    display:inline-block; margin:4px 6px;
    background:rgba(255,255,255,0.05);
    padding:5px 11px; border-radius:5px;
    border:1px solid rgba(255,255,255,0.06);
  }
  .manifest {
    margin-top:22px; font-size:0.8em; color:#666;
    word-break:break-all;
  }
  .manifest code {
    background:rgba(255,255,255,0.04);
    padding:3px 8px; border-radius:4px; color:#aaa;
  }
</style>
</head>
<body>
<div class="overlay"></div>
<div class="card">
  <div class="logo">
    <svg viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg">
      <path d="M80 50 L80 206 L112 206 L112 110 L144 206 L176 206 L176 50 L144 50 L144 146 L112 50 Z" fill="#E50914"/>
    </svg>
  </div>
  <h1>Streamzy Streams</h1>
  <div class="badge">v4.5.0 &bull; Premium Addon</div>
  <p class="desc">
    High-quality HTTPS streams from <b>5 major sources</b>.<br>
    4K SDR &bull; Auto-domain resolution &bull; Minimal buffering.<br>
    Movies, Series, Anime &amp; More.
  </p>
  <a class="btn" href="stremio://${baseUrl.replace(/^https?:\/\//,'')}/manifest.json">Install Addon</a>
  <div class="sites">
    <span>MalluMV</span><span>DVDPlay</span><span>MovieNation</span><span>PikaHD</span><span>KatMovieHD</span>
  </div>
  <div class="manifest">Manifest: <code>${baseUrl}/manifest.json</code></div>
</div>
</body>
</html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

app.get('/', (req, res) => {
const baseUrl = getBaseUrl(req);
res.type('text/plain').send(
`Streamzy Streams v4.5.0\nInstall: ${baseUrl}/manifest.json\nConfigure: ${baseUrl}/configure\nDebug: ${baseUrl}/debug/search?site=mallumv&q=premam\n`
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
