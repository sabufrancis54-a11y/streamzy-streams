'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const resolver = require('./resolver');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const http = axios.create({
  timeout: 15000,
  maxRedirects: 8,
  validateStatus: (s) => s >= 200 && s < 400,
  headers: {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,ml;q=0.8',
  },
});

const VIDEO_EXT_RE = /\.(m3u8|mp4|mkv|webm|m4v|mov|mpd)(\?|#|$)/i;
const SOCIAL_HOST_RE = /(?:^|\.)(?:facebook\.com|twitter\.com|x\.com|instagram\.com|t\.me|telegram\.me|whatsapp\.com|youtube\.com|youtu\.be|pinterest\.com|reddit\.com|discord\.gg)(?:\/|$)/i;
const BAD_POSTER_RE = /(logo|icon|favicon|sprite|avatar|placeholder|blank|spacer|popcorn|banner[-_]?ad|\.svg(\?|$))/i;

const FILE_HOSTS =
  /hubcloud\.(one|cx|ink|dad|mov)|gdflix|vikingfile|dotflix|gofile|drive\.google|drive\.usercontent|drive\.googleusercontent|pixeldrain|streamtape|dood|filemoon|mega\.nz|mediafire|1fichier|streamlare|mp4upload|instadl/i;

const _searchCache = new Map();
const _streamCache = new Map();
const SEARCH_TTL = 5 * 60 * 1000;
const STREAM_TTL = 10 * 60 * 1000;

function clearCache() {
  _searchCache.clear();
  _streamCache.clear();
}

let _browser = null;
async function closeBrowser() {
  if (_browser && typeof _browser.close === 'function') {
    try { await _browser.close(); } catch (_) {}
    _browser = null;
  }
}

function absoluteUrl(base, href) {
  if (!href) return null;
  const trimmed = String(href).trim();
  if (!trimmed || trimmed.startsWith('javascript:') || trimmed.startsWith('mailto:') || trimmed === '#') return null;
  try {
    return new URL(trimmed, base).toString();
  } catch (_) {
    return null;
  }
}

function parseHost(u) {
  try { return new URL(u).hostname.replace(/^www\./i, ''); } catch (_) { return ''; }
}

function extractPosterFromEl($, el, baseUrl) {
  const $el = $(el);
  const candidates = [];

  const pushCandidate = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    let u = raw.trim();
    if (u.includes(',')) {
      u = u.split(',')[0].trim().split(/\s+/)[0];
    }
    const bgMatch = u.match(/url\(["']?([^"')]+)["']?\)/i);
    if (bgMatch) u = bgMatch[1];
    if (!u || u.startsWith('data:')) return;
    const abs = absoluteUrl(baseUrl, u);
    if (!abs || BAD_POSTER_RE.test(abs)) return;
    candidates.push(abs);
  };

  $el.find('img').each((_, img) => {
    const $img = $(img);
    for (const attr of ['data-src', 'data-lazy-src', 'data-original', 'data-srcset', 'srcset', 'src']) {
      pushCandidate($img.attr(attr));
    }
  });

  for (const attr of ['data-bg', 'data-background', 'style']) {
    pushCandidate($el.attr(attr));
  }
  $el.find('[style*="background"]').each((_, node) => {
    pushCandidate($(node).attr('style'));
  });

  return candidates[0] || '';
}

function parseSizeLabel(text) {
  const m = String(text || '').match(/\b(\d+(?:\.\d+)?)\s*(GB|MB|TB)\b/i);
  return m ? `${m[1]}${m[2].toUpperCase()}` : '';
}

function parseSizeBytes(text) {
  const m = String(text || '').match(/\b(\d+(?:\.\d+)?)\s*(GB|MB|TB)\b/i);
  if (!m) return 0;
  const val = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === 'TB') return val * 1024 ** 4;
  if (unit === 'GB') return val * 1024 ** 3;
  if (unit === 'MB') return val * 1024 ** 2;
  return 0;
}

