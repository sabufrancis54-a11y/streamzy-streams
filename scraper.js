// scraper.js
'use strict';

const https = require('https');
const axios = require('axios');
const cheerio = require('cheerio');
const resolver = require('./resolver');
const SearchEngine = require('./search-engine');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const HTTP_TIMEOUT_MS = Number(process.env.SCRAPER_TIMEOUT_MS) || 10000;
const SECONDARY_PAGE_CAP = Number(process.env.SECONDARY_PAGE_CAP) || 48;
const CANDIDATE_CAP = Number(process.env.CANDIDATE_CAP) || 90;
const MAX_SEARCH_RENDERER_CALLS = Math.max(0, Number(process.env.MAX_SEARCH_RENDERER_CALLS) || 3);
const SITEMAP_CACHE_TTL_MS = Number(process.env.SITEMAP_CACHE_TTL_MS) || 15 * 60 * 1000;
const DEFAULT_SEARCH_BUDGET_MS = Math.max(8000, Number(process.env.SEARCH_BUDGET_MS) || 22000);

const secureHttpsAgent = new https.Agent({ rejectUnauthorized: true });

const http = axios.create({
  timeout: HTTP_TIMEOUT_MS,
  maxRedirects: 8,
  validateStatus: (s) => s >= 200 && s < 400,
  headers: {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,ml;q=0.8',
  },
});

const VIDEO_EXT_RE = /\.(m3u8|mp4|mkv|webm|m4v|mov|mpd|avi)(\?|#|$)/i;
const ARCHIVE_EXT_RE = /\.(rar|zip|7z|tar|gz|iso|exe|apk)(\?|#|$)/i;
const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|avif|bmp|ico|svg)(\?|#|$)/i;
const IMAGE_PROXY_RE =
  /blogger_img_proxy|googleusercontent\.com\/.*(?:=w\d+|=h\d+|=s\d+|-p-k-no-nu)|\/_?img\b|\/thumb(?:nail)?s?\b|[?&](?:w|h|sz|crop)=/i;

const BLOCKED_URL_RE =
  /(?:^|\.|\/)(?:t\.me|telegram\.me|telegram\.dog|whatsapp\.com|api\.whatsapp\.com|chat\.whatsapp\.com|facebook\.com|fb\.com|twitter\.com|x\.com|instagram\.com|youtube\.com|youtu\.be|reddit\.com|discord\.gg|pinterest\.com|wa\.me|filesgram\.xyz)(?:\/|$|\?)|^https?:\/\/(?:www\.)?google\.[a-z.]+\/?(?:\?.*)?$|^(?:tg|whatsapp|intent|mailto|javascript):/i;
const BAD_POSTER_RE = /(logo|icon|favicon|sprite|avatar|placeholder|blank|spacer|popcorn|banner[-_]?ad|\.svg(\?|$))/i;
const JUNK_TITLE_RE = /^(download|watch|stream|get link|mirror|links?|click here|next|prev|page \d+|untitled|movies?nation(?:\.mom|\.top)?|pikahd(?:\.co)?|katmoviehd)$/i;

const FILE_HOSTS =
  /hubcloud\.(one|cx|ink|dad|mov|xyz|club|day|fans)|(?:[a-z0-9-]+\.)?gdflix\.(io|dev|dad|vip)|new12\.gdflix\.io|gdlink\.(?:dev|io|pro|xyz)|appdrive\.(?:info|pro|org|pw)|vikingfile|dotflix|gofile|drive\.google|drive\.usercontent|drive\.googleusercontent|pixeldrain|streamtape|dood|filemoon|mega\.nz|mediafire|1fichier|streamlare|mp4upload|instadl|gamerxyt\.com|workers\.dev|r2\.dev|kmhd\.net|(?:get|links)\.kmhd\.(?:eu|me|net)/i;

const ANIME_MIRROR_HOSTS_RE =
  /workers\.dev|r2\.dev|pixeldrain|gofile|vikingfile|mega\.nz|mediafire|mp4upload|streamtape|dood|filemoon|hubcloud|gdflix|animix|gogo|zoro|aniwatch|nyaa|send\.cm|terabox|streamwish|filelions|embed|player/i;

const SHORTENER_PATH_RE =
  /\/(?:go|out|redirect|r|l|link|links|get|dl|download|bypass|short|safe|watch|mirror|unlock|s)\b|[?&](?:url|u|link|go|to|redirect|r|target)=/i;

const DEAD_STUB_RE =
  /(?:file\s*(?:not\s*found|removed|deleted|expired)|404\s*not\s*found|page\s*not\s*found|login\s*required|sign\s*in|captcha|ddos-guard|access\s*denied)/i;

const STOP_QUERY_TOKENS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'in', 'on', 'to', 'for', 'with',
  'dual', 'audio', 'org', 'hindi', 'tamil', 'malayalam', 'telugu', 'kannada', 'english',
  'web', 'dl', 'webdl', 'webrip', 'hdrip', 'bluray', 'bdrip', 'brrip', 'dvdrip',
  '4k', '2160p', '1080p', '720p', '480p', 'hevc', 'x265', 'x264', 'esub', 'movie',
]);

const _searchCache = new Map();
const _streamCache = new Map();
const _sitemapCache = new Map();
const SEARCH_TTL = 5 * 60 * 1000;
const SEARCH_EMPTY_TTL = 15 * 1000;
const STREAM_TTL = 12 * 60 * 1000;
const STREAM_EMPTY_TTL = 20 * 1000;

function clearCache() {
  _searchCache.clear();
  _streamCache.clear();
  _sitemapCache.clear();
}

function decodeHtmlEntities(str) {
  let out = String(str || '');
  const named = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    ndash: '–', mdash: '—', hellip: '…', raquo: '»', laquo: '«',
  };
  for (let i = 0; i < 3; i += 1) {
    const next = out
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n) || 32))
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16) || 32))
      .replace(/&([a-z]+);/gi, (m, k) => named[k.toLowerCase()] ?? m);
    if (next === out) break;
    out = next;
  }
  return out;
}

function isBlockedUrl(u) {
  if (!u || typeof u !== 'string') return true;
  const t = u.trim();
  return BLOCKED_URL_RE.test(t) || /\/sliderr?\//i.test(t);
}

function isImageOrProxyUrl(u) {
  if (!u || typeof u !== 'string') return true;
  const trimmed = u.trim();
  if (IMAGE_EXT_RE.test(trimmed) || IMAGE_PROXY_RE.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isMediaHost =
      VIDEO_EXT_RE.test(parsed.pathname) ||
      /pixeldrain\.(dev|com)\/api\/file|workers\.dev|r2\.dev/i.test(trimmed);
    if ((host === 'lh3.googleusercontent.com' || host.endsWith('.googleusercontent.com')) && !isMediaHost) {
      return true;
    }
  } catch (_) {
    return true;
  }
  return false;
}

function isBareHubUrl(u) {
  try {
    const parsed = new URL(u);
    const path = parsed.pathname.replace(/\/+$/, '');
    return !path && !parsed.search;
  } catch (_) {
    return true;
  }
}

