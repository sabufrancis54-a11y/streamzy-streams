'use strict';


const express = require('express');
const cors = require('cors');
const axios = require('axios');

const sites = require('./sites');
const resolver = require('./resolver');
const { searchSite, extractStreams, closeBrowser } = require('./scraper');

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
  if (!q) return 0;
  const map = { '4K': 60, '1440p': 50, '1080p': 40, '720p': 30, 'HD': 25, '480p': 20, 'SD': 15, '360p': 10 };
  return map[q] || 0;
}

function sortStreams(streams) {
  return streams.slice().sort((a, b) => {
    const ra = qualityRank(a.quality);
    const rb = qualityRank(b.quality);
    if (ra !== rb) return rb - ra;
    const pa = a.url ? 0 : 1;
    const pb = b.url ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const sa = a.sizeBytes || 0;
    const sb = b.sizeBytes || 0;
    if (sa !== sb) return sb - sa;
    return String(a.sourceSite || '').localeCompare(String(b.sourceSite || ''));
  });
}

const manifest = {
  id: 'org.stremio.streamzy',
  version: '3.4.0',
  name: 'Streamzy Streams',
  description: 'Streams from MalluMV + DVDPlay â€” quality sorted, posters included.',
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
  idPrefixes: sites.map((s) => s.id + ':'),
};

app.get('/manifest.json', (_req, res) => res.json(manifest));

// FIXED: split on & FIRST, then decode each value â€” handles "Tom & Jerry"
function parseExtra(extraStr) {
  const out = {};
  if (!extraStr) return out;
  for (const part of extraStr.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq === -1) {
      out[part] = '';
    } else {
      const key = part.slice(0, eq);
      let val = part.slice(eq + 1);
      try { val = decodeURIComponent(val); } catch (_) {}
      out[key] = val;
    }
  }
  return out;
}