function parseQuality(text) {
  const t = String(text || '');
  if (/4K|2160P|UHD/i.test(t)) return '4K';
  if (/1440P|2K/i.test(t)) return '1440p';
  if (/1080P|FHD/i.test(t)) return '1080p';
  if (/720P|HD/i.test(t)) return '720p';
  if (/480P/i.test(t)) return '480p';
  if (/360P/i.test(t)) return '360p';
  return 'AUTO';
}

function parseReleaseMeta(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  const quality = parseQuality(text);

  const sourceTag =
    /TRUE\s*WEB-?DL/i.test(text) ? 'TRUE WEB-DL' :
    /WEB-?DL/i.test(text) ? 'WEB-DL' :
    /WEBRip/i.test(text) ? 'WEBRip' :
    /HQ\s*HDRip/i.test(text) ? 'HQ HDRip' :
    /HDRip/i.test(text) ? 'HDRip' :
    /BluRay|BD-?Rip/i.test(text) ? 'BluRay' : '';

  const hdrTag =
    /DOLBY\s*VISION|\bDV\b/i.test(text) ? 'DV' :
    /HDR10\+?/i.test(text) ? 'HDR10' :
    /4K\s*SDR|\bSDR\b/i.test(text) ? 'SDR' : '';

  const codecTag =
    /HEVC|x265/i.test(text) ? 'HEVC' :
    /AV1/i.test(text) ? 'AV1' :
    /AVC|x264/i.test(text) ? 'AVC' : '';

  const cbfcMatch = text.match(/\bCBFC\s*(?:[-–:]\s*)?(U\/?A\d*\+?|A|U)\b/i);
  const cbfc = cbfcMatch ? `CBFC ${cbfcMatch[1].toUpperCase()}` : '';

  const audioParts = [];
  if (/DD\+\s*5\.1|DD\+5\.1/i.test(text)) audioParts.push('DD+ 5.1');
  if (/ATMOS/i.test(text)) audioParts.push('ATMOS');
  if (/AAC\s*2\.0|\bAAC\b/i.test(text)) audioParts.push('AAC 2.0');
  const audioTag = audioParts.join(' + ');

  const langBracket = (text.match(/\[([^\]]+)\]/) || [])[1] || '';
  const langs = langBracket
    ? langBracket.replace(/\s*\+\s*/g, ' / ').trim()
    : (/malayalam/i.test(text) ? 'Malayalam' : '');

  const multiLang =
    /MULTI\s*LANG/i.test(text) ||
    (langs.includes('/') && langs.split('/').length >= 2);

  return {
    quality,
    sourceTag,
    hdrTag,
    codecTag,
    cbfc,
    audioTag,
    langs,
    multiLang,
    hasEsub: /\bESub\b/i.test(text),
    untouched: /\bUNTOUCHED\b/i.test(text),
    size: parseSizeLabel(text),
    sizeBytes: parseSizeBytes(text),
  };
}

async function searchSite(site, query = '') {
  const baseUrl = await resolver.resolve(site);
  const cacheKey = `${site.id}|${baseUrl}|${query.toLowerCase()}`;
  const cached = _searchCache.get(cacheKey);
  if (cached && Date.now() - cached.t < SEARCH_TTL) return cached.items;

  const candidateUrls = [];
  if (query) {
    const q = encodeURIComponent(query);
    for (const pat of site.searchPaths || ['/?s={q}']) {
      candidateUrls.push(absoluteUrl(baseUrl, pat.replace('{q}', q)));
    }
  } else {
    candidateUrls.push(baseUrl);
    for (const seed of site.seeds || []) candidateUrls.push(absoluteUrl(baseUrl, seed));
  }

  const items = [];
  const seenUrls = new Set();

  for (const target of candidateUrls.filter(Boolean)) {
    try {
      const res = await http.get(target);
      const $ = cheerio.load(String(res.data || ''));
      const cards = $('article, .post, .item, .movie-item, .result-item, .entry, .thumb').toArray();
      const pool = cards.length ? cards : $('a[href]').toArray();

      for (const el of pool) {
        const $el = $(el);
        const anchor = $el.is('a') ? $el : $el.find('a[href]').first();
        const href = anchor.attr('href');
        const pageUrl = absoluteUrl(target, href);
        if (!pageUrl || seenUrls.has(pageUrl)) continue;
        if (/(category|tag|page|wp-login|telegram|dmca|privacy|contact|search)/i.test(new URL(pageUrl).pathname)) continue;

        const title = (
          anchor.attr('title') ||
          $el.find('.title, .entry-title, h2, h3').first().text() ||
          anchor.text() ||
          ''
        ).replace(/\s+/g, ' ').trim();
        if (!title || title.length < 2) continue;

        const poster = extractPosterFromEl($, el, target);
        seenUrls.add(pageUrl);
        items.push({ title, pageUrl, poster });
        if (items.length >= 60) break;
      }
      if (items.length >= 15) break;
    } catch (_) {}
  }

  _searchCache.set(cacheKey, { t: Date.now(), items });
  return items;
}