function safeDecode(str) {
  try { return decodeHtmlEntities(decodeURIComponent(String(str || ''))); }
  catch (_) { return decodeHtmlEntities(String(str || '')); }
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

function unwrapRedirectTarget(absUrl) {
  try {
    const u = new URL(absUrl);
    for (const key of ['url', 'u', 'link', 'go', 'to', 'redirect', 'r', 'target']) {
      const val = u.searchParams.get(key);
      if (val && /^https?:\/\//i.test(val) && !isBlockedUrl(val)) return val;
    }
  } catch (_) {}
  return absUrl;
}

function parseHost(u) {
  try { return new URL(u).hostname.replace(/^www\./i, ''); }
  catch (_) { return ''; }
}

function titleFromSlug(pageUrl) {
  try {
    const seg = new URL(pageUrl).pathname.split('/').filter(Boolean).pop() || '';
    return (
      safeDecode(seg)
        .replace(/^\d+-download-/, '')
        .replace(/\.(html?|xhtml|php|aspx?)$/i, '')
        .replace(/[-_]+/g, ' ')
        .replace(/\b[a-z]/g, (c) => c.toUpperCase())
        .replace(/\s+/g, ' ')
        .trim() || 'Untitled'
    );
  } catch (_) {
    return 'Untitled';
  }
}

function cleanTitle(rawTitle, pageUrl = '') {
  const decoded = safeDecode(rawTitle);
  const cleaned = decoded
    .replace(/\s+/g, ' ')
    .replace(/^(?:download|watch\s+online|stream)\s*[-–—:|]?\s*/i, '')
    .replace(/\s*[-|–—]\s*(MalluMV|DVDPlay|MovieNation|MoviesNation|PikaHD|KatMovieHD).*$/i, '')
    .trim();
  if (!cleaned || cleaned.length < 2 || JUNK_TITLE_RE.test(cleaned)) {
    return pageUrl ? titleFromSlug(pageUrl) : 'Stream';
  }
  return cleaned;
}

function normalizeAnimeQuery(query) {
  const raw = String(query || '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/\b(?:s\d{1,2}e\d{1,3}|s\d{1,2}|season\s*\d{1,2}|ep\.?\s*\d{1,3}|episode\s*\d{1,3}|batch|mkv|hindi|english|tamil|malayalam|telugu|dubbed|subbed|dual\s*audio|multi\s*audio|web-?dl|bluray|hevc|x265|x264|4k|1080p|720p|480p)\b/gi, ' ')
    .replace(/[^a-z0-9]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || raw;
}

function isSvelteKitLoadingShell(html) {
  const raw = String(html || '');
  if (!raw) return false;
  const hasPlaceholder = /placehold\.co\/400/i.test(raw);
  const hasLoadingH1 = /<h1[^>]*>\s*loading\.{0,3}\s*<\/h1>/i.test(raw);
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const titleText = (titleMatch ? titleMatch[1] : '').replace(/\s+/g, ' ').trim();
  const isGenericTitle = !titleText || /^(?:home|loading\.{0,3}|404|not found)$/i.test(titleText);
  return (hasLoadingH1 && isGenericTitle) || (hasPlaceholder && isGenericTitle);
}

function extractJsonLdMetadata(html, pageUrl) {
  const out = { title: '', poster: '', description: '', urls: [] };
  const raw = String(html || '');

  const metaTitle =
    (raw.match(/<meta[^>]+(?:property=["']og:title["']|name=["']twitter:title["'])[^>]+content=["']([^"']+)["']/i) || [])[1] || '';
  const metaDesc =
    (raw.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';
  if (metaDesc) out.description = decodeHtmlEntities(metaDesc).replace(/\s+/g, ' ').trim();
  if (metaTitle && !/^(?:home|loading\.{0,3}|title|movies?nation(?:\.mom|\.top)?|pikahd)$/i.test(metaTitle.trim())) {
    out.title = cleanTitle(metaTitle, pageUrl);
  }

  const matches = raw.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const block of matches) {
    const body = block.replace(/^<script[^>]*>|<\/script>$/gi, '').trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body);
      const nodes = [];
      const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          for (const n of node) visit(n);
          return;
        }
        nodes.push(node);
        if (Array.isArray(node['@graph'])) visit(node['@graph']);
      };
      visit(parsed);
      for (const n of nodes) {
        const candTitle = n.headline || n.name || '';
        if (!out.title && typeof candTitle === 'string' && !/^(?:home|loading\.{0,3}|title|movies?nation(?:\.mom|\.top)?|pikahd)$/i.test(candTitle.trim())) {
          out.title = cleanTitle(candTitle, pageUrl);
        }
        const img = typeof n.image === 'string' ? n.image : n.image?.url || '';
        if (!out.poster && img && !/placehold\.co/i.test(img) && !BAD_POSTER_RE.test(img)) {
          out.poster = absoluteUrl(pageUrl, img) || '';
        }
        const candUrl = typeof n.url === 'string' ? n.url : '';
        if (candUrl) {
          const abs = absoluteUrl(pageUrl, candUrl);
          if (abs) out.urls.push(abs);
        }
      }
    } catch (_) {}
  }
  return out;
}

function unpackPackerJs(html) {
  const chunks = [String(html || '')];
  const re = /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([^']+)'\.split\('\|'\)/g;
  let m;
  let count = 0;
  while ((m = re.exec(html)) !== null && count < 6) {
    count += 1;
    let payload = m[1];
    const radix = Number(m[2]) || 36;
    const syms = m[4].split('|');
    for (let i = syms.length - 1; i >= 0; i -= 1) {
      if (!syms[i]) continue;
      const token = i.toString(radix);
      payload = payload.replace(new RegExp(`\\b${token}\\b`, 'g'), syms[i]);
    }
    chunks.push(payload);
  }
  return chunks.join('\n');
}

async function fetchHtmlWithFallback(url, { renderJs = false, allowRenderer = true, rejectSoftShell = false, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  if (!url || isBlockedUrl(url)) {
    return { html: '', finalUrl: url, reason: 'blocked-or-empty-url', rendererUsed: false, status: 0, contentType: '' };
  }

  let lastReason = 'request-failed';
  let lastStatus = 0;
  let lastContentType = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      let res;
      try {
        res = await http.get(url, { timeout: timeoutMs, maxContentLength: 5 * 1024 * 1024 });
      } catch (err) {
        const msg = String(err?.message || '');
        if (/unable to get local issuer certificate|self-signed certificate|certificate has expired/i.test(msg)) {
          // Keep certificate verification enabled. A broken origin certificate is
          // reported rather than silently trusting an unverified TLS connection.
          res = await http.get(url, { timeout: timeoutMs, httpsAgent: secureHttpsAgent, maxContentLength: 5 * 1024 * 1024 });
        } else {
          throw err;
        }
      }
      const rawHtml = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');
      const finalUrl = res.request?.res?.responseUrl || res.request?._redirectable?._currentUrl || url;
      const status = Number(res.status || 0);
      const contentType = String(res.headers?.['content-type'] || '').toLowerCase();
      lastStatus = status;
      lastContentType = contentType;
      const isCfError = /cf-browser-verification|just a moment|checking your browser|5xx-error-landing|cf-error-details|attention required/i.test(rawHtml);
      const isChallenge = isCfError || /captcha|verify you are human|access denied|automated requests/i.test(rawHtml.slice(0, 12000));
      const isErrorStatus = status < 200 || status >= 400;

      if (!isBlockedUrl(finalUrl) && rawHtml.length > 20 && !isChallenge && !isErrorStatus) {
        if (rejectSoftShell && isSvelteKitLoadingShell(rawHtml)) {
          lastReason = 'sveltekit-soft-shell';
        } else {
          return {
            html: unpackPackerJs(rawHtml), finalUrl, reason: 'ok', rendererUsed: false,
            status, contentType,
          };
        }
      } else {
        lastReason = isChallenge ? 'challenge-or-access-denied'
          : isErrorStatus ? `http-status-${status}`
          : `short-html-${rawHtml.length}`;
      }
    } catch (err) {
      lastStatus = Number(err?.response?.status || lastStatus || 0);
      lastContentType = String(err?.response?.headers?.['content-type'] || lastContentType || '').toLowerCase();
      lastReason = lastStatus ? `http-status-${lastStatus}` : (err.message || 'http-error');
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 200));
  }

  if (!allowRenderer) {
    return { html: '', finalUrl: url, reason: `${lastReason}-renderer-skipped`, rendererUsed: false, status: lastStatus, contentType: lastContentType };
  }

  const flaresolverrUrl = process.env.FLARESOLVERR_URL;
  if (flaresolverrUrl) {
    try {
      const endpoint = `${flaresolverrUrl.replace(/\/+$/, '')}/v1`;
      const r = await axios.post(endpoint, { cmd: 'request.get', url, maxTimeout: 25000 }, { timeout: 28000 });
      const html = String(r.data?.solution?.response || '');
      const finalUrl = r.data?.solution?.url || url;
      if (html && !/captcha|verify you are human|access denied/i.test(html.slice(0, 12000))) {
        return { html: unpackPackerJs(html), finalUrl, reason: 'flaresolverr-ok', rendererUsed: true, status: 200, contentType: 'text/html' };
      }
    } catch (err) { lastReason = `flaresolverr:${err.message || 'failed'}`; }
  }

  const browserlessToken = process.env.BROWSERLESS_TOKEN;
  if (browserlessToken) {
    try {
      const base = (process.env.BROWSERLESS_URL || 'https://chrome.browserless.io').replace(/\/+$/, '');
      const r = await axios.post(`${base}/content?token=${encodeURIComponent(browserlessToken)}`, {
        url, gotoOptions: { waitUntil: 'networkidle2', timeout: 18000 },
      }, { timeout: 20000 });
      const html = String(r.data || '');
      if (html && !/captcha|verify you are human|access denied/i.test(html.slice(0, 12000))) {
        return { html: unpackPackerJs(html), finalUrl: url, reason: 'browserless-ok', rendererUsed: true, status: 200, contentType: 'text/html' };
      }
    } catch (err) { lastReason = `browserless:${err.message || 'failed'}`; }
  }

  const beeKey = process.env.SCRAPINGBEE_API_KEY;
  if (beeKey) {
    try {
      const r = await axios.get('https://app.scrapingbee.com/api/v1/', {
        params: { api_key: beeKey, url, render_js: renderJs ? 'true' : 'false' }, timeout: 25000,
      });
      const html = String(r.data || '');
      if (html && !/captcha|verify you are human|access denied/i.test(html.slice(0, 12000))) {
        return { html: unpackPackerJs(html), finalUrl: url, reason: 'scrapingbee-ok', rendererUsed: true, status: 200, contentType: 'text/html' };
      }
    } catch (err) { lastReason = `scrapingbee:${err.message || 'failed'}`; }
  }

  return { html: '', finalUrl: url, reason: lastReason, rendererUsed: false, status: lastStatus, contentType: lastContentType };
}

function extractPosterFromEl($, el, baseUrl) {
  const $el = $(el);
  const candidates = [];
  const pushCandidate = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    let u = raw.trim();
    if (u.includes(',')) u = u.split(',')[0].trim().split(/\s+/)[0];
    const bgMatch = u.match(/background(?:-image)?\s*:\s*url\(["']?([^"')]+)["']?\)/i);
    if (bgMatch) u = bgMatch[1];
    if (!u || u.startsWith('data:') || (u.includes(':') && !/^https?:/i.test(u) && !u.startsWith('//'))) return;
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
  for (const attr of ['data-bg', 'data-background', 'style']) pushCandidate($el.attr(attr));
  $el.find('[style*="background"]').each((_, node) => pushCandidate($(node).attr('style')));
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
  if (/\b(?:4K|2160P|UHD)\b/i.test(t)) return '4K';
  if (/\b(?:1440P|2K)\b/i.test(t)) return '1440p';
  if (/\b(?:1080P|FHD)\b/i.test(t)) return '1080p';
  if (/\b720P\b/i.test(t)) return '720p';
  if (/\b480P\b/i.test(t)) return '480p';
  if (/\b360P\b/i.test(t)) return '360p';
  if (/\bHD\b/i.test(t)) return '720p';
  return 'AUTO';
}

function parseReleaseMeta(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  const quality = parseQuality(text);
  const sourceTag = /TRUE\s*WEB-?DL/i.test(text) ? 'TRUE WEB-DL'
    : /WEB-?DL/i.test(text) ? 'WEB-DL'
    : /WEBRip/i.test(text) ? 'WEBRip'
    : /HQ\s*HDRip/i.test(text) ? 'HQ HDRip'
    : /HDRip/i.test(text) ? 'HDRip'
    : /BluRay|BD-?Rip|BR-?Rip/i.test(text) ? 'BluRay' : '';
  const hdrTag = /DOLBY\s*VISION|\bDV\b/i.test(text) ? 'DV'
    : /HDR10\+?/i.test(text) ? 'HDR10'
    : /4K\s*SDR|\bSDR\b/i.test(text) ? 'SDR' : '';
  const codecTag = /HEVC|x265|H\.?265/i.test(text) ? 'HEVC'
    : /AV1/i.test(text) ? 'AV1'
    : /AVC|x264|H\.?264/i.test(text) ? 'AVC' : '';
  const cbfcMatch = text.match(/\bCBFC\s*(?:[-–—:]\s*)?(U\/?A\d*\+?|A|U)\b/i);
  const cbfc = cbfcMatch ? `CBFC ${cbfcMatch[1].toUpperCase()}` : '';
  const audioParts = [];
  if (/TrueHD\s*5\.1/i.test(text)) audioParts.push('TrueHD 5.1');
  else if (/DD\+\s*5\.1|DD\+5\.1|DDP\s*5\.1/i.test(text)) audioParts.push('DD+ 5.1');
  else if (/DD\s*5\.1|DD5\.1/i.test(text)) audioParts.push('DD 5.1');
  if (/ATMOS/i.test(text)) audioParts.push('ATMOS');
  if (/AAC\s*2\.0|\bAAC\b/i.test(text)) audioParts.push('AAC');
  const audioTag = audioParts.join(' + ');
  const langBracket = (text.match(/\[([^\]]+)\]/) || [])[1] || '';
  const langs = langBracket
    ? langBracket.replace(/\s*\+\s*/g, ' / ').trim()
    : /malayalam/i.test(text) ? 'Malayalam'
    : /tamil/i.test(text) ? 'Tamil'
    : /hindi/i.test(text) ? 'Hindi' : '';
  const multiLang = /MULTI\s*LANG/i.test(text) || (langs.includes('/') && langs.split('/').length >= 2);
  return {
    quality, sourceTag, hdrTag, codecTag, cbfc, audioTag, langs, multiLang,
    hasEsub: /\bESub\b/i.test(text),
    untouched: /\bUNTOUCHED\b/i.test(text),
    size: parseSizeLabel(text),
    sizeBytes: parseSizeBytes(text),
  };
}

function coreTokens(query) {
  return SearchEngine.tokens(query);
}

function tokenMatchStats(title, pageUrl, query) {
  const result = SearchEngine.titleMatch({ title, pageUrl }, query);
  return {
    hits: result.hits,
    total: result.total,
    ratio: result.coverage,
    score: result.score,
    matched: result.matched,
  };
}

function matchesQuery(title, pageUrl, query, { strict = false } = {}) {
  const result = SearchEngine.titleMatch({ title, pageUrl }, query);
  if (!strict) return result.matched;
  return result.matched && result.coverage === 1 && result.reason === 'title-match';
}

function withTimeout(promise, ms, label = 'timeout') {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function buildQueryVariants(query, siteId = '') {
  const raw = String(query || '').trim();
  if (!raw) return [''];
  const effectiveQuery = siteId === 'pikahd' ? normalizeAnimeQuery(raw) : raw;
  const variants = [effectiveQuery];
  if (raw !== effectiveQuery && !variants.includes(raw)) variants.push(raw);
  const tokens = coreTokens(effectiveQuery);
  if (tokens.length) {
    const core = tokens.join(' ');
    if (!variants.includes(core)) variants.push(core);
    const joined = tokens.join('');
    if (joined.length >= 3 && !variants.includes(joined)) variants.push(joined);
    const hyphenated = tokens.join('-');
    if (!variants.includes(hyphenated)) variants.push(hyphenated);
    const longest = tokens.slice().sort((a, b) => b.length - a.length)[0];
    if (longest && longest.length >= 3 && !variants.includes(longest)) variants.push(longest);
  }
  return variants.slice(0, 6);
}

const NO_RESULTS_MARKER_RE =
  /(?:no\s+results?(?:\s+found)?|nothing\s+found|sorry,?\s*no\s+(?:posts?|movies?|items?)|search\s+returned\s+0|0\s+results?)/i;

function hasExplicitNoResultsMarker($, html) {
  const bodyText = ($('body').text() || '').replace(/\s+/g, ' ').trim().slice(0, 8000);
  if (NO_RESULTS_MARKER_RE.test(bodyText)) return true;
  const titleText = ($('title').text() || '').replace(/\s+/g, ' ').trim();
  return /not\s+found|404/i.test(titleText) && String(html || '').length < 25000;
}

const _homeSigCache = new Map();
const HOME_SIG_TTL = 15 * 60 * 1000;

function parseStructuredPayload(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) return null;
  const candidates = [raw];
  // Blogger alt=json-in-script responses are JSONP: callback({...});
  const openObject = raw.indexOf('{');
  const openArray = raw.indexOf('[');
  const start = [openObject, openArray].filter((n) => n >= 0).sort((a, b) => a - b)[0];
  const endObject = raw.lastIndexOf('}');
  const endArray = raw.lastIndexOf(']');
  const end = Math.max(endObject, endArray);
  if (start >= 0 && end >= start) candidates.push(raw.slice(start, end + 1));
  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch (_) {}
  }
  return null;
}

function addStructuredResult({ title, url, poster = '', aliases = [] }, target, query, seenUrls, items) {
  const pageUrl = absoluteUrl(target, url);
  if (!pageUrl || seenUrls.has(pageUrl)) return false;
  const clean = cleanTitle(String(title || '').replace(/<[^>]*>/g, ' '), pageUrl);
  if (!clean || JUNK_TITLE_RE.test(clean) || /^home$/i.test(clean)) return false;
  if (query && !SearchEngine.titleMatch({ title: clean, aliases, pageUrl }, query).matched) return false;
  const pathname = (() => { try { return new URL(pageUrl).pathname.replace(/\/+$/, ''); } catch (_) { return ''; } })();
  if (!pathname || pathname === '/index.html' || /(category|tag|page\/\d+|wp-login|telegram|dmca|privacy|contact|search|actor|genre|author|feed)/i.test(pathname)) return false;
  seenUrls.add(pageUrl);
  items.push({ title: clean, pageUrl, poster: poster && !BAD_POSTER_RE.test(poster) ? (absoluteUrl(pageUrl, poster) || '') : '' });
  return true;
}

function extractBloggerFeedEntries(rawText, target, seenUrls, query, strictMatch, items) {
  const json = parseStructuredPayload(rawText);
  const entries = json?.feed?.entry;
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    const titleObj = entry?.title;
    const rawTitle = (typeof titleObj === 'string' ? titleObj : titleObj?.$t) || titleObj?.value || '';
    const links = Array.isArray(entry?.link) ? entry.link : [];
    const alt = links.find((l) => l?.rel === 'alternate' && l?.href) || links.find((l) => l?.href);
    const href = alt?.href || entry?.url || entry?.link || '';
    const posterRaw = entry?.media$thumbnail?.url || entry?.media?.thumbnail || '';
    addStructuredResult({ title: rawTitle, url: href, poster: posterRaw }, target, query, seenUrls, items);
  }
  return true;
}