async function catalogHandler(req, res) {
  try {
    const { type, id } = req.params;
    if (type !== 'movie') return res.json({ metas: [] });

    const siteId = id.replace(/^scrape_/, '');
    const site = siteById[siteId];
    if (!site) return res.json({ metas: [] });

    const extra = { ...parseExtra(req.params.extra), ...req.query };
    const query = typeof extra.search === 'string' ? extra.search : '';
    const skip = Math.max(0, parseInt(extra.skip, 10) || 0);

    const items = await searchSite(site, query);
    const metas = items.slice(skip, skip + 30).map((it) => ({
      id: site.id + ':' + Buffer.from(it.pageUrl).toString('base64url'),
      type: 'movie',
      name: it.title,
      poster: it.poster || undefined,
      description: '',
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
    const { type } = req.params;
    if (type !== 'movie') return res.json({ meta: null });

    const raw = decodeURIComponent(req.params.id);
    const sep = raw.indexOf(':');
    const siteId = raw.slice(0, sep);
    const encoded = raw.slice(sep + 1);
    const site = siteById[siteId];
    if (!site) return res.json({ meta: null });

    const pageUrl = Buffer.from(encoded, 'base64url').toString('utf8');
    res.json({
      meta: {
        id: raw,
        type: 'movie',
        name: pageUrl.split('/').filter(Boolean).pop() || 'Untitled',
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
    const u = new URL(pageUrl);
    const segs = u.pathname.split('/').filter(Boolean);
    let last = segs[segs.length - 1] || '';
    last = last.replace(/\.(html?|xhtml|php|aspx?)$/i, '');
    last = last.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!last) return '';
    return last.split(' ').slice(0, 3).join(' ');
  } catch (_) { return ''; }
}

function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function pickBestMatch(items, query) {
  const qTokens = new Set(normTitle(query).split(' ').filter((t) => t.length >= 3));
  if (qTokens.size === 0) return null;
  let best = null;
  let bestScore = 0;
  for (const it of items) {
    const tTokens = normTitle(it.title).split(' ').filter((t) => t.length >= 3);
    let score = 0;
    for (const t of tTokens) if (qTokens.has(t)) score++;
    if (score > bestScore) { bestScore = score; best = it; }
  }
  return bestScore >= 1 ? best : null;
}

async function extractAcrossSites(sourceSite, pageUrl) {
  const out = [];
  try {
    const { streams } = await extractStreams(pageUrl, sourceSite);
    for (const s of streams) out.push(Object.assign({}, s, { sourceSite: s.sourceSite || sourceSite.name }));
  } catch (err) {
    console.error('[cross] source', sourceSite.id, err.message);
  }

 const query = titleQueryFromUrl(pageUrl);
if (query) {
  const queryVariants = [...new Set([
    query,
    query.split(' ').slice(0, 2).join(' '),
    query.split(' ')[0],
  ].filter(Boolean))];
  const others = sites.filter((s) => s.id !== sourceSite.id);
  await Promise.all(
    others.map(async (other) => {
      try {
        let items = [];
        let usedQuery = query;
        for (const qv of queryVariants) {
          items = await searchSite(other, qv);
          if (items.length > 0) { usedQuery = qv; break; }
        }
        const match = pickBestMatch(items, usedQuery);
        if (!match) {
          console.log('[cross] no match on ' + other.id + ' for: ' + query);
          return;
        }
        // ... rest of extraction unchanged
          const { streams } = await extractStreams(match.pageUrl, other);
          for (const s of streams) out.push(Object.assign({}, s, { sourceSite: s.sourceSite || other.name }));
          console.log('[cross] ' + other.id + ' matched "' + match.title + '" -> ' + streams.length + ' streams');
        } catch (err) {
          console.error('[cross] ' + other.id, err.message);
        }
      })
    );
  }

  const seen = new Set();
  return out.filter((s) => {
    const key = s.url || s.externalUrl || '';
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function buildTitleLine(s) {
  const parts = [];
  if (s.sourceSite) parts.push(s.sourceSite);
  if (s.size) parts.push(s.size);
  if (s.host) parts.push(s.host);
  return parts.join(' â€¢ ') || 'Stream';
}

app.get('/stream/:type/:id.json', async (req, res) => {
  try {
    const { type } = req.params;
    if (type !== 'movie') return res.json({ streams: [] });

    const raw = decodeURIComponent(req.params.id);
    const sep = raw.indexOf(':');
    const siteId = raw.slice(0, sep);
    const encoded = raw.slice(sep + 1);
    const site = siteById[siteId];
    if (!site) return res.json({ streams: [] });

    const pageUrl = Buffer.from(encoded, 'base64url').toString('utf8');
    const extracted = await extractAcrossSites(site, pageUrl);
    const sorted = sortStreams(extracted);

    const baseUrl = req.protocol + '://' + req.get('host');
    const streams = [];

let skippedOpen = 0;
for (const s of sorted) {
  if (!s.url) { skippedOpen++; continue; }
  const titleLine = buildTitleLine(s);
  const qBadge = s.quality || 'Stream';
  const isHls = /\.m3u8/i.test(s.url);
  streams.push({
    name: qBadge,
    title: titleLine + (isHls ? ' â€¢ HLS' : ''),
    url: s.url,
    behaviorHints: { notWebReady: isHls },
  });
  streams.push({
    name: qBadge + ' PROXY',
    title: titleLine + ' â€¢ proxy' + (isHls ? ' â€¢ HLS' : ''),
    url: baseUrl + '/proxy?url=' + encodeURIComponent(s.url),
    behaviorHints: { notWebReady: isHls },
  });
}
if (skippedOpen > 0) console.log('[stream] skipped ' + skippedOpen + ' browser-only links');

    res.json({ streams, cacheMaxAge: 1800 });
  } catch (err) {
    console.error('[stream]', err.message);
    res.json({ streams: [] });
  }
});

let _allowedCache = { t: 0, set: new Set() };
async function getAllowedHosts() {
  const now = Date.now();
  if (now - _allowedCache.t < 60 * 1000) return _allowedCache.set;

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
    for (const seed of site.seeds || []) {
      try { set.add(new URL(seed).hostname); } catch (_) {}
    }
    for (const h of site.embedHosts || []) set.add(h.toLowerCase());
    try {
      const base = await resolver.resolve(site);
      set.add(new URL(base).hostname);
    } catch (_) {}
  }
  _allowedCache = { t: now, set };
  return set;
}

function hostMatches(hostname, allowedSet) {
  hostname = hostname.toLowerCase();
  if (allowedSet.has(hostname)) return true;
  for (const h of allowedSet) {
    if (hostname.endsWith('.' + h)) return true;
  }
  return false;
}

function rewriteM3u8(text, manifestUrl, proxyBase) {
  let baseUrl;
  try { baseUrl = new URL(manifestUrl); } catch (_) { return text; }

  const lines = text.split(/\r?\n/);
  return lines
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
  if (!hostMatches(u.hostname, allowed)) {
    console.log('[proxy] 403 host not allowed: ' + u.hostname);
    return res.status(403).send('Host not allowed: ' + u.hostname);
  }

  const proxyBase = req.protocol + '://' + req.get('host');

  try {
    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    };
    if (req.headers.range) headers.Range = req.headers.range;
    if (req.headers.referer) headers.Referer = req.headers.referer;
    else headers.Referer = 'https://' + u.hostname + '/';

    const upstream = await axios({
      url: target,
      method: 'GET',
      responseType: 'stream',
      maxRedirects: 8,
      timeout: 30000,
      validateStatus: () => true,
      headers,
    });

    const ct = (upstream.headers['content-type'] || '').toLowerCase();
    const isM3u8 = /\.m3u8(\?|$)/i.test(target) || ct.includes('mpegurl') || ct.includes('m3u8');

    if (isM3u8 && upstream.status < 400) {
      const chunks = [];
      upstream.data.on('data', (c) => chunks.push(c));
      upstream.data.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const rewritten = rewriteM3u8(body, target, proxyBase);
        res.status(upstream.status);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-store');
        res.send(rewritten);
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
  } catch (err) {
    console.error('[proxy]', err.message);
    if (!res.headersSent) res.status(502).send('Upstream error');
    else res.destroy();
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

app.get('/', (req, res) => {
  const base = req.protocol + '://' + req.get('host');
  res.type('text/plain').send(
    'Streamzy Streams â€” Stremio addon (v3.4)\n\n' +
    'Install URL:\n  ' + base + '/manifest.json\n'
  );
});

app.get('/debug/dotflix', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: 'missing url' });
  const axios = require('axios');
  try {
    const r = await axios.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': 'https://mallumv.study/',
      },
      timeout: 15000,
      validateStatus: () => true,
    });
    const html = String(r.data || '');
    const m3u8 = [...html.matchAll(/https?:\/\/[^\s"'<>]+?\.m3u8[^\s"'<>]*/gi)].map(m => m[0]);
    const mp4  = [...html.matchAll(/https?:\/\/[^\s"'<>]+?\.mp4[^\s"'<>]*/gi)].map(m => m[0]);
    const mkv  = [...html.matchAll(/https?:\/\/[^\s"'<>]+?\.mkv[^\s"'<>]*/gi)].map(m => m[0]);
    const iframes = [...html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]);
    res.json({
      status: r.status,
      length: html.length,
      m3u8: m3u8.slice(0, 5),
      mp4: mp4.slice(0, 5),
      mkv: mkv.slice(0, 5),
      iframes: iframes.slice(0, 5),
      snippet: html.slice(0, 800),
    });
  } catch (e) {
    res.json({ error: e.message });
  }
});

app.get('/debug/dotflix2', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: 'missing url' });
  const axios = require('axios');
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  const host = new URL(url).hostname;
  const shareId = url.split('/').filter(Boolean).pop();

  try {
    const r = await axios.get(url, {
      headers: { 'User-Agent': UA, 'Referer': 'https://mallumv.study/' },
      timeout: 15000, validateStatus: () => true,
    });
    const html = String(r.data || '');

    // Extract Next.js App Router RSC chunks
    const rscChunks = [];
    const pushRe = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
    let m;
    while ((m = pushRe.exec(html)) !== null) {
      try { rscChunks.push(JSON.parse('"' + m[1] + '"')); }
      catch (_) { rscChunks.push(m[1]); }
    }
    const rscAll = rscChunks.join('\n');

    // Try fetching the RSC payload directly (Next.js pattern)
    let rscDirect = null;
    try {
      const rscRes = await axios.get(url + (url.includes('?') ? '&' : '?') + '_rsc=1', {
        headers: { 'User-Agent': UA, 'Referer': url, 'RSC': '1' },
        timeout: 15000, validateStatus: () => true,
      });
      rscDirect = { status: rscRes.status, length: String(rscRes.data || '').length, snippet: String(rscRes.data || '').slice(0, 600) };
    } catch (e) { rscDirect = { error: e.message }; }

    const allText = html + '\n' + rscAll;
    const m3u8 = [...new Set([...allText.matchAll(/https?:\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/gi)].map(m => m[0]))];
    const mp4  = [...new Set([...allText.matchAll(/https?:\/\/[^\s"'<>\\]+?\.mp4[^\s"'<>\\]*/gi)].map(m => m[0]))];
    const mkv  = [...new Set([...allText.matchAll(/https?:\/\/[^\s"'<>\\]+?\.mkv[^\s"'<>\\]*/gi)].map(m => m[0]))];
    const apiCalls = [...new Set([...allText.matchAll(/["'](\/[a-z0-9_\/-]*(?:api|share|stream|video|file)[a-z0-9_\/-]*)["']/gi)].map(m => m[1]))];

    const apiEndpoints = [];
    for (const pattern of [
      `/api/share/${shareId}`, `/api/v1/share/${shareId}`, `/api/video/${shareId}`,
      `/api/info/${shareId}`, `/api/stream/${shareId}`, `/api/files/${shareId}`,
    ]) {
      try {
        const apiRes = await axios.get('https://' + host + pattern, {
          headers: { 'User-Agent': UA, 'Referer': url },
          timeout: 10000, validateStatus: () => true,
        });
        apiEndpoints.push({ path: pattern, status: apiRes.status, ct: apiRes.headers['content-type'], body: String(apiRes.data || '').slice(0, 400) });
      } catch (e) { apiEndpoints.push({ path: pattern, error: e.message }); }
    }

    res.json({
      status: r.status, htmlLength: html.length,
      rscChunkCount: rscChunks.length, rscTotalLength: rscAll.length,
      rscDirect,
      m3u8: m3u8.slice(0, 10), mp4: mp4.slice(0, 10), mkv: mkv.slice(0, 10),
      apiCalls: apiCalls.slice(0, 15),
      apiEndpoints,
      rscSnippet: rscAll.slice(0, 2000),
    });
  } catch (e) { res.json({ error: e.message }); }
});

app.get('/debug/dotflix3', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: 'missing url' });
  const axios = require('axios');
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  const host = new URL(url).hostname;
  const shareId = url.split('/').filter(Boolean).pop();

  try {
    // 1. Fetch HTML and collect all _next/static chunk URLs
    const pageRes = await axios.get(url, {
      headers: { 'User-Agent': UA, 'Referer': 'https://mallumv.study/' },
      timeout: 15000, validateStatus: () => true,
    });
    const html = String(pageRes.data || '');
    const chunks = [...new Set([...html.matchAll(/\/_next\/static\/chunks\/[a-zA-Z0-9._-]+\.js/g)].map(m => m[0]))];

    // Also grab chunks referenced in RSC payload
    const rscChunkRe = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
    let rm;
    while ((rm = rscChunkRe.exec(html)) !== null) {
      const s = rm[1].replace(/\\"/g, '"');
      const found = s.match(/\/_next\/static\/chunks\/[a-zA-Z0-9._-]+\.js/g) || [];
      for (const c of found) chunks.push(c);
    }
    const uniqueChunks = [...new Set(chunks)];

    // 2. Download each chunk and grep for API / video patterns
    const findings = [];
    for (const chunk of uniqueChunks.slice(0, 40)) {
      try {
        const js = await axios.get('https://' + host + chunk, {
          headers: { 'User-Agent': UA, 'Referer': url },
          timeout: 10000, validateStatus: () => true,
        });
        const body = String(js.data || '');
        if (body.length > 3000000) continue; // skip massive chunks
        const patterns = {
          apiPaths: [...new Set([...body.matchAll(/["'`](\/[a-zA-Z0-9_-]*(?:\/[a-zA-Z0-9_:-]+)*)["'`]/g)].map(m => m[1]))]
            .filter(p => /\/(api|share|video|stream|file|content|play|watch|hls|m3u8|source|download)/i.test(p)),
          m3u8Refs: [...new Set([...body.matchAll(/["'`]([^"'`]*\.m3u8[^"'`]*)["'`]/gi)].map(m => m[1]))].slice(0, 5),
          fetchCalls: [...new Set([...body.matchAll(/fetch\(\s*["'`]([^"'`]+)["'`]/g)].map(m => m[1]))].slice(0, 10),
          baseUrls: [...new Set([...body.matchAll(/["'`](https?:\/\/[a-zA-Z0-9.-]+\.[a-z]{2,}[^"'`]*)["'`]/gi)].map(m => m[1]))].slice(0, 10),
        };
        if (patterns.apiPaths.length || patterns.m3u8Refs.length || patterns.fetchCalls.length) {
          findings.push({ chunk, size: body.length, ...patterns });
        }
      } catch (e) { findings.push({ chunk, error: e.message }); }
    }

    // 3. Also try common Next.js API patterns with the shareId in the path
    const candidatePaths = [
      `/api/share/${shareId}`, `/api/v1/share/${shareId}`, `/api/files/${shareId}`,
      `/api/v2/share/${shareId}`, `/api/d/${shareId}`, `/api/s/${shareId}`,
      `/api/share/info/${shareId}`, `/api/share/${shareId}/info`,
      `/api/links/${shareId}`, `/api/resolve/${shareId}`,
    ];
    const apiTries = [];
    for (const p of candidatePaths) {
      try {
        const r = await axios.get('https://' + host + p, {
          headers: { 'User-Agent': UA, 'Referer': url, 'Accept': 'application/json' },
          timeout: 8000, validateStatus: () => true,
        });
        const ct = (r.headers['content-type'] || '');
        apiTries.push({ path: p, status: r.status, ct: ct.split(';')[0], snippet: String(r.data || '').slice(0, 200) });
      } catch (e) { apiTries.push({ path: p, error: e.message }); }
    }

    res.json({
      chunkCount: uniqueChunks.length,
      chunksAnalyzed: findings.length,
      findings,
      apiTries,
    });
  } catch (e) { res.json({ error: e.message }); }
});

app.get('/debug/dotflix4', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: 'missing url' });
  const axios = require('axios');
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  const host = new URL(url).hostname;
  const code = url.split('/').filter(Boolean).pop();

  const results = {};

  const getEndpoints = [
    `/api/share-verification?code=${code}`,
    `/api/extract-download?code=${code}`,
    `/api/generate-quick-download?code=${code}`,
    `/api/watch-entry?code=${code}`,
    `/api/share-artwork?lookup=${code}`,
  ];

  for (const ep of getEndpoints) {
    try {
      const r = await axios.get('https://' + host + ep, {
        headers: { 'User-Agent': UA, 'Referer': url, 'Accept': 'application/json' },
        timeout: 10000, validateStatus: () => true,
      });
      results['GET ' + ep] = {
        status: r.status,
        ct: (r.headers['content-type'] || '').split(';')[0],
        body: String(r.data || '').slice(0, 500),
      };
    } catch (e) { results['GET ' + ep] = { error: e.message }; }
  }

  const postEndpoints = [
    '/api/share-verification',
    '/api/extract-download',
    '/api/generate-quick-download',
    '/api/watch-entry',
  ];

  for (const ep of postEndpoints) {
    try {
      const r = await axios.post('https://' + host + ep, { code, shareCode: code, id: code }, {
        headers: { 'User-Agent': UA, 'Referer': url, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        timeout: 10000, validateStatus: () => true,
      });
      results['POST ' + ep] = {
        status: r.status,
        ct: (r.headers['content-type'] || '').split(';')[0],
        body: String(r.data || '').slice(0, 500),
      };
    } catch (e) { results['POST ' + ep] = { error: e.message }; }
  }

  res.json({ code, host, results });
});

app.get('/debug/clearcache', (_req, res) => {
  require('./scraper').clearCache();
  res.json({ ok: true, cleared: true });
});

app.use((_req, res) => res.status(404).send('Not found'));

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log('Addon ready: http://localhost:' + PORT + '/manifest.json');
});

async function shutdown() {
  console.log('Shutting down...');
  server.close();
  await closeBrowser();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
