'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const resolver = require('./resolver');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const http = axios.create({
  timeout: 20000,
  maxRedirects: 10,
  validateStatus: (s) => s >= 200 && s < 400,
  headers: {
    'User-Agent': USER_AGENT,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'DNT': '1',
    'Connection': 'keep-alive',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Cache-Control': 'max-age=0',
  },
});

const VIDEO_EXT_RE = /\.(m3u8|mp4|mkv|webm|m4v|mov|mpd)(\?|#|$)/i;
const BLOCKED_URL_RE =
  /(?:^|\.|\/)(?:t\.me|telegram\.me|telegram\.dog|whatsapp\.com|api\.whatsapp\.com|chat\.whatsapp\.com|facebook\.com|fb\.com|twitter\.com|x\.com|instagram\.com|youtube\.com|youtu\.be|reddit\.com|discord\.gg|pinterest\.com|wa\.me)(?:\/|$|\?)|^(?:tg|whatsapp|intent|mailto|javascript):/i;
const BAD_POSTER_RE = /(logo|icon|favicon|sprite|avatar|placeholder|blank|spacer|popcorn|banner[-_]?ad|\.svg(\?|$))/i;
const JUNK_TITLE_RE = /^(download|watch|stream|get link|mirror|links?|click here|next|prev|page \d+|untitled)$/i;

const FILE_HOSTS =
  /hubcloud\.(one|cx|ink|dad|mov|xyz|club|day|fans)|gdflix|vikingfile|dotflix|gofile|drive\.google|drive\.usercontent|drive\.googleusercontent|pixeldrain|streamtape|dood|filemoon|mega\.nz|mediafire|1fichier|streamlare|mp4upload|instadl|gamerxyt\.com|workers\.dev|r2\.dev/i;

const _searchCache = new Map();
const _streamCache = new Map();
const SEARCH_TTL = 5 * 60 * 1000;
const STREAM_TTL = 12 * 60 * 1000;

function clearCache() {
  _searchCache.clear();
  _streamCache.clear();
}

function isBlockedUrl(u) {
  if (!u || typeof u !== 'string') return true;
  return BLOCKED_URL_RE.test(u.trim());
}

function absoluteUrl(base, href) {
  if (!href) return null;
  const trimmed = String(href).trim();
  if (!trimmed || isBlockedUrl(trimmed) || trimmed === '#') return null;
  try {
    const abs = new URL(trimmed, base).toString();
    return isBlockedUrl(abs) ? null : abs;
  } catch (_) {
    return null;
  }
}

function parseHost(u) {
  try {
    return new URL(u).hostname.replace(/^www\./i, '');
  } catch (_) {
    return '';
  }
}

function titleFromSlug(pageUrl) {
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

function cleanTitle(rawTitle, pageUrl = '') {
  const cleaned = String(rawTitle || '')
    .replace(/\s+/g, ' ')
    .replace(/^(?:download|watch\s+online|stream)\s*[-–:|]?\s*/i, '')
    .replace(/\s*[-|–]\s*(MalluMV|DVDPlay|MalluMv).*$/i, '')
    .trim();
  if (!cleaned || cleaned.length < 2 || JUNK_TITLE_RE.test(cleaned)) {
    return pageUrl ? titleFromSlug(pageUrl) : 'Stream';
  }
  return cleaned;
}

async function fetchHtmlWithFallback(url, { renderJs = false } = {}) {
  if (!url || isBlockedUrl(url)) return { html: '', finalUrl: url };

  try {
    const res = await http.get(url);
    const html = String(res.data || '');
    const finalUrl =
      (res.request && res.request.res && res.request.res.responseUrl) || url;
    if (
      !isBlockedUrl(finalUrl) &&
      html.length > 800 &&
      !/cf-browser-verification|just a moment|checking your browser/i.test(html)
    ) {
      return { html, finalUrl };
    }
  } catch (_) {}

  const browserlessToken = process.env.BROWSERLESS_TOKEN;
  if (browserlessToken) {
    try {
      const base = (process.env.BROWSERLESS_URL || 'https://chrome.browserless.io').replace(
        /\/+$/,
        ''
      );
      const r = await axios.post(
        `${base}/content?token=${encodeURIComponent(browserlessToken)}`,
        { url, gotoOptions: { waitUntil: 'networkidle2', timeout: 20000 } },
        { timeout: 25000 }
      );
      const html = String(r.data || '');
      if (html) return { html, finalUrl: url };
    } catch (_) {}
  }

  const beeKey = process.env.SCRAPINGBEE_API_KEY;
  if (beeKey) {
    try {
      const r = await axios.get('https://app.scrapingbee.com/api/v1/', {
        params: {
          api_key: beeKey,
          url,
          render_js: renderJs ? 'true' : 'false',
        },
        timeout: 25000,
      });
      const html = String(r.data || '');
      if (html) return { html, finalUrl: url };
    } catch (_) {}
  }

  return { html: '', finalUrl: url };
}

function extractPosterFromEl($, el, baseUrl) {
  const $el = $(el);
  const candidates = [];

  const pushCandidate = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    let u = raw.trim();
    if (u.includes(',')) u = u.split(',')[0].trim().split(/\s+/)[0];
    const bgMatch = u.match(/url\(["']?([^"')]+)["']?\)/i);
    if (bgMatch) u = bgMatch[1];
    if (!u || u.startsWith('data:')) return;
    const abs = absoluteUrl(baseUrl, u);
    if (!abs || BAD_POSTER_RE.test(abs)) return;
    candidates.push(abs);
  };

  $el.find('img').each((_, img) => {
    const $img = $(img);
    for (const attr of [
      'data-src',
      'data-lazy-src',
      'data-original',
      'data-srcset',
      'srcset',
      'src',
    ]) {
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

  const sourceTag = /TRUE\s*WEB-?DL/i.test(text)
    ? 'TRUE WEB-DL'
    : /WEB-?DL/i.test(text)
    ? 'WEB-DL'
    : /WEBRip/i.test(text)
    ? 'WEBRip'
    : /HQ\s*HDRip/i.test(text)
    ? 'HQ HDRip'
    : /HDRip/i.test(text)
    ? 'HDRip'
    : /BluRay|BD-?Rip|BR-?Rip/i.test(text)
    ? 'BluRay'
    : '';

  const hdrTag = /DOLBY\s*VISION|\bDV\b/i.test(text)
    ? 'DV'
    : /HDR10\+?/i.test(text)
    ? 'HDR10'
    : /4K\s*SDR|\bSDR\b/i.test(text)
    ? 'SDR'
    : '';

  const codecTag = /HEVC|x265/i.test(text)
    ? 'HEVC'
    : /AV1/i.test(text)
    ? 'AV1'
    : /AVC|x264/i.test(text)
    ? 'AVC'
    : '';

  const cbfcMatch = text.match(/\bCBFC\s*(?:[-–:]\s*)?(U\/?A\d*\+?|A|U)\b/i);
  const cbfc = cbfcMatch ? `CBFC ${cbfcMatch[1].toUpperCase()}` : '';

  const audioParts = [];
  if (/DD\+\s*5\.1|DD\+5\.1/i.test(text)) audioParts.push('DD+ 5.1');
  if (/DD\s*5\.1|TrueHD\s*5\.1/i.test(text)) audioParts.push('DD 5.1');
  if (/ATMOS/i.test(text)) audioParts.push('ATMOS');
  if (/AAC\s*2\.0|\bAAC\b/i.test(text)) audioParts.push('AAC');
  const audioTag = audioParts.join(' + ');

  const langBracket = (text.match(/\[([^\]]+)\]/) || [])[1] || '';
  const langs = langBracket
    ? langBracket.replace(/\s*\+\s*/g, ' / ').trim()
    : /malayalam/i.test(text)
    ? 'Malayalam'
    : /tamil/i.test(text)
    ? 'Tamil'
    : /hindi/i.test(text)
    ? 'Hindi'
    : '';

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
  const cacheKey = `${site.id}|${baseUrl}|${String(query).toLowerCase()}`;
  const cached = _searchCache.get(cacheKey);
  if (cached && Date.now() - cached.t < SEARCH_TTL) return cached.items;

  const candidateUrls = [];
 if (query) {
  const paths = site.searchPaths || ['/?s={q}'];
  // Try original query
  for (const pat of paths) {
    candidateUrls.push(absoluteUrl(baseUrl, pat.replace('{q}', encodeURIComponent(query))));
  }
  // Fallback: try without spaces (e.g., "raygunn" instead of "ray gunn")
  const noSpaceQuery = query.replace(/\s+/g, '');
  if (noSpaceQuery !== query) {
    for (const pat of paths) {
      candidateUrls.push(absoluteUrl(baseUrl, pat.replace('{q}', encodeURIComponent(noSpaceQuery))));
    }
  }
}

  const items = [];
  const seenUrls = new Set();

  for (const target of candidateUrls.filter(Boolean)) {
    try {
      const { html } = await fetchHtmlWithFallback(target, { renderJs: false });
      if (!html) continue;
      const $ = cheerio.load(String(html || ''));

      // MalluMV style: /movie/1234/Title.xhtml
      $('a[href*="/movie/"]').each((_, el) => {
        const href = $(el).attr('href') || '';
        const pageUrl = absoluteUrl(target, href);
        if (!pageUrl || seenUrls.has(pageUrl)) return;
        if (!/\/movie\/\d+\//i.test(pageUrl)) return;
        const title = cleanTitle($(el).text() || $(el).attr('title') || '', pageUrl);
        const poster = extractPosterFromEl($, el.parent || el, target);
        seenUrls.add(pageUrl);
        items.push({ title, pageUrl, poster });
      });

      // DVDPlay style: /page-2699--Title/
      $('a[href*="/page-"]').each((_, el) => {
        const href = $(el).attr('href') || '';
        const pageUrl = absoluteUrl(target, href);
        if (!pageUrl || seenUrls.has(pageUrl)) return;
        if (!/\/page-\d+/i.test(pageUrl)) return;
        const title = cleanTitle($(el).text() || $(el).attr('title') || '', pageUrl);
        const poster = extractPosterFromEl($, el.parent || el, target);
        seenUrls.add(pageUrl);
        items.push({ title, pageUrl, poster });
      });

      // Generic cards
      if (items.length < 5) {
        const cards = $(
          'article, .post, .item, .movie-item, .result-item, .entry, .thumb, .search-result-item'
        ).toArray();
        for (const el of cards) {
          const $el = $(el);
          let anchor = $el.is('a')
            ? $el
            : $el.find('h1 a, h2 a, h3 a, .entry-title a, .post-title a, .title a, a[href]').first();
          if (!anchor.length) continue;
          const pageUrl = absoluteUrl(target, anchor.attr('href'));
          if (!pageUrl || seenUrls.has(pageUrl)) continue;
       if (/(wp-login|telegram|dmca|privacy|contact|author|trackback)/i.test(
  new URL(pageUrl).pathname
))
  continue;
          const headingText =
            $el.find('h1, h2, h3, .entry-title, .post-title, .movie-title, .title').first().text() ||
            anchor.attr('title') ||
            anchor.text() ||
            '';
          const title = cleanTitle(headingText, pageUrl);
          const poster = extractPosterFromEl($, el, target);
          seenUrls.add(pageUrl);
          items.push({ title, pageUrl, poster });
          if (items.length >= 60) break;
        }
      }

      if (items.length >= 12) break;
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
    if (!abs) continue;
    if (
      VIDEO_EXT_RE.test(abs) ||
      /workers\.dev|googleusercontent\.com|pixeldrain\.(dev|com)\/api\/file|pixeldrain\.(dev|com)\/u\//i.test(
        abs
      )
    ) {
      out.add(abs);
    }
  }
  return [...out];
}

function addDirect(found, url, meta = {}) {
  if (isBlockedUrl(url)) return;
  // Normalize pixeldrain download links
  if (/pixeldrain\.(dev|com)\/u\/([a-zA-Z0-9]+)/i.test(url)) {
    const id = url.match(/pixeldrain\.(dev|com)\/u\/([a-zA-Z0-9]+)/i)[2];
    url = `https://pixeldrain.dev/api/file/${id}?download`;
  }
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
  if (isBlockedUrl(externalUrl)) return;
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

async function resolveViaBrowserless(url, found, responseHosts, meta = {}) {
  const token = process.env.BROWSERLESS_TOKEN;
  if (!token || isBlockedUrl(url)) return;
  try {
    const base = (process.env.BROWSERLESS_URL || 'https://chrome.browserless.io').replace(
      /\/+$/,
      ''
    );
    const r = await axios.post(
      `${base}/content?token=${encodeURIComponent(token)}`,
      { url, gotoOptions: { waitUntil: 'networkidle2', timeout: 20000 } },
      { timeout: 25000 }
    );
    const html = String(r.data || '');
    try {
      responseHosts.add(new URL(url).hostname);
    } catch (_) {}
    for (const u of collectMediaUrlsFromText(html, url))
      addDirect(found, u, { ...meta, host: parseHost(u) });
  } catch (_) {}
}

async function resolveHubCloud(url, found, responseHosts, meta = {}) {
  try {
    const { html, finalUrl } = await fetchHtmlWithFallback(url, { renderJs: false });
    if (isBlockedUrl(finalUrl)) return;
    try {
      responseHosts.add(new URL(finalUrl).hostname);
    } catch (_) {}

    if (VIDEO_EXT_RE.test(finalUrl)) {
      addDirect(found, finalUrl, { ...meta, host: parseHost(finalUrl) });
      return;
    }

    // Direct pixeldrain / api links in page
    for (const u of collectMediaUrlsFromText(html, finalUrl)) {
      addDirect(found, u, { ...meta, host: parseHost(u) });
    }

    // gamerxyt intermediate
    const $ = cheerio.load(html);
    const nextLinks = [];
    $('a[href], iframe[src]').each((_, el) => {
      const href = $(el).attr('href') || $(el).attr('src') || '';
      if (/gamerxyt\.com|pixeldrain|hubcloud\.(day|club)|workers\.dev|\/api\/file/i.test(href)) {
        const abs = absoluteUrl(finalUrl, href);
        if (abs) nextLinks.push(abs);
      }
    });

    // Also pull from raw text for gamerxyt
    const gamerMatches = html.match(/https?:\/\/gamerxyt\.com\/[^\s"'<>]+/gi) || [];
    for (const gm of gamerMatches) nextLinks.push(gm);

    for (const next of [...new Set(nextLinks)].slice(0, 8)) {
      if (VIDEO_EXT_RE.test(next) || /pixeldrain.*\/api\/file/i.test(next)) {
        addDirect(found, next, { ...meta, host: parseHost(next) });
        continue;
      }
      try {
        const { html: h2, finalUrl: f2 } = await fetchHtmlWithFallback(next, { renderJs: false });
        if (isBlockedUrl(f2)) continue;
        try {
          responseHosts.add(new URL(f2).hostname);
        } catch (_) {}
        if (VIDEO_EXT_RE.test(f2)) addDirect(found, f2, { ...meta, host: parseHost(f2) });
        for (const u of collectMediaUrlsFromText(h2, f2)) {
          addDirect(found, u, { ...meta, host: parseHost(u) });
        }
        // pixeldrain u/ links
        const pd = h2.match(/https?:\/\/pixeldrain\.(dev|com)\/(?:u|api\/file)\/[a-zA-Z0-9]+[^\s"'<>]*/gi) || [];
        for (const p of pd) addDirect(found, p, { ...meta, host: parseHost(p) });
      } catch (_) {}
    }
  } catch (_) {}

  if (![...found.values()].some((x) => x.url)) {
    await resolveViaBrowserless(url, found, responseHosts, meta);
  }
}

async function resolveGdflix(url, found, responseHosts, meta = {}, depth = 0) {
  if (depth > 2) return;
  try {
    const { html, finalUrl } = await fetchHtmlWithFallback(url, { renderJs: false });
    if (isBlockedUrl(finalUrl)) return;
    try {
      responseHosts.add(new URL(finalUrl).hostname);
    } catch (_) {}

    if (VIDEO_EXT_RE.test(finalUrl)) {
      addDirect(found, finalUrl, { ...meta, host: parseHost(finalUrl) });
      return;
    }
    if (/hubcloud\./i.test(finalUrl)) {
      await resolveHubCloud(finalUrl, found, responseHosts, meta);
      return;
    }

    for (const u of collectMediaUrlsFromText(html, finalUrl))
      addDirect(found, u, { ...meta, host: parseHost(u) });

    const $ = cheerio.load(html);
    const candidates = [];
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const text = $(el).text() || '';
      if (
        /hubcloud|gofile|pixeldrain|workers\.dev|drive\.google|instant|direct|download/i.test(
          `${href} ${text}`
        )
      ) {
        const abs = absoluteUrl(finalUrl, href);
        if (abs) candidates.push(abs);
      }
    });

    for (const cand of candidates.slice(0, 6)) {
      if (/hubcloud\./i.test(cand)) await resolveHubCloud(cand, found, responseHosts, meta);
      else if (VIDEO_EXT_RE.test(cand)) addDirect(found, cand, { ...meta, host: parseHost(cand) });
    }
  } catch (_) {}

  if (![...found.values()].some((x) => x.url)) {
    await resolveViaBrowserless(url, found, responseHosts, meta);
  }
}

async function resolveDownload(url, found, responseHosts, meta = {}) {
  if (isBlockedUrl(url)) return;
  try {
    responseHosts.add(new URL(url).hostname);
  } catch (_) {}

  const beforeDirect = [...found.values()].filter((x) => x.url).length;

  if (/hubcloud\.(one|cx|ink|dad|mov|xyz|club|day|fans)/i.test(url) || /gamerxyt\.com/i.test(url)) {
    await resolveHubCloud(url, found, responseHosts, meta);
  } else if (/gdflix/i.test(url)) {
    await resolveGdflix(url, found, responseHosts, meta);
  } else if (VIDEO_EXT_RE.test(url) || /pixeldrain.*\/api\/file/i.test(url)) {
    addDirect(found, url, { ...meta, host: parseHost(url) });
  } else if (/pixeldrain\.(dev|com)\/u\//i.test(url)) {
    addDirect(found, url, { ...meta, host: parseHost(url) });
  } else {
    try {
      const { html, finalUrl } = await fetchHtmlWithFallback(url, { renderJs: false });
      if (!isBlockedUrl(finalUrl)) {
        try {
          responseHosts.add(new URL(finalUrl).hostname);
        } catch (_) {}
        if (VIDEO_EXT_RE.test(finalUrl))
          addDirect(found, finalUrl, { ...meta, host: parseHost(finalUrl) });
        for (const u of collectMediaUrlsFromText(html, finalUrl))
          addDirect(found, u, { ...meta, host: parseHost(u) });
        // Follow hubcloud links found on page
        const $ = cheerio.load(html);
        const hc = [];
        $('a[href]').each((_, el) => {
          const href = $(el).attr('href') || '';
          if (/hubcloud\./i.test(href) || /pixeldrain/i.test(href)) {
            const abs = absoluteUrl(finalUrl, href);
            if (abs) hc.push(abs);
          }
        });
        for (const h of hc.slice(0, 4)) {
          if (/hubcloud\./i.test(h)) await resolveHubCloud(h, found, responseHosts, meta);
          else addDirect(found, h, { ...meta, host: parseHost(h) });
        }
      }
    } catch (_) {}
  }

  const afterDirect = [...found.values()].filter((x) => x.url).length;
  if (afterDirect === beforeDirect) addExternal(found, url, meta);
}

async function extractStreams(pageUrl, site) {
  const cacheKey = `${site.id}|${pageUrl}`;
  const cached = _streamCache.get(cacheKey);
  if (cached && Date.now() - cached.t < STREAM_TTL) return cached.data;

  const responseHosts = new Set();
  const found = new Map();

  try {
    const { html, finalUrl } = await fetchHtmlWithFallback(pageUrl, { renderJs: false });
    try {
      responseHosts.add(new URL(finalUrl).hostname);
    } catch (_) {}

    const $ = cheerio.load(String(html || ''));
    const pageTitle = cleanTitle(
      $('h1, .entry-title, .post-title, title, .mainTitle')
        .first()
        .text()
        .replace(/\s*[-|–]\s*(MalluMV|DVDPlay|MalluMv).*$/i, ''),
      finalUrl
    );

    const secondaryPages = [];
    const candidates = [];

    // MalluMV internal release pages: /internal/ID/movieID/Title.xhtml
    $('a[href*="/internal/"]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const abs = absoluteUrl(finalUrl, href);
      if (!abs) return;
      const label = ($(el).text() || $(el).attr('title') || '').replace(/\s+/g, ' ').trim();
      const releaseMeta = parseReleaseMeta(`${pageTitle} ${label}`);
      secondaryPages.push({
        href: abs,
        meta: {
          mirrorLabel: (label || parseHost(abs)).slice(0, 60),
          quality: releaseMeta.quality,
          size: releaseMeta.size,
          sizeBytes: releaseMeta.sizeBytes,
          releaseTitle: pageTitle,
          releaseMeta,
        },
      });
    });

    // Generic links
    $('a[href], button[data-href], button[data-url], iframe[src], source[src], video[src]').each(
      (_, el) => {
        const $el = $(el);
        const rawHref =
          $el.attr('href') ||
          $el.attr('data-href') ||
          $el.attr('data-url') ||
          $el.attr('src') ||
          '';
        const abs = absoluteUrl(finalUrl, rawHref);
        if (!abs) return;

        const parentText = $el
          .closest('p, div, tr, li, section, article')
          .text()
          .replace(/\s+/g, ' ')
          .trim();
        const label = ($el.attr('title') || $el.text() || '').replace(/\s+/g, ' ').trim();
        const releaseMeta = parseReleaseMeta(`${pageTitle} ${label} ${parentText.slice(0, 240)}`);

        const meta = {
          mirrorLabel: (label || parseHost(abs)).slice(0, 60),
          quality: releaseMeta.quality,
          size: releaseMeta.size,
          sizeBytes: releaseMeta.sizeBytes,
          releaseTitle: pageTitle,
          releaseMeta,
        };

        if (FILE_HOSTS.test(abs) || VIDEO_EXT_RE.test(abs)) {
          candidates.push({ href: abs, meta });
        } else if (
          /\/(download|links?|get-?link|mirror|file|watch|internal)\b/i.test(abs) &&
          !/\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(abs)
        ) {
          secondaryPages.push({ href: abs, meta });
        }
      }
    );

    // Follow secondary / internal pages (critical for MalluMV)
    for (const sec of secondaryPages.slice(0, 10)) {
      try {
        const { html: h2, finalUrl: f2 } = await fetchHtmlWithFallback(sec.href, {
          renderJs: false,
        });
        if (isBlockedUrl(f2)) continue;
        try {
          responseHosts.add(new URL(f2).hostname);
        } catch (_) {}

        // Direct hubcloud / pixeldrain on internal page
        const $$ = cheerio.load(String(h2 || ''));
        $$('a[href], iframe[src]').each((_, el) => {
          const href = $$(el).attr('href') || $$(el).attr('src') || '';
          const abs = absoluteUrl(f2, href);
          if (!abs) return;
          if (
            FILE_HOSTS.test(abs) ||
            VIDEO_EXT_RE.test(abs) ||
            /download|mirror|cloud|drive|gofile|pixeldrain|hubcloud/i.test(abs)
          ) {
            candidates.push({ href: abs, meta: sec.meta });
          }
        });
        for (const u of collectMediaUrlsFromText(h2, f2)) {
          candidates.push({ href: u, meta: sec.meta });
        }
      } catch (_) {}
    }

    for (const u of collectMediaUrlsFromText(html, finalUrl)) {
      const releaseMeta = parseReleaseMeta(pageTitle);
      candidates.push({
        href: u,
        meta: {
          mirrorLabel: parseHost(u),
          quality: releaseMeta.quality,
          size: releaseMeta.size,
          sizeBytes: releaseMeta.sizeBytes,
          releaseTitle: pageTitle,
          releaseMeta,
        },
      });
    }

    const seenHref = new Set();
    const uniqueCandidates = candidates.filter((c) => {
      if (seenHref.has(c.href)) return false;
      seenHref.add(c.href);
      return true;
    });

    for (const cand of uniqueCandidates.slice(0, 18)) {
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
  clearCache,
  cleanTitle,
  isBlockedUrl,
  fetchHtmlWithFallback,
  http,
};