function extractWordPressSearchEntries(rawText, target, query, seenUrls, items) {
  const json = parseStructuredPayload(rawText);
  const rows = Array.isArray(json) ? json
    : [json?.results, json?.items, json?.data?.results, json?.data?.items].find(Array.isArray);
  if (!Array.isArray(rows)) return false;
  let recognized = true;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const titleValue = row.title && typeof row.title === 'object'
      ? (row.title.rendered || row.title.text || '')
      : (row.title || row.name || row.label || '');
    const title = typeof titleValue === 'string' ? titleValue : String(titleValue || '');
    const href = row.url || row.link || row.permalink || row.guid?.rendered || row.guid || '';
    if (title && href) {
      recognized = true;
      addStructuredResult({
        title,
        url: href,
        poster: row.featured_image_url || row.thumbnail || row.image || '',
        aliases: row.aliases || row.alternate_titles || [],
      }, target, query, seenUrls, items);
    }
  }
  return recognized;
}

function extractAtomFeedEntries(rawText, target, query, seenUrls, items) {
  const raw = String(rawText || '');
  if (!/<(?:[\w.-]+:)?feed\b|<(?:[\w.-]+:)?entry\b/i.test(raw)) return false;
  const $ = cheerio.load(raw, { xmlMode: true });
  $('entry, item').each((_, el) => {
    const $entry = $(el);
    const title = $entry.find('title').first().text().trim();
    const link = $entry.find('link[rel="alternate"]').first().attr('href') ||
      $entry.find('link').first().attr('href') || $entry.find('link').first().text() ||
      $entry.find('guid').first().text();
    const poster = $entry.find('media\\:thumbnail').attr('url') || '';
    if (title && link) addStructuredResult({ title, url: link, poster }, target, query, seenUrls, items);
  });
  return true;
}

function extractStructuredSearchEntries(rawText, target, query, seenUrls, items) {
  const before = items.length;
  const blogger = extractBloggerFeedEntries(rawText, target, seenUrls, query, false, items);
  const wordpress = extractWordPressSearchEntries(rawText, target, query, seenUrls, items);
  const atom = extractAtomFeedEntries(rawText, target, query, seenUrls, items);
  return { recognized: blogger || wordpress || atom, added: items.length - before };
}