function collectMediaUrlsFromText(text, baseUrl) {
  const out = new Set();
  const matches = String(text || '').match(/https?:\/\/[^\s"'<>\\)]+/gi) || [];
  for (let raw of matches) {
    raw = raw.replace(/[,;]+$/, '');
    const abs = absoluteUrl(baseUrl, raw);
    if (!abs || SOCIAL_HOST_RE.test(abs)) continue;
    if (VIDEO_EXT_RE.test(abs) || /workers\.dev|googleusercontent\.com|pixeldrain\.dev\/api\/file/i.test(abs)) {
      out.add(abs);
    }
  }
  return [...out];
}

function addDirect(found, url, meta = {}) {
  if (!url || SOCIAL_HOST_RE.test(url)) return;
  const key = `direct|${url}`;
  if (found.has(key)) return;
  found.set(key, {
    url,
    host: meta.host || parseHost(url),
    mirrorLabel: meta.mirrorLabel || '',
    quality: meta.quality || parseQuality(url),
    size: meta.size || '',
    sizeBytes: meta.sizeBytes || 0,
    releaseTitle: meta.releaseTitle || '',
    ...meta.releaseMeta,
  });
}

function addExternal(found, externalUrl, meta = {}) {
  if (!externalUrl || SOCIAL_HOST_RE.test(externalUrl)) return;
  const key = `ext|${externalUrl}`;
  if (found.has(key)) return;
  found.set(key, {
    externalUrl,
    host: meta.host || parseHost(externalUrl),
    mirrorLabel: meta.mirrorLabel || '',
    quality: meta.quality || parseQuality(externalUrl),
    size: meta.size || '',
    sizeBytes: meta.sizeBytes || 0,
    releaseTitle: meta.releaseTitle || '',
    ...meta.releaseMeta,
  });
}

async function resolveViaBrowserless(url, found, responseHosts) {
  const token = process.env.BROWSERLESS_TOKEN;
  if (!token) return;
  try {
    const endpoint = `https://chrome.browserless.io/content?token=${encodeURIComponent(token)}`;
    const r = await axios.post(endpoint, { url, gotoOptions: { waitUntil: 'networkidle2', timeout: 20000 } }, { timeout: 25000 });
    const html = String(r.data || '');
    try { responseHosts.add(new URL(url).hostname); } catch (_) {}
    for (const u of collectMediaUrlsFromText(html, url)) {
      addDirect(found, u, { host: parseHost(u) });
    }
  } catch (_) {}
}

async function resolveHubCloud(url, found, responseHosts, meta = {}) {
  try {
    const res = await http.get(url, { headers: { Referer: url } });
    const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) || url;
    try { responseHosts.add(new URL(finalUrl).hostname); } catch (_) {}

    if (VIDEO_EXT_RE.test(finalUrl)) {
      addDirect(found, finalUrl, { ...meta, host: parseHost(finalUrl) });
      return;
    }

    const html = String(res.data || '');
    const directUrls = collectMediaUrlsFromText(html, finalUrl);
    for (const u of directUrls) {
      addDirect(found, u, { ...meta, host: parseHost(u) });
    }

    if (found.size === 0) {
      const $ = cheerio.load(html);
      const nextLinks = [];
      $('a[href], button[data-href], iframe[src]').each((_, el) => {
        const href = $(el).attr('href') || $(el).attr('data-href') || $(el).attr('src') || '';
        const text = $(el).text() || '';
        if (/download|server|cloud|hub|workers|pixeldrain|gofile|stream|watch/i.test(href + ' ' + text)) {
          const abs = absoluteUrl(finalUrl, href);
          if (abs && !SOCIAL_HOST_RE.test(abs)) nextLinks.push(abs);
        }
      });

      for (const next of nextLinks.slice(0, 5)) {
        if (VIDEO_EXT_RE.test(next)) {
          addDirect(found, next, { ...meta, host: parseHost(next) });
          continue;
        }
        try {
          const r2 = await http.get(next, { headers: { Referer: finalUrl } });
          const f2 = (r2.request && r2.request.res && r2.request.res.responseUrl) || next;
          try { responseHosts.add(new URL(f2).hostname); } catch (_) {}
          if (VIDEO_EXT_RE.test(f2)) addDirect(found, f2, { ...meta, host: parseHost(f2) });
          for (const u of collectMediaUrlsFromText(String(r2.data || ''), f2)) {
            addDirect(found, u, { ...meta, host: parseHost(u) });
          }
        } catch (_) {}
      }
    }
  } catch (_) {}

  if (![...found.values()].some((x) => x.url)) {
    await resolveViaBrowserless(url, found, responseHosts);
  }
}

async function resolveGdflix(url, found, responseHosts, meta = {}, depth = 0) {
  if (depth > 2) return;
  try {
    const res = await http.get(url, { headers: { Referer: url } });
    const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) || url;
    try { responseHosts.add(new URL(finalUrl).hostname); } catch (_) {}

    if (VIDEO_EXT_RE.test(finalUrl)) {
      addDirect(found, finalUrl, { ...meta, host: parseHost(finalUrl) });
      return;
    }
    if (/hubcloud\./i.test(finalUrl)) {
      await resolveHubCloud(finalUrl, found, responseHosts, meta);
      return;
    }

    const html = String(res.data || '');
    for (const u of collectMediaUrlsFromText(html, finalUrl)) {
      addDirect(found, u, { ...meta, host: parseHost(u) });
    }

    const $ = cheerio.load(html);
    const candidates = [];
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const text = $(el).text() || '';
      if (/hubcloud|gofile|pixeldrain|workers\.dev|drive\.google|instant|direct|download/i.test(href + ' ' + text)) {
        const abs = absoluteUrl(finalUrl, href);
        if (abs && !SOCIAL_HOST_RE.test(abs)) candidates.push(abs);
      }
    });

    for (const cand of candidates.slice(0, 6)) {
      if (/hubcloud\./i.test(cand)) await resolveHubCloud(cand, found, responseHosts, meta);
      else if (VIDEO_EXT_RE.test(cand)) addDirect(found, cand, { ...meta, host: parseHost(cand) });
    }
  } catch (_) {}

  if (![...found.values()].some((x) => x.url)) {
    await resolveViaBrowserless(url, found, responseHosts);
  }
}