function extractCandidateCards($, target, seenUrls, query, strictMatch, items) {
  const addItem = (el, href, heading) => {
    const pageUrl = absoluteUrl(target, href);
    if (!pageUrl || seenUrls.has(pageUrl)) return;
    let pathname = '';
    try { pathname = new URL(pageUrl).pathname; } catch (_) { return; }
    if (/(category|tag|page\/\d+|wp-login|telegram|dmca|privacy|contact|search|actor|genre|author|feed)/i.test(pathname)) {
      return;
    }
    const $el = $(el);
    const rawTitle =
      heading ||
      $el.attr('data-title') ||
      $el.find('.poster-title').first().text() ||
      $el.attr('title') ||
      $el.text() ||
      '';
    if (query && /^\s*home\s*$/i.test(String(rawTitle || ''))) return;
    const title = cleanTitle(rawTitle, pageUrl);
    if (!title || title.length < 2) return;
    const isRootOrHome =
      /^home$/i.test(title.trim()) ||
      (() => {
        try {
          const p = new URL(pageUrl).pathname.replace(/\/+$/, '');
          return p === '' || p === '/index.html';
        } catch (_) {
          return false;
        }
      })();
    if (query && isRootOrHome) return;
    if (query && !matchesQuery(title, pageUrl, query, { strict: strictMatch })) return;
    const poster = extractPosterFromEl($, $el.parent().length ? $el.parent() : el, target);
    seenUrls.add(pageUrl);
    items.push({ title, pageUrl, poster });
  };

  $('a.wp-dle-generated-card[href], a[data-title][href]').each((_, el) => {
    addItem(el, $(el).attr('href'), $(el).attr('data-title') || $(el).find('.poster-title').first().text());
  });
  $('a[href*="/movie/"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (/\/movie\/\d+\//i.test(href)) addItem(el, href, $(el).attr('data-title') || $(el).text());
  });
  $('a[href*="/page-"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (/\/page-\d+/i.test(href)) addItem(el, href, $(el).attr('data-title') || $(el).text());
  });

  const cards = $(
    'article, .post, .blog-post, .date-outer .post, .item, .movie-item, .result-item, .entry, .thumb, .search-result-item, .latest-movies li'
  ).toArray();
  for (const el of cards) {
    const $el = $(el);
    const anchor = $el.is('a') ? $el : $el.find('h1 a, h2 a, h3 a, .post-title a, .entry-title a, .title a, a[href]').first();
    if (!anchor.length) continue;
    const heading =
      $el.attr('data-title') ||
      anchor.attr('data-title') ||
      $el.find('.poster-title, h1, h2, h3, .post-title, .entry-title, .movie-title, .title').first().text() ||
      anchor.attr('title') ||
      anchor.text() ||
      '';
    addItem(anchor[0], anchor.attr('href'), heading);
    if (items.length >= 100) break;
  }

  if (query && items.length < 100) {
    let baseOrigin = '';
    try { baseOrigin = new URL(target).origin; } catch (_) {}
    $('a[href]').each((_, el) => {
      const $a = $(el);
      const href = $a.attr('href') || '';
      const text = ($a.attr('data-title') || $a.attr('title') || $a.attr('aria-label') || $a.text() || '')
        .replace(/\s+/g, ' ').trim();
      if (text.length < 3 || text.length > 180 || JUNK_TITLE_RE.test(text)) return;
      const abs = absoluteUrl(target, href);
      if (!abs) return;
      try { if (baseOrigin && new URL(abs).origin !== baseOrigin) return; } catch (_) { return; }
      const path = new URL(abs).pathname;
      if (!path || path === '/' || /\.(?:jpe?g|png|gif|webp|css|js|pdf)$/i.test(path)) return;
      if (/^\/(?:category|tag|page|search|actor|genre|author|feed|wp-json|wp-admin|wp-login|dmca|privacy|contact)\b/i.test(path)) return;
      addItem(el, href, text);
      if (items.length >= 100) return false;
    });
  }

  if (!query && items.length < 30) {
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || '';
      if (/\/\d{4}\/\d{2}\/[^"']+\.html$/i.test(href)) {
        const text = ($(el).attr('title') || $(el).text() || '').replace(/\s+/g, ' ').trim();
        if (text.length >= 4) addItem(el, href, text);
        return;
      }
      if (!href.startsWith('/')) return;
      if (/^\/(?:category|tag|page|search|actor|genre|author|feed|katdrama|dmca|privacy|contact)\b/i.test(href)) return;
      if (!/^\/[a-z0-9]+(?:-[a-z0-9]+){1,}\/?$/i.test(href)) return;
      const text = ($(el).attr('title') || $(el).text() || '').replace(/\s+/g, ' ').trim();
      if (text.length >= 5) addItem(el, href, text);
    });
  }
}

async function getHomeSignature(baseUrl) {
  const cached = _homeSigCache.get(baseUrl);
  if (cached && Date.now() - cached.t < HOME_SIG_TTL) return cached.sigs;
  const sigs = new Set();
  try {
    const { html } = await withTimeout(
      fetchHtmlWithFallback(baseUrl, { renderJs: false, allowRenderer: false }),
      6000,
      'home-timeout'
    );
    if (html) {
      const $ = cheerio.load(String(html));
      const tmp = [];
      extractCandidateCards($, baseUrl, new Set(), '', false, tmp);
      for (const it of tmp.slice(0, 12)) sigs.add(it.pageUrl);
    }
  } catch (_) {}
  _homeSigCache.set(baseUrl, { t: Date.now(), sigs });
  return sigs;
}

function normalizeOrigin(u) {
  try {
    const parsed = new URL(String(u || '').trim());
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}`;
  } catch (_) {
    return String(u || '').replace(/\/+$/, '').toLowerCase();
  }
}

function remapHostIfNeeded(absUrl, preferredBaseUrl) {
  try {
    const u = new URL(absUrl);
    const pref = new URL(preferredBaseUrl);
    if (u.hostname.toLowerCase() === 'katmoviehd.top' && pref.hostname.toLowerCase() === 'new3.katmoviehd.top') {
      u.hostname = pref.hostname;
      u.protocol = pref.protocol;
      return u.toString();
    }
  } catch (_) {}
  return absUrl;
}

async function getCachedSitemapUrls(target, timeoutMs, label) {
  const cached = _sitemapCache.get(target);
  if (cached && Date.now() - cached.t < SITEMAP_CACHE_TTL_MS) {
    return { urls: cached.urls, htmlLen: cached.htmlLen, reason: 'cache-hit' };
  }
  const { html, reason } = await withTimeout(
    fetchHtmlWithFallback(target, { renderJs: false, allowRenderer: false }),
    timeoutMs,
    label
  );
  if (!html) return { urls: [], htmlLen: 0, reason };
  const locs = new Set();
  for (const m of html.match(/<loc>\s*([^<]+?)\s*<\/loc>/gi) || []) {
    const u = m.replace(/^<loc>\s*|\s*<\/loc>$/gi, '').trim();
    if (u) locs.add(u);
  }
  const urls = [...locs];
  _sitemapCache.set(target, { t: Date.now(), urls, htmlLen: html.length });
  return { urls, htmlLen: html.length, reason };
}

async function searchSitemapIndex(siteId, baseUrl, query, seenUrls, items, probes, { sources, timeoutMs, label, maxChildren }) {
  const scored = [];
  for (const rel of sources) {
    if (scored.length >= 30) break;
    const target = absoluteUrl(baseUrl, rel);
    if (!target) continue;
    try {
      const { urls, htmlLen, reason } = await getCachedSitemapUrls(target, timeoutMs, label);
      if (!urls.length && htmlLen === 0) {
        probes.push({ target, htmlLen: 0, reason, skipped: 'empty-html', fallback: siteId });
        continue;
      }
      const childSitemaps = [];
      let matched = 0;
      const considerLoc = (rawLoc, sourceBase) => {
        const rawAbs = absoluteUrl(sourceBase, rawLoc);
        if (!rawAbs) return;
        const abs = siteId === 'katmoviehd' ? remapHostIfNeeded(rawAbs, baseUrl) : rawAbs;
        if (seenUrls.has(abs)) return;
        if (/sitemap.*\.xml$/i.test(abs)) {
          if (/post/i.test(abs) && childSitemaps.length < maxChildren) childSitemaps.push(abs);
          return;
        }
        let pathname = '';
        try { pathname = new URL(abs).pathname; } catch (_) { return; }
        if (/(category|tag|page\/\d+|wp-login|telegram|dmca|privacy|contact|search|actor|genre|author|feed)/i.test(pathname)) return;
        const title = titleFromSlug(abs);
        if (!matchesQuery(title, abs, query, { strict: false })) return;
        const stats = tokenMatchStats(title, abs, query);
        seenUrls.add(abs);
        scored.push({ title, pageUrl: abs, poster: '', hits: stats.hits, ratio: stats.ratio });
        matched += 1;
      };
      for (const rawLoc of urls) considerLoc(rawLoc, target);
      if (matched === 0 && /\/feed$/i.test(target)) {
        const { html } = await fetchHtmlWithFallback(target, { renderJs: false, allowRenderer: false });
        const $ = cheerio.load(String(html || ''));
        const feedItems = [];
        extractCandidateCards($, target, seenUrls, query, false, feedItems);
        for (const it of feedItems) {
          const stats = tokenMatchStats(it.title, it.pageUrl, query);
          scored.push({ title: it.title, pageUrl: it.pageUrl, poster: it.poster || '', hits: stats.hits, ratio: stats.ratio });
          matched += 1;
        }
      }
      probes.push({ target, htmlLen, matched, fallback: siteId });
      if (scored.length < 8 && childSitemaps.length) {
        for (const child of childSitemaps) {
          try {
            const childRes = await getCachedSitemapUrls(child, Math.min(timeoutMs, 6000), `${label}-child`);
            for (const rawLoc of childRes.urls) considerLoc(rawLoc, child);
          } catch (_) {}
        }
      }
      if (scored.length >= 12) break;
    } catch (err) {
      probes.push({ target, error: err.message, fallback: siteId });
    }
  }
  scored.sort((a, b) => b.hits - a.hits || b.ratio - a.ratio || a.pageUrl.length - b.pageUrl.length);
  for (const row of scored.slice(0, 15)) {
    items.push({ title: row.title, pageUrl: row.pageUrl, poster: row.poster });
  }
}

async function searchKatMovieHdFallback(baseUrl, query, seenUrls, items, probes) {
  const isKmhd = /katmoviehd/i.test(String(baseUrl || ''));
  const sources = isKmhd
    ? ['/post-sitemap.xml', '/sitemap_index.xml', 'https://katmoviehd.top/post-sitemap.xml', '/feed']
    : ['/post-sitemap.xml', '/sitemap_index.xml', '/feed'];
  await searchSitemapIndex('katmoviehd', baseUrl, query, seenUrls, items, probes, {
    sources,
    timeoutMs: 6500,
    label: 'kmhd-fallback-timeout',
    maxChildren: 2,
  });
}

async function searchPikaHdFallback(baseUrl, query, seenUrls, items, probes) {
  const normQ = normalizeAnimeQuery(query) || query;
  await searchSitemapIndex('pikahd', baseUrl, normQ, seenUrls, items, probes, {
    sources: ['/post-sitemap.xml', '/sitemap_index.xml', 'https://pikahd.co/post-sitemap.xml', '/feed'],
    timeoutMs: 14000,
    label: 'pikahd-fallback-timeout',
    maxChildren: 2,
  });
}

async function searchGenericSitemapFallback(siteId, baseUrl, query, seenUrls, items, probes) {
  await searchSitemapIndex(siteId, baseUrl, query, seenUrls, items, probes, {
    sources: ['/post-sitemap.xml', '/sitemap_index.xml', '/sitemap.xml', '/feed'],
    timeoutMs: 7000,
    label: `${siteId}-sitemap-fallback`,
    maxChildren: 2,
  });
}

async function probeDirectSlugs(site, bases, query, seenUrls, items, probes) {
  const effectiveQuery = site?.id === 'pikahd' ? normalizeAnimeQuery(query) || query : query;
  const tokens = coreTokens(effectiveQuery);
  if (!tokens.length) return;
  const year = (String(query).match(/\b(19|20)\d{2}\b/) || [])[0] || '';
  const baseSlug = tokens.join('-');
  const yearCandidates = year ? [year] : ['2026', '2025', '2024'];
  const suffixes = site?.id === 'pikahd'
    ? ['', '-anime', '-season-1', '-batch', '-dual-audio', '-subbed', '-dubbed', '-hindi']
    : [
        '',
        '-hindi',
        '-malayalam',
        '-tamil',
        '-english',
        '-anime',
        '-season-1',
        ...yearCandidates.flatMap((y) => [
          `-${y}-hindi`,
          `-${y}`,
          `-${y}-tamil`,
          `-${y}-malayalam`,
          `-${y}-english`,
          `-${y}-hindi-english-web-dl`,
        ]),
      ];

  for (const baseUrl of bases.slice(0, 4)) {
    for (const sfx of suffixes) {
      const target = absoluteUrl(baseUrl, `/${baseSlug}${sfx}`);
      if (!target || seenUrls.has(target)) continue;
      try {
        const { html, finalUrl, reason } = await withTimeout(
          fetchHtmlWithFallback(target, { renderJs: false, allowRenderer: false, rejectSoftShell: true }),
          4500,
          'slug-probe-timeout'
        );
        if (!html || /404|not found|sveltekit-soft-shell/i.test(reason)) continue;
        const ld = extractJsonLdMetadata(html, finalUrl);
        const $ = cheerio.load(html);
        const h1Text = $('h1').first().text().replace(/\s+/g, ' ').trim();
        const titleTag = $('title').first().text().replace(/\s+/g, ' ').trim();
        if (/^(?:loading\.{0,3}|home)$/i.test(h1Text) && /^(?:loading\.{0,3}|home)$/i.test(titleTag) && !ld.title) {
          continue;
        }
        const title = ld.title || cleanTitle($('h1, .entry-title, .post-title, title').first().text(), finalUrl);
        if (!matchesQuery(title, finalUrl, effectiveQuery, { strict: false })) continue;
        seenUrls.add(finalUrl);
        items.push({ title, pageUrl: finalUrl, poster: ld.poster || '' });
        probes.push({ target: finalUrl, matched: 1, fallback: 'direct-slug' });
        return;
      } catch (_) {}
    }
  }
}

async function searchSiteWithMeta(site, query = '', _depth = 0) {
  const searchStartedAt = Date.now();
  const SEARCH_BUDGET_MS = DEFAULT_SEARCH_BUDGET_MS;
  const searchTimedOut = () => Date.now() - searchStartedAt >= SEARCH_BUDGET_MS;
  const resolveTimeoutMs = Math.min(5000, Number(process.env.SEARCH_RESOLVE_TIMEOUT_MS) || 4500);

  const resolvedBase = await withTimeout(resolver.resolve(site), resolveTimeoutMs, 'resolve-timeout').catch(
    () => (site.seeds && site.seeds[0]) || ''
  );
  const maxBases = Math.max(1, Math.min(12, Number(process.env.MAX_SEARCH_BASES) || 8));
  const bases = [];
  const seenOrigins = new Set();
  for (const value of [resolvedBase, ...(site.seeds || [])]) {
    const clean = String(value || '').replace(/\/+$/, '');
    const originKey = normalizeOrigin(clean);
    if (!clean || !originKey || seenOrigins.has(originKey)) continue;
    seenOrigins.add(originKey);
    bases.push(clean);
    if (bases.length >= maxBases) break;
  }

  const effectiveQuery = query && site.id === 'pikahd' ? normalizeAnimeQuery(query) || query : String(query || '').trim();
  const cacheKey = `${site.id}|${bases.join(',')}|${effectiveQuery.toLowerCase()}|d${_depth}`;
  const cached = _searchCache.get(cacheKey);
  if (cached && Date.now() - cached.t < (cached.items.length ? SEARCH_TTL : SEARCH_EMPTY_TTL)) {
    return { items: cached.items, debug: { ...(cached.debug || {}), cacheHit: true } };
  }

  const items = [];
  const seenUrls = new Set();
  const probes = [];
  let hadAnySearchHtml = false;
  let rendererCalls = 0;
  const paths = [...(site.searchPaths || []),
    '/wp-json/wp/v2/search?search={q}&per_page=50',
    '/wp-json/wp/v2/posts?search={q}&per_page=50',
    '/?s={q}', '/search/{q}', '/feed/?s={q}']
    .filter((path, index, all) => all.indexOf(path) === index);

  const targets = [];
  if (effectiveQuery) {
    const variants = buildQueryVariants(effectiveQuery, site.id);
    const perBaseCap = Math.max(3, Math.min(16, Number(process.env.SEARCH_PATH_CAP) || 6));
    for (const baseUrl of bases) {
      let addedForBase = 0;
      for (const variant of variants) {
        const qEncoded = encodeURIComponent(variant);
        const qPlus = qEncoded.replace(/%20/g, '+');
        for (const pattern of paths) {
          const encoded = pattern.includes('do=search') ? qPlus : qEncoded;
          const target = absoluteUrl(baseUrl, pattern.replace('{q}', encoded));
          if (target && !targets.some((entry) => entry.target === target)) {
            targets.push({ target, baseUrl, variant, isJsonFeed: /alt=json/i.test(pattern) });
            addedForBase += 1;
          }
          if (addedForBase >= perBaseCap) break;
        }
        if (addedForBase >= perBaseCap) break;
      }
    }
  } else {
    for (const baseUrl of bases) {
      targets.push({ target: baseUrl, baseUrl, variant: '', isJsonFeed: false });
      if (_depth === 0) targets.push({ target: `${baseUrl}/page/2/`, baseUrl, variant: '', isJsonFeed: false });
    }
  }

  const requestTimeoutMs = Math.max(2500, Math.min(8000, Number(process.env.SEARCH_REQUEST_TIMEOUT_MS) || 4500));
  const concurrency = Math.max(2, Math.min(24, Number(process.env.SEARCH_CONCURRENCY) || 14));
  const rendererTargetIndexes = new Set();
  let renderSlots = MAX_SEARCH_RENDERER_CALLS;
  for (let i = 0; i < targets.length && renderSlots > 0; i += 1) {
    if (!targets[i].isJsonFeed) {
      rendererTargetIndexes.add(i);
      renderSlots -= 1;
    }
  }

  const fetchedPages = new Array(targets.length);
  await runPool(targets.map((entry, index) => ({ ...entry, index })), concurrency, async (entry) => {
    if (searchTimedOut()) {
      fetchedPages[entry.index] = { ...entry, skipped: 'search-budget-exceeded' };
      return;
    }
    try {
      const response = await withTimeout(
        fetchHtmlWithFallback(entry.target, { renderJs: true, allowRenderer: rendererTargetIndexes.has(entry.index), timeoutMs: requestTimeoutMs }),
        requestTimeoutMs,
        'search-request-timeout'
      );
      fetchedPages[entry.index] = { ...entry, ...response };
    } catch (err) {
      fetchedPages[entry.index] = { ...entry, error: err.message || 'search-request-failed' };
    }
  });

  for (const page of fetchedPages) {
    if (!page) continue;
    const { target, baseUrl, html, reason, rendererUsed, status, contentType, error, skipped } = page;
    if (skipped) { probes.push({ target, baseUrl, skipped }); continue; }
    if (error) { probes.push({ target, baseUrl, error }); continue; }
    if (rendererUsed) rendererCalls += 1;
    if (!html) {
      probes.push({ target, baseUrl, htmlLen: 0, reason, status, contentType, rendererUsed, skipped: 'empty-html' });
      continue;
    }
    hadAnySearchHtml = true;

    const beforeStructured = items.length;
    const structured = extractStructuredSearchEntries(html, target, effectiveQuery, seenUrls, items);
    if (structured.recognized) {
      probes.push({
        target, baseUrl, htmlLen: html.length, reason, status, contentType, rendererUsed,
        parser: 'structured', rawCards: structured.added, added: items.length - beforeStructured,
      });
      continue;
    }

    const $ = cheerio.load(String(html));
    const rawCards = [];
    extractCandidateCards($, target, new Set(), '', false, rawCards);
    const explicitNoResults = Boolean(effectiveQuery) && hasExplicitNoResultsMarker($, html);
    const before = items.length;
    // A no-results phrase can appear in a site's footer or widget even when
    // actual result cards exist. Candidate title matching is the safer filter.
    extractCandidateCards($, target, seenUrls, effectiveQuery, false, items);

    // Some CMS search templates expose title anchors without the card classes
    // used by the original provider parser. The generic same-origin anchor pass
    // above handles those while retaining strict title matching.
    probes.push({
      target, baseUrl, htmlLen: html.length, reason, status, contentType, rendererUsed,
      parser: 'html', rawCards: rawCards.length, explicitNoResults,
      added: items.length - before,
    });
  }

  if (effectiveQuery && items.length === 0 && _depth === 0 && !searchTimedOut()) {
    const fallbackBases = bases.slice(0, Math.min(4, bases.length));
    await runPool(fallbackBases, 4, async (baseUrl) => {
      if (searchTimedOut()) return;
      try {
        if (site.id === 'pikahd') {
          await withTimeout(searchPikaHdFallback(baseUrl, effectiveQuery, seenUrls, items, probes), 5200, 'pikahd-fallback-budget');
        } else if (site.id === 'katmoviehd') {
          await withTimeout(searchKatMovieHdFallback(baseUrl, effectiveQuery, seenUrls, items, probes), 5200, 'kmhd-fallback-budget');
        } else {
          await withTimeout(searchGenericSitemapFallback(site.id, baseUrl, effectiveQuery, seenUrls, items, probes), 5200, `${site.id}-sitemap-budget`);
        }
      } catch (err) {
        probes.push({ baseUrl, fallbackError: err.message || 'fallback-failed' });
      }
    });
    if (items.length === 0 && !searchTimedOut() && site.id !== 'katmoviehd') {
      await withTimeout(probeDirectSlugs(site, bases, effectiveQuery, seenUrls, items, probes), 4500, 'slug-budget').catch((err) => {
        probes.push({ fallback: 'direct-slug', error: err.message || 'slug-failed' });
      });
    }
  }

  if (effectiveQuery && items.length === 0 && _depth === 0 && hadAnySearchHtml && !searchTimedOut()) {
    const recent = await withTimeout(searchSite(site, '', 1), 4500, 'recent-timeout').catch(() => []);
    for (const item of recent) {
      if (!seenUrls.has(item.pageUrl) && matchesQuery(item.title, item.pageUrl, effectiveQuery, { strict: false })) {
        seenUrls.add(item.pageUrl);
        items.push(item);
      }
    }
  }

  const filteredItems = effectiveQuery
    ? items.filter((item) => {
        if (/^\s*home\s*$/i.test(String(item.title || ''))) return false;
        try {
          const pathname = new URL(item.pageUrl).pathname.replace(/\/+$/, '');
          if (!pathname || pathname === '/index.html') return false;
        } catch (_) { return false; }
        return true;
      })
    : items;

  const failedRequests = probes.filter((probe) => probe.error || probe.fallbackError || (probe.htmlLen === 0 && probe.reason)).length;
  const debug = {
    siteId: site.id, query: effectiveQuery, resolvedBase, bases,
    basesAttempted: bases.length, targetsAttempted: targets.length,
    rendererCalls, cacheHit: false, failedRequests,
    status: filteredItems.length ? 'matched' : (failedRequests === probes.length && probes.length ? 'unavailable' : 'no-results'),
    probes,
  };
  _searchCache.set(cacheKey, { t: Date.now(), items: filteredItems, debug });
  return { items: filteredItems, debug };
}

async function searchSite(site, query = '', _depth = 0) {
  const { items } = await searchSiteWithMeta(site, query, _depth);
  return items;
}

function collectMediaUrlsFromText(text, baseUrl) {
  const out = new Set();
  const str = String(text || '');
  const matches = str.match(/https?:\/\/[^\s"'<>\\)]+/gi) || [];
  for (let raw of matches) {
    raw = raw.replace(/[,;]+$/, '').replace(/\\u002f/gi, '/');
    const abs = absoluteUrl(baseUrl, raw);
    if (!abs || isImageOrProxyUrl(abs) || ARCHIVE_EXT_RE.test(abs)) continue;
    if (
      VIDEO_EXT_RE.test(abs) ||
      /workers\.dev|pixeldrain\.(dev|com)\/api\/file|pixeldrain\.(dev|com)\/u\/|gdlink\.(?:dev|io|pro|xyz)\/file\/|appdrive\.(?:info|pro|org|pw)\/file\//i.test(abs)
    ) {
      out.add(abs);
    }
  }
  const b64Matches = str.match(/\b[A-Za-z0-9+/]{24,}={0,2}\b/g) || [];
  for (const b64 of b64Matches.slice(0, 40)) {
    try {
      const dec = Buffer.from(b64, 'base64').toString('utf8');
      if (/^https?:\/\//i.test(dec) && !isBlockedUrl(dec) && !isImageOrProxyUrl(dec) && !ARCHIVE_EXT_RE.test(dec)) {
        out.add(dec.trim());
      }
    } catch (_) {}
  }
  return [...out];
}

function enrichMetaFromUrl(url, meta = {}) {
  const decoded = safeDecode(url);
  const parsed = parseReleaseMeta(`${meta.releaseTitle || ''} ${decoded}`);
  const baseMeta = meta.releaseMeta || {};
  return {
    quality: (!meta.quality || meta.quality === 'AUTO') ? parsed.quality : meta.quality,
    size: meta.size || parsed.size,
    sizeBytes: meta.sizeBytes || parsed.sizeBytes,
    releaseTitle: meta.releaseTitle || '',
    mirrorLabel: meta.mirrorLabel || parseHost(url),
    releaseMeta: {
      quality: parsed.quality !== 'AUTO' ? parsed.quality : (baseMeta.quality || 'AUTO'),
      sourceTag: parsed.sourceTag || baseMeta.sourceTag || '',
      hdrTag: parsed.hdrTag || baseMeta.hdrTag || '',
      codecTag: parsed.codecTag || baseMeta.codecTag || '',
      cbfc: parsed.cbfc || baseMeta.cbfc || '',
      audioTag: parsed.audioTag || baseMeta.audioTag || '',
      langs: parsed.langs || baseMeta.langs || '',
      multiLang: parsed.multiLang || Boolean(baseMeta.multiLang),
      hasEsub: parsed.hasEsub || Boolean(baseMeta.hasEsub),
      untouched: parsed.untouched || Boolean(baseMeta.untouched),
      size: parsed.size || baseMeta.size || '',
      sizeBytes: parsed.sizeBytes || baseMeta.sizeBytes || 0,
    },
  };
}

function addDirect(found, url, meta = {}) {
  if (isBlockedUrl(url) || isImageOrProxyUrl(url) || ARCHIVE_EXT_RE.test(url)) return;
  if (/pixeldrain\.(dev|com)\/u\/([a-zA-Z0-9]+)/i.test(url)) {
    const id = url.match(/pixeldrain\.(dev|com)\/u\/([a-zA-Z0-9]+)/i)[2];
    url = `https://pixeldrain.dev/api/file/${id}?download`;
  }
  const m = enrichMetaFromUrl(url, meta);
  const key = `direct|${m.releaseTitle}|${m.mirrorLabel}|${url}`;
  if (found.has(key)) return;
  found.set(key, {
    url,
    host: meta.host || parseHost(url),
    mirrorLabel: m.mirrorLabel,
    quality: m.quality,
    size: m.size,
    sizeBytes: m.sizeBytes,
    releaseTitle: m.releaseTitle,
    ...m.releaseMeta,
  });
}