async function resolveVikingfile(url, found, responseHosts, meta = {}) {
  try {
    responseHosts.add(new URL(url).hostname);
    const res = await http.get(url, { headers: { Referer: url } });
    const html = String(res.data || '');
    for (const u of collectMediaUrlsFromText(html, url)) {
      addDirect(found, u, { ...meta, host: parseHost(u) });
    }
  } catch (_) {}
  if (![...found.values()].some((x) => x.url)) {
    await resolveViaBrowserless(url, found, responseHosts);
  }
}

async function resolveDownload(url, found, responseHosts, meta = {}) {
  if (!url || SOCIAL_HOST_RE.test(url)) return;
  try { responseHosts.add(new URL(url).hostname); } catch (_) {}

  const beforeDirect = [...found.values()].filter((x) => x.url).length;

  if (/hubcloud\.(one|cx|ink|dad|mov)/i.test(url)) {
    await resolveHubCloud(url, found, responseHosts, meta);
  } else if (/gdflix/i.test(url)) {
    await resolveGdflix(url, found, responseHosts, meta);
  } else if (/vikingfile\./i.test(url)) {
    await resolveVikingfile(url, found, responseHosts, meta);
  } else if (VIDEO_EXT_RE.test(url)) {
    addDirect(found, url, { ...meta, host: parseHost(url) });
  } else {
    try {
      const res = await http.get(url, { headers: { Referer: url } });
      const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) || url;
      try { responseHosts.add(new URL(finalUrl).hostname); } catch (_) {}
      if (VIDEO_EXT_RE.test(finalUrl)) {
        addDirect(found, finalUrl, { ...meta, host: parseHost(finalUrl) });
      }
      for (const u of collectMediaUrlsFromText(String(res.data || ''), finalUrl)) {
        addDirect(found, u, { ...meta, host: parseHost(u) });
      }
    } catch (_) {}
  }

  const afterDirect = [...found.values()].filter((x) => x.url).length;
  if (afterDirect === beforeDirect) {
    addExternal(found, url, meta);
  }
}