function addExternal(found, externalUrl, meta = {}) {
  if (isBlockedUrl(externalUrl) || isImageOrProxyUrl(externalUrl) || ARCHIVE_EXT_RE.test(externalUrl) || isBareHubUrl(externalUrl)) return;
  const m = enrichMetaFromUrl(externalUrl, meta);
  const key = `ext|${m.releaseTitle}|${m.mirrorLabel}|${externalUrl}`;
  if (found.has(key)) return;
  found.set(key, {
    externalUrl,
    host: meta.host || parseHost(externalUrl),
    mirrorLabel: m.mirrorLabel,
    quality: m.quality,
    size: m.size,
    sizeBytes: m.sizeBytes,
    releaseTitle: m.releaseTitle,
    ...m.releaseMeta,
  });
}

async function resolveViaBrowserless(url, found, responseHosts, meta = {}) {
  const token = process.env.BROWSERLESS_TOKEN;
  if (!token || isBlockedUrl(url) || isImageOrProxyUrl(url)) return;
  try {
    const base = (process.env.BROWSERLESS_URL || 'https://chrome.browserless.io').replace(/\/+$/, '');
    const r = await axios.post(
      `${base}/content?token=${encodeURIComponent(token)}`,
      { url, gotoOptions: { waitUntil: 'networkidle2', timeout: 18000 } },
      { timeout: 20000 }
    );
    const html = unpackPackerJs(String(r.data || ''));
    try { responseHosts.add(new URL(url).hostname); } catch (_) {}
    for (const u of collectMediaUrlsFromText(html, url)) {
      addDirect(found, u, { ...meta, host: parseHost(u) });
    }
  } catch (_) {}
}

async function probeMediaOrRedirect(url, referer) {
  try {
    const res = await http.get(url, {
      maxRedirects: 0,
      validateStatus: (s) => s >= 200 && s < 400,
      headers: { 'User-Agent': USER_AGENT, ...(referer ? { Referer: referer } : {}) },
    });
    const loc = res.headers?.location;
    const ct = String(res.headers?.['content-type'] || '').toLowerCase();
    if (loc) {
      const abs = absoluteUrl(url, loc);
      if (abs && !isImageOrProxyUrl(abs) && !ARCHIVE_EXT_RE.test(abs)) {
        if (VIDEO_EXT_RE.test(abs) || /workers\.dev|pixeldrain\.(dev|com)\/api\/file/i.test(abs)) return { directUrl: abs };
        return { followUrl: abs };
      }
    }
    if (ct.startsWith('video/') || /octet-stream|application\/x-mpegurl|application\/vnd\.apple\.mpegurl/i.test(ct)) {
      return { directUrl: url };
    }
    return { html: typeof res.data === 'string' ? res.data : '' };
  } catch (_) {
    return {};
  }
}