async function extractStreams(pageUrl, site) {
  const cacheKey = `${site.id}|${pageUrl}`;
  const cached = _streamCache.get(cacheKey);
  if (cached && Date.now() - cached.t < STREAM_TTL) return cached.data;

  const responseHosts = new Set();
  const found = new Map();

  try {
    const res = await http.get(pageUrl);
    const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) || pageUrl;
    try { responseHosts.add(new URL(finalUrl).hostname); } catch (_) {}

    const html = String(res.data || '');
    const $ = cheerio.load(html);
    const pageTitle = ($('h1, .entry-title, .post-title, title').first().text() || '').replace(/\s+/g, ' ').trim();

    const blocks = $('p, div, tr, li, .download-box, .links, .entry-content > *').toArray();
    const candidates = [];

    for (const el of blocks) {
      const $el = $(el);
      const anchors = $el.find('a[href]');
      if (!anchors.length) continue;
      const blockText = $el.text().replace(/\s+/g, ' ').trim();
      const releaseMeta = parseReleaseMeta(`${pageTitle} ${blockText}`);

      anchors.each((_, a) => {
        const href = absoluteUrl(finalUrl, $(a).attr('href'));
        if (!href || SOCIAL_HOST_RE.test(href)) return;
        const label = $(a).text().replace(/\s+/g, ' ').trim();
        if (FILE_HOSTS.test(href) || VIDEO_EXT_RE.test(href) || /download|hubcloud|gdflix|vikingfile|gofile|pixeldrain|mirror|watch/i.test(`${href} ${label}`)) {
          candidates.push({
            href,
            meta: {
              mirrorLabel: label.slice(0, 40),
              quality: releaseMeta.quality,
              size: releaseMeta.size,
              sizeBytes: releaseMeta.sizeBytes,
              releaseTitle: pageTitle || blockText.slice(0, 90),
              releaseMeta,
            },
          });
        }
      });
    }

    const seenHref = new Set();
    const uniqueCandidates = candidates.filter((c) => {
      if (seenHref.has(c.href)) return false;
      seenHref.add(c.href);
      return true;
    });

    for (const cand of uniqueCandidates.slice(0, 12)) {
      await resolveDownload(cand.href, found, responseHosts, cand.meta);
    }
  } catch (_) {}

  const streams = [...found.values()].map((item) => ({
    ...item,
    sourceSite: site.name,
  }));

  const data = { streams, responseHosts: [...responseHosts] };
  _streamCache.set(cacheKey, { t: Date.now(), data });
  return data;
}

module.exports = {
  searchSite,
  extractStreams,
  closeBrowser,
  clearCache,
  http,
};