async function resolveHubCloud(url, found, responseHosts, meta = {}) {
  try {
    const { html, finalUrl } = await fetchHtmlWithFallback(url, { renderJs: false, allowRenderer: false });
    if (isBlockedUrl(finalUrl)) return;
    try { responseHosts.add(new URL(finalUrl).hostname); } catch (_) {}
    if (VIDEO_EXT_RE.test(finalUrl)) {
      addDirect(found, finalUrl, { ...meta, host: parseHost(finalUrl) });
      return;
    }
    for (const u of collectMediaUrlsFromText(html, finalUrl)) addDirect(found, u, { ...meta, host: parseHost(u) });
    const $ = cheerio.load(html);
    const nextLinks = new Set();
    $('a[href], iframe[src]').each((_, el) => {
      const href = $(el).attr('href') || $(el).attr('src') || '';
      if (/gamerxyt\.com|pixeldrain|hubcloud\.(day|club)|workers\.dev|\/api\/file/i.test(href)) {
        const abs = absoluteUrl(finalUrl, href);
        if (abs && !isImageOrProxyUrl(abs)) nextLinks.add(abs);
      }
    });
    for (const gm of html.match(/https?:\/\/gamerxyt\.com\/[^\s"'<>]+/gi) || []) {
      if (!isImageOrProxyUrl(gm)) nextLinks.add(gm);
    }
    await Promise.allSettled(
      [...nextLinks].slice(0, 12).map(async (next) => {
        if (VIDEO_EXT_RE.test(next) || /pixeldrain.*\/api\/file/i.test(next)) {
          addDirect(found, next, { ...meta, host: parseHost(next) });
          return;
        }
        try {
          const { html: h2, finalUrl: f2 } = await fetchHtmlWithFallback(next, { renderJs: false, allowRenderer: false });
          if (isBlockedUrl(f2)) return;
          try { responseHosts.add(new URL(f2).hostname); } catch (_) {}
          if (VIDEO_EXT_RE.test(f2)) addDirect(found, f2, { ...meta, host: parseHost(f2) });
          for (const u of collectMediaUrlsFromText(h2, f2)) addDirect(found, u, { ...meta, host: parseHost(u) });
          for (const p of h2.match(/https?:\/\/pixeldrain\.(dev|com)\/(?:u|api\/file)\/[a-zA-Z0-9]+[^\s"'<>]*/gi) || []) {
            addDirect(found, p, { ...meta, host: parseHost(p) });
          }
        } catch (_) {}
      })
    );
  } catch (_) {}
  if (![...found.values()].some((x) => x.url)) await resolveViaBrowserless(url, found, responseHosts, meta);
}

async function resolveGdflix(url, found, responseHosts, meta = {}, depth = 0) {
  if (depth > 2) return;
  try {
    const { html, finalUrl } = await fetchHtmlWithFallback(url, { renderJs: false, allowRenderer: false });
    if (isBlockedUrl(finalUrl)) return;
    try { responseHosts.add(new URL(finalUrl).hostname); } catch (_) {}
    if (VIDEO_EXT_RE.test(finalUrl)) { addDirect(found, finalUrl, { ...meta, host: parseHost(finalUrl) }); return; }
    if (/hubcloud\./i.test(finalUrl)) { await resolveHubCloud(finalUrl, found, responseHosts, meta); return; }
    for (const u of collectMediaUrlsFromText(html, finalUrl)) addDirect(found, u, { ...meta, host: parseHost(u) });
    const $ = cheerio.load(html);
    const candidates = [];
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const text = $(el).text() || '';
      if (/\/(?:cflare|mega|zfile|dl|instant|worker)\b|hubcloud|gofile|pixeldrain|workers\.dev|drive\.google|download/i.test(`${href} ${text}`)) {
        const abs = absoluteUrl(finalUrl, href);
        if (abs && !isImageOrProxyUrl(abs) && !/\/login\b/i.test(abs)) candidates.push(abs);
      }
    });
    for (const cand of candidates.slice(0, 8)) {
      if (/hubcloud\./i.test(cand)) await resolveHubCloud(cand, found, responseHosts, meta);
      else if (VIDEO_EXT_RE.test(cand)) addDirect(found, cand, { ...meta, host: parseHost(cand) });
      else if (/\/(?:cflare|mega|zfile|dl|instant|worker)\b/i.test(cand)) {
        const probed = await probeMediaOrRedirect(cand, finalUrl);
        if (probed.directUrl) addDirect(found, probed.directUrl, { ...meta, host: parseHost(probed.directUrl) });
        else if (probed.followUrl) await resolveGdflix(probed.followUrl, found, responseHosts, meta, depth + 1);
      }
    }
  } catch (_) {}
  if (![...found.values()].some((x) => x.url)) await resolveViaBrowserless(url, found, responseHosts, meta);
}

async function resolveDownload(url, found, responseHosts, meta = {}, siteId = '') {
  const unwrapped = unwrapRedirectTarget(url);
  if (isBlockedUrl(unwrapped) || isImageOrProxyUrl(unwrapped) || ARCHIVE_EXT_RE.test(unwrapped)) return;
  try { responseHosts.add(new URL(unwrapped).hostname); } catch (_) {}
  const beforeDirect = [...found.values()].filter((x) => x.url).length;
  let sawDeadStub = false;

  if (/hubcloud\.(one|cx|ink|dad|mov|xyz|club|day|fans)/i.test(unwrapped) || /gamerxyt\.com/i.test(unwrapped)) {
    await resolveHubCloud(unwrapped, found, responseHosts, meta);
  } else if (/(?:[a-z0-9-]+\.)?gdflix\.(io|dev|dad|vip)|new12\.gdflix\.io/i.test(unwrapped)) {
    await resolveGdflix(unwrapped, found, responseHosts, meta);
  } else if (/gdlink\.(?:dev|io|pro|xyz)|appdrive\.(?:info|pro|org|pw)/i.test(unwrapped)) {
    await resolveGdflix(unwrapped, found, responseHosts, meta);
  } else if (/(?:get|links)\.kmhd\.(?:eu|me|net)/i.test(unwrapped)) {
    try {
      const { html, finalUrl } = await fetchHtmlWithFallback(unwrapped, { renderJs: false, allowRenderer: false });
      if (!isBlockedUrl(finalUrl)) {
        try { responseHosts.add(new URL(finalUrl).hostname); } catch (_) {}
        if (VIDEO_EXT_RE.test(finalUrl)) addDirect(found, finalUrl, { ...meta, host: parseHost(finalUrl) });
        for (const u of collectMediaUrlsFromText(html, finalUrl)) addDirect(found, u, { ...meta, host: parseHost(u) });
        const $ = cheerio.load(html);
        const nested = [];
        $('a[href], iframe[src]').each((_, el) => {
          const href = $(el).attr('href') || $(el).attr('src') || '';
          if (/hubcloud\.|(?:[a-z0-9-]+\.)?gdflix\.|gdlink\.|appdrive\.|pixeldrain|workers\.dev|gofile|drive\.google/i.test(href)) {
            const abs = absoluteUrl(finalUrl, href);
            if (abs && !isImageOrProxyUrl(abs)) nested.push(abs);
          }
        });
        for (const n of nested.slice(0, 8)) {
          if (/hubcloud\./i.test(n)) await resolveHubCloud(n, found, responseHosts, meta);
          else if (/(?:[a-z0-9-]+\.)?gdflix\.|gdlink\.|appdrive\./i.test(n)) await resolveGdflix(n, found, responseHosts, meta);
          else if (VIDEO_EXT_RE.test(n) || /pixeldrain.*\/api\/file/i.test(n)) addDirect(found, n, { ...meta, host: parseHost(n) });
          else addExternal(found, n, meta);
        }
      }
    } catch (_) {}
  } else if (VIDEO_EXT_RE.test(unwrapped) || /pixeldrain.*\/api\/file/i.test(unwrapped) || /pixeldrain\.(dev|com)\/u\//i.test(unwrapped)) {
    addDirect(found, unwrapped, { ...meta, host: parseHost(unwrapped) });
  } else {
    try {
      const { html, finalUrl, reason } = await fetchHtmlWithFallback(unwrapped, { renderJs: false, allowRenderer: false });
      if (/404|not found|http-error/i.test(reason) || DEAD_STUB_RE.test(String(html || '').slice(0, 2000))) {
        sawDeadStub = true;
      }
      if (!isBlockedUrl(finalUrl)) {
        try { responseHosts.add(new URL(finalUrl).hostname); } catch (_) {}
        if (VIDEO_EXT_RE.test(finalUrl)) addDirect(found, finalUrl, { ...meta, host: parseHost(finalUrl) });
        for (const u of collectMediaUrlsFromText(html, finalUrl)) addDirect(found, u, { ...meta, host: parseHost(u) });
        const $ = cheerio.load(html);
        const hc = [];
        $('a[href], iframe[src], source[src], video[src]').each((_, el) => {
          const href = $(el).attr('href') || $(el).attr('src') || '';
          if (
            /hubcloud\.|(?:[a-z0-9-]+\.)?gdflix\.|gdlink\.|appdrive\.|pixeldrain|(?:get|links)\.kmhd\./i.test(href) ||
            (siteId === 'pikahd' && ANIME_MIRROR_HOSTS_RE.test(href))
          ) {
            const abs = unwrapRedirectTarget(absoluteUrl(finalUrl, href) || '');
            if (abs && !isImageOrProxyUrl(abs)) hc.push(abs);
          }
        });
        for (const h of hc.slice(0, 8)) {
          if (/hubcloud\./i.test(h)) await resolveHubCloud(h, found, responseHosts, meta);
          else if (/(?:[a-z0-9-]+\.)?gdflix\.|gdlink\.|appdrive\./i.test(h)) await resolveGdflix(h, found, responseHosts, meta);
          else if (VIDEO_EXT_RE.test(h) || /workers\.dev|r2\.dev|pixeldrain/i.test(h)) addDirect(found, h, { ...meta, host: parseHost(h) });
          else if (siteId === 'pikahd') {
            const probed = await probeMediaOrRedirect(h, finalUrl);
            if (probed.directUrl) addDirect(found, probed.directUrl, { ...meta, host: parseHost(probed.directUrl) });
          }
        }
      }
    } catch (_) {
      sawDeadStub = true;
    }
  }

  const afterDirect = [...found.values()].filter((x) => x.url).length;
  if (afterDirect === beforeDirect && !(siteId === 'pikahd' && sawDeadStub)) {
    addExternal(found, unwrapped, meta);
  }
}

async function runPool(items, concurrency, fn) {
  const queue = items.slice();
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      if (!item) break;
      try { await fn(item); } catch (_) {}
    }
  });
  await Promise.allSettled(workers);
}

async function extractStreams(pageUrl, site) {
  const cacheKey = `${site.id}|${pageUrl}`;
  const cached = _streamCache.get(cacheKey);
  if (cached) {
    const ttl = cached.data?.streams?.length ? STREAM_TTL : STREAM_EMPTY_TTL;
    if (Date.now() - cached.t < ttl) return cached.data;
  }

  const responseHosts = new Set();
  const found = new Map();
  let fetchReason = 'ok';

  try {
    const { html, finalUrl, reason } = await fetchHtmlWithFallback(pageUrl, { renderJs: true, allowRenderer: true });
    fetchReason = reason;
    try { responseHosts.add(new URL(finalUrl).hostname); } catch (_) {}

    const ld = extractJsonLdMetadata(html, finalUrl);
    const $ = cheerio.load(String(html || ''));
    const rawHeading = $('h1, .entry-title, .post-title, title, .mainTitle')
      .first()
      .text()
      .replace(/\s*[-|–—]\s*(MalluMV|DVDPlay|MovieNation|MoviesNation|PikaHD|KatMovieHD).*$/i, '');
    const pageTitle = ld.title || cleanTitle(rawHeading, finalUrl);

    const secondaryPages = [];
    const candidates = [];

    const buildMeta = (abs, label, parentText) => {
      const cleanLabel = (label || '').replace(/\s+/g, ' ').trim();
      const releaseLine =
        cleanLabel.length >= 16 && /\b(?:480p|720p|1080p|2160p|4k|bluray|web-?dl|webrip|hdrip|hevc|x264|x265|gb|mb|s\d{1,2}e\d{1,3}|ep\.?\s*\d+)\b/i.test(cleanLabel)
          ? cleanLabel
          : pageTitle;
      const releaseMeta = parseReleaseMeta(`${releaseLine} ${cleanLabel} ${ld.description || ''} ${String(parentText || '').slice(0, 240)}`);
      return {
        mirrorLabel: (cleanLabel || parseHost(abs)).slice(0, 80),
        quality: releaseMeta.quality,
        size: releaseMeta.size,
        sizeBytes: releaseMeta.sizeBytes,
        releaseTitle: releaseLine,
        releaseMeta,
      };
    };

    const pageOrigin = (() => {
      try { return new URL(finalUrl).origin; } catch (_) { return ''; }
    })();

    $('a[href*="/internal/"]').each((_, el) => {
      const abs = absoluteUrl(finalUrl, $(el).attr('href') || '');
      if (!abs || isImageOrProxyUrl(abs)) return;
      const label = $(el).text() || $(el).attr('title') || '';
      const parentText = $(el).closest('p, div, tr, li, section, article').text();
      secondaryPages.push({ href: abs, meta: buildMeta(abs, label, parentText) });
    });

    $('a[href]').each((_, el) => {
      const $el = $(el);
      const abs = absoluteUrl(finalUrl, $el.attr('href') || '');
      if (!abs || isImageOrProxyUrl(abs) || ARCHIVE_EXT_RE.test(abs) || abs === finalUrl) return;
      if (FILE_HOSTS.test(abs) || VIDEO_EXT_RE.test(abs)) return;

      const label = ($el.text() || $el.attr('title') || '').replace(/\s+/g, ' ').trim();
      const blockText = $el.closest('p, div, tr, li, section, article').text().replace(/\s+/g, ' ').trim();
      const isSameOrigin = pageOrigin && abs.startsWith(pageOrigin + '/');
      const looksLikeReleaseLink =
        /\b(?:480p|720p|1080p|2160p|4k|download|mirror|links?|get-?link|stream|watch|ep\.?\s*\d+|batch)\b/i.test(`${label} ${blockText}`);

      if (
        (isSameOrigin && looksLikeReleaseLink && !/(category|tag|page\/\d+|search|actor|genre|author|feed|dmca|privacy|contact)/i.test(abs)) ||
        (site.id === 'movienation' && SHORTENER_PATH_RE.test(abs))
      ) {
        secondaryPages.push({ href: abs, meta: buildMeta(abs, label, blockText) });
      }
    });

    $('a[href], button[data-href], button[data-url], [data-link], [onclick], iframe[src], source[src], video[src]').each((_, el) => {
      const $el = $(el);
      const onclick = $el.attr('onclick') || '';
      const onclickUrl = (onclick.match(/https?:\/\/[^\s"'<>)]+/i) || [])[0] || '';
      const rawHref =
        $el.attr('href') ||
        $el.attr('data-href') ||
        $el.attr('data-url') ||
        $el.attr('data-link') ||
        $el.attr('src') ||
        onclickUrl ||
        '';
      const abs = absoluteUrl(finalUrl, rawHref);
      if (!abs || isImageOrProxyUrl(abs)) return;
      const unwrapped = unwrapRedirectTarget(abs);
      const parentText = $el.closest('p, div, tr, li, section, article').text().replace(/\s+/g, ' ').trim();
      const label = $el.attr('title') || $el.text() || '';
      const meta = buildMeta(unwrapped, label, parentText);
      if (
        FILE_HOSTS.test(unwrapped) ||
        VIDEO_EXT_RE.test(unwrapped) ||
        (site.id === 'pikahd' && ANIME_MIRROR_HOSTS_RE.test(unwrapped))
      ) {
        candidates.push({ href: unwrapped, meta });
      } else if (/\/(download|links?|get-?link|mirror|file|watch|internal|go|out|redirect)\b/i.test(abs)) {
        secondaryPages.push({ href: abs, meta });
      }
    });

    for (const u of ld.urls) {
      if (FILE_HOSTS.test(u) || VIDEO_EXT_RE.test(u)) {
        candidates.push({ href: u, meta: buildMeta(u, '', pageTitle) });
      }
    }

    const rawHostMatches = String(html || '').match(/https?:\/\/[^\s"'<>\\)]+/gi) || [];
    for (let raw of rawHostMatches) {
      raw = raw.replace(/[,;]+$/, '').replace(/\\u002f/gi, '/');
      const abs = absoluteUrl(finalUrl, raw);
      if (!abs || isImageOrProxyUrl(abs)) continue;
      if ((FILE_HOSTS.test(abs) || (site.id === 'pikahd' && ANIME_MIRROR_HOSTS_RE.test(abs))) && !/\/sliderr\//i.test(abs)) {
        candidates.push({ href: abs, meta: buildMeta(abs, '', pageTitle) });
      }
    }

    await runPool(secondaryPages.slice(0, SECONDARY_PAGE_CAP), 6, async (sec) => {
      const { html: h2, finalUrl: f2 } = await fetchHtmlWithFallback(sec.href, { renderJs: false, allowRenderer: false });
      if (isBlockedUrl(f2)) return;
      try { responseHosts.add(new URL(f2).hostname); } catch (_) {}
      const $$ = cheerio.load(String(h2 || ''));
      $$('a[href], iframe[src], source[src], video[src]').each((_, el) => {
        const raw = $$(el).attr('href') || $$(el).attr('src') || '';
        const abs = unwrapRedirectTarget(absoluteUrl(f2, raw) || '');
        if (!abs || isImageOrProxyUrl(abs)) return;
        if (
          FILE_HOSTS.test(abs) ||
          VIDEO_EXT_RE.test(abs) ||
          (site.id === 'pikahd' && ANIME_MIRROR_HOSTS_RE.test(abs)) ||
          /download|mirror|cloud|drive|gofile|pixeldrain|hubcloud|kmhd/i.test(abs)
        ) {
          candidates.push({ href: abs, meta: sec.meta });
        }
      });
      for (const u of collectMediaUrlsFromText(h2, f2)) candidates.push({ href: u, meta: sec.meta });
    });

    for (const u of collectMediaUrlsFromText(html, finalUrl)) {
      candidates.push({ href: u, meta: buildMeta(u, '', pageTitle) });
    }

    const seenHref = new Set();
    const uniqueCandidates = candidates.filter((c) => {
      const k = `${c.meta?.releaseTitle || ''}|${c.href}`;
      if (seenHref.has(k)) return false;
      seenHref.add(k);
      return true;
    });

    await runPool(uniqueCandidates.slice(0, CANDIDATE_CAP), 8, async (cand) => {
      await resolveDownload(cand.href, found, responseHosts, cand.meta, site.id);
    });
  } catch (err) {
    fetchReason = err.message || 'extract-error';
  }

  const streams = [...found.values()].map((item) => ({ ...item, sourceSite: site.name }));
  const data = { streams, responseHosts: [...responseHosts], fetchReason };
  _streamCache.set(cacheKey, { t: Date.now(), data });
  return data;
}

module.exports = {
  searchSite,
  searchSiteWithMeta,
  extractStreams,
  clearCache,
  cleanTitle,
  decodeHtmlEntities,
  isBlockedUrl,
  isImageOrProxyUrl,
  fetchHtmlWithFallback,
  extractStructuredSearchEntries,
  extractCandidateCards,
  http,
};
