'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const resolver = require('./resolver');
const path = require('path');
const fs = require('fs');

puppeteer.use(StealthPlugin());

const IS_VISIBLE = process.env.HEADLESS === 'false';
const INITIAL_WAIT_MS = IS_VISIBLE ? Number(process.env.INITIAL_WAIT_MS || 30000) : 3000;
const POST_CLICK_WAIT_MS = IS_VISIBLE ? 8000 : 3000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const http = axios.create({
  timeout: 20000,
  maxRedirects: 8,
  headers: {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  },
  validateStatus: () => true,
});

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------
const CACHE_TTL = 15 * 60 * 1000;
const cache = new Map();
function clearCache() { cache.clear(); console.log('[cache] cleared, size=' + cache.size); }
function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_TTL) return Promise.resolve(hit.v);
  return Promise.resolve(fn()).then((v) => {
    cache.set(key, { t: Date.now(), v });
    if (cache.size > 400) cache.delete(cache.keys().next().value);
    return v;
  });
}

// ---------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------
const _hostFailures = new Map();
function hostTooManyFailures(host) {
  return (_hostFailures.get(host) || 0) >= 3;
}

// ---------------------------------------------------------------------------
// Browser pool
// ---------------------------------------------------------------------------
let _browser = null;
async function getBrowser() {
  if (_browser && _browser.isConnected()) return _browser;

  const token = process.env.BROWSERLESS_TOKEN;
  if (!token) throw new Error('BROWSERLESS_TOKEN env var is not set');

  const params = new URLSearchParams({
    token,
    solveCaptchas: 'true',
    timeout: '120000',
  });
  const endpoint = `wss://production-sfo.browserless.io/stealth?${params.toString()}`;
  console.log('[browser] connecting to Browserless');

  _browser = await puppeteer.connect({
    browserWSEndpoint: endpoint,
    defaultViewport: { width: 1366, height: 900 },
  });
  _browser.on('disconnected', () => { _browser = null; });
  return _browser;
}

async function closeBrowser() {
  if (_browser) {
    try { await _browser.close(); } catch (_) {}
    _browser = null;
  }
}

async function withPage(fn) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setUserAgent(UA);
    await page.setExtraHTTPHeaders({
      'Accept-Language': 'en-US,en;q=0.9',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    });
    return await fn(page);
  } finally {
    try { await page.close(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// URL & media helpers
// ---------------------------------------------------------------------------
function absoluteUrl(base, href) {
  try { return new URL(href, base).toString(); } catch (_) { return null; }
}
function sameHost(a, b) {
  try { return new URL(a).hostname === new URL(b).hostname; } catch (_) { return false; }
}
function stripTags(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

const VIDEO_EXT_RE = /\.(m3u8|mp4|m4v|webm|mkv|mov|mpd)(\?|$)/i;
const HLS_RE = /https?:\/\/[^\s"'<>\\]+?\.m3u8(?:\?[^\s"'<>\\]*)?/gi;
const MP4_RE = /https?:\/\/[^\s"'<>\\]+?\.mp4(?:\?[^\s"'<>\\]*)?/gi;

const SOCIAL_HOST_RE = /whatsapp|wa\.me|facebook\.com|fb\.com|fb\.watch|twitter\.com|x\.com|telegram\.org|t\.me|instagram\.com|pinterest\.com|reddit\.com|youtube\.com|youtu\.be|linkedin\.com|snapchat\.com|threads\.net/i;
const SOCIAL_TEXT_RE = /telegram|whatsapp|follow us|subscribe|join (group|channel|our|the)/i;
const SOCIAL_PATH_RE = /\/telegram|\/whatsapp|\/facebook|\/twitter|\/instagram|\/youtube/i;

const FILE_HOSTS = /hubcloud|dotflix|gofile|drive\.google|drive\.usercontent|drive\.googleusercontent|pixeldrain|streamtape|dood|filemoon|mega\.nz|mediafire|1fichier|streamlare|mp4upload|gdflix|instadl/i;

const STATIC_ASSET_RE = /\.(woff2?|ttf|otf|eot|css|js|png|jpe?g|gif|svg|webp|ico|html?|json|xml|txt|zip|rar|7z|tar|gz)(\?|$)/i;
const BAD_IMG_RE = /(logo|icon|favicon|sprite|avatar|banner|svg|placeholder|blank|spacer)/i;
const BAD_TITLE_RE = /^(download|watch|stream|play|get link|click here|direct link|here|mirror|links?)$/i;

function isStaticAsset(url) {
  if (!url) return false;
  if (STATIC_ASSET_RE.test(url)) return true;
  if (/font[-_]?awesome|fonts\/fa-/i.test(url)) return true;
  return false;
}

function collectUrls(html) {
  const out = new Set();
  const src = String(html || '');
  for (const re of [HLS_RE, MP4_RE]) {
    let m;
    while ((m = re.exec(src)) !== null) out.add(m[0].replace(/&amp;/g, '&'));
  }
  const escRe = /"(file|src|url|source|stream|link|video_url|videoUrl|hls|hls_url|hlsUrl|playlist|manifest|contentUrl|download|videoLink)"\s*:\s*"(https?:\\?\/\\?\/[^"]+?)"/gi;
  let em;
  while ((em = escRe.exec(src)) !== null) {
    const key = em[1];
    const u = em[2].replace(/\\\//g, '/').replace(/&amp;/g, '&');
    if (VIDEO_EXT_RE.test(u) || /hls|manifest|playlist|video/i.test(key)) out.add(u);
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Quality, size & release metadata parsing
// ---------------------------------------------------------------------------
function parseQuality(text) {
  const t = String(text || '').toUpperCase();
  if (/4K|2160P|UHD/.test(t)) return '4K';
  if (/1440P|2K/.test(t)) return '1440p';
  if (/1080P|FHD/.test(t)) return '1080p';
  if (/720P/.test(t)) return '720p';
  if (/480P/.test(t)) return '480p';
  if (/360P/.test(t)) return '360p';
  if (/\bHD\b/.test(t)) return 'HD';
  if (/\bSD\b/.test(t)) return 'SD';
  return '';
}

function parseSizeBytes(text) {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*(GB|MB|TB|KB)/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === 'TB') return n * 1024 * 1024 * 1024;
  if (unit === 'GB') return n * 1024 * 1024;
  if (unit === 'MB') return n * 1024;
  if (unit === 'KB') return n;
  return 0;
}

function parseSizeLabel(text) {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*(GB|MB|TB|KB)/i);
  if (!m) return '';
  return m[1] + ' ' + m[2].toUpperCase();
}

function parseHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
}

function cleanTitleText(t) {
  t = stripTags(t);
  if (!t) return '';
  t = t.replace(/^(4K|2160p|1440p|2K|1080p|720p|480p|360p|HD|SD)\s+/i, '');
  return t.trim();
}

function slugTitleFromUrl(pageUrl) {
  try {
    const seg = new URL(pageUrl).pathname.split('/').filter(Boolean).pop() || '';
    return cleanTitleText(
      seg
        .replace(/\.(html?|xhtml|php|aspx?)$/i, '')
        .replace(/[-_]+/g, ' ')
        .replace(/\b\d{2,5}\b/g, ' ')
    );
  } catch (_) {
    return '';
  }
}

function parseReleaseMeta(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  const quality =
    /4K|2160P|UHD/i.test(text) ? '4K' :
    /1080P|FHD/i.test(text) ? '1080p' :
    /720P/i.test(text) ? '720p' :
    /480P/i.test(text) ? '480p' : (parseQuality(text) || 'AUTO');

  const sourceTag =
    /TRUE\s*WEB-?DL/i.test(text) ? 'TRUE WEB-DL' :
    /WEB-?DL/i.test(text) ? 'WEB-DL' :
    /HQ\s*HDRip/i.test(text) ? 'HQ HDRip' :
    /HDRip/i.test(text) ? 'HDRip' : '';

  const hdrTag =
    /DOLBY\s*VISION|\bDV\b/i.test(text) ? 'DV' :
    /HDR10\+?/i.test(text) ? 'HDR10' :
    /4K\s*SDR|\bSDR\b/i.test(text) ? 'SDR' : '';

  const codecTag =
    /HEVC|x265/i.test(text) ? 'HEVC' :
    /AVC|x264/i.test(text) ? 'AVC' : '';

  const audioMatch = text.match(/(DD\+\s*5\.1(?:\s*ATMOS)?|DD\+5\.1|AAC(?:\s*2\.0)?|ATMOS)/i);
  const audioTag = audioMatch ? audioMatch[1].replace(/\s+/g, ' ').toUpperCase() : '';

  const langBracket = text.match(/\[([^\]]+)\]/)?.[1] || '';
  const langs = langBracket
    ? langBracket.replace(/\s*\+\s*/g, '/').replace(/\s*-\s*/g, '/').trim()
    : (/malayalam/i.test(text) ? 'Mal' : '');

  const hasEsub = /\bESub\b/i.test(text);
  const untouched = /\bUNTOUCHED\b/i.test(text);

  return {
    quality,
    sourceTag,
    hdrTag,
    codecTag,
    audioTag,
    langs,
    hasEsub,
    untouched,
    size: parseSizeLabel(text),
    sizeBytes: parseSizeBytes(text),
  };
}

function attachReleaseMeta(entry, rawText) {
  const meta = parseReleaseMeta(rawText || entry.rawText || entry.url || entry.externalUrl || '');
  return Object.assign(entry, {
    quality: entry.quality || meta.quality,
    sourceTag: entry.sourceTag || meta.sourceTag,
    hdrTag: entry.hdrTag || meta.hdrTag,
    codecTag: entry.codecTag || meta.codecTag,
    audioTag: entry.audioTag || meta.audioTag,
    langs: entry.langs || meta.langs,
    hasEsub: entry.hasEsub || meta.hasEsub,
    untouched: entry.untouched || meta.untouched,
    size: entry.size || meta.size,
    sizeBytes: entry.sizeBytes || meta.sizeBytes,
  });
}

// ---------------------------------------------------------------------------
// SEARCH
// ---------------------------------------------------------------------------
async function searchSite(site, query) {
  const base = await resolver.resolve(site);
  const pathFn = site.searchPath || ((q) => '/?s=' + encodeURIComponent(q));
  const url = base + pathFn(query || '');
  const key = 'search:' + site.id + ':' + (query || '') + ':' + url;
  return cached(key, async () => {
    let items = await searchViaAxios(site, base, url);
    if (items.length >= 1) return items;

    if (!query) {
      const homeItems = await searchViaAxios(site, base, base + '/');
      if (homeItems.length > items.length) items = homeItems;
      if (items.length >= 1) return items;
    }

    const qEnc = encodeURIComponent(query || '');
    const altPaths = ['/?s=' + qEnc, '/search?q=' + qEnc, '/search/' + qEnc, '/?search=' + qEnc];
    for (const alt of altPaths) {
      const altUrl = base + alt;
      if (altUrl === url) continue;
      const altItems = await searchViaAxios(site, base, altUrl);
      if (altItems.length > items.length) items = altItems;
      if (items.length >= 1) return items;
    }

    try {
      console.log('[search:' + site.id + '] axios empty, trying puppeteer');
      items = await searchViaPuppeteer(site, url);
    } catch (err) {
      console.log('[search:' + site.id + '] puppeteer fallback failed:', err.message);
    }
    return items;
  });
}

async function searchViaPuppeteer(site, url) {
  return withPage(async (page) => {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    } catch (_) {
      return [];
    }
    await new Promise((r) => setTimeout(r, IS_VISIBLE ? 6000 : 3000));
    const html = await page.content();
    return parseSearchHtml(site, new URL(page.url()).origin, html, page.url());
  });
}

async function searchViaAxios(site, base, url) {
  try {
    const res = await http.get(url);
    if (res.status >= 400) return [];
    return parseSearchHtml(site, base, res.data, url);
  } catch (_) { return []; }
}

function pickBestPoster($, $card, $a, pageUrl, base) {
  const imgs = [];
  $card.find('img').each((_i, el) => imgs.push($(el)));
  $a.find('img').each((_i, el) => imgs.push($(el)));

  for (const $img of imgs) {
    let src =
      $img.attr('data-src') ||
      $img.attr('data-lazy-src') ||
      $img.attr('data-original') ||
      $img.attr('data-url') ||
      $img.attr('src') ||
      '';
    if (!src && ($img.attr('data-srcset') || $img.attr('srcset'))) {
      src = ($img.attr('data-srcset') || $img.attr('srcset')).split(',')[0].trim().split(/\s+/)[0];
    }
    if (!src || src.startsWith('data:')) continue;
    if (/^\/\//.test(src)) src = 'https:' + src;
    const abs = absoluteUrl(pageUrl || base, src);
    if (!abs || BAD_IMG_RE.test(abs)) continue;

    const w = parseInt($img.attr('width') || '0', 10);
    const h = parseInt($img.attr('height') || '0', 10);
    if ((w > 0 && w < 80) || (h > 0 && h < 80)) continue;

    const alt = ($img.attr('alt') || '').trim();
    if (BAD_IMG_RE.test(alt)) continue;
    return abs;
  }
  return null;
}

function pickBestTitle($card, $a, $heading, absUrl) {
  const candidates = [
    $heading.attr('title'),
    $heading.text(),
    $card.find('img').first().attr('alt'),
    $a.attr('title'),
    $a.text(),
    slugTitleFromUrl(absUrl),
  ];
  for (const raw of candidates) {
    const cleaned = cleanTitleText(raw);
    if (!cleaned || cleaned.length < 2) continue;
    if (BAD_TITLE_RE.test(cleaned)) continue;
    return cleaned;
  }
  return '';
}

function parseSearchHtml(site, base, html, pageUrl) {
  const $ = cheerio.load(html);
  const items = [];
  const seen = new Set();

  const movieUrlRe = /\/movie\/\d+|\/page-\d+|\/(?:movies?|series|tv|shows?|film|watch|video|episode|ep)\/[^\/]+/i;
  const push = (href, title, poster) => {
    const abs = absoluteUrl(pageUrl || base, href);
    if (!abs || !sameHost(abs, base)) return;
    if (/\/search|\/category|\/tag|\/page\/|\?s=/.test(abs)) return;
    if (!movieUrlRe.test(abs)) return;
    if (seen.has(abs)) return;
    const clean = cleanTitleText(title) || slugTitleFromUrl(abs);
    if (!clean || clean.length < 2 || BAD_TITLE_RE.test(clean)) return;
    seen.add(abs);
    items.push({ pageUrl: abs, title: clean, poster: poster || null });
  };

  const containers = site.searchItem ? $(site.searchItem) : null;
  if (containers && containers.length) {
    containers.each((_i, el) => {
      const $el = $(el);
      const a = $el.find(site.searchLink || 'a[href]').first();
      const href = a.attr('href');
      const abs = absoluteUrl(pageUrl || base, href);
      const title = site.searchTitle
        ? $el.find(site.searchTitle).first().text()
        : pickBestTitle($el, a, $el.find('h1,h2,h3,h4').first(), abs);
      const poster = site.searchPoster
        ? ($el.find(site.searchPoster).first().attr('data-src') || $el.find(site.searchPoster).first().attr('src'))
        : pickBestPoster($, $el, a, pageUrl, base);
      push(href, title, poster);
    });
    return items.slice(0, 60);
  }

  $('a[href]').each((_i, el) => {
    const $a = $(el);
    const href = $a.attr('href');
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;

    const abs = absoluteUrl(pageUrl || base, href);
    if (!abs || !sameHost(abs, base) || !movieUrlRe.test(abs) || seen.has(abs)) return;

    let $card = $a.closest('article, .movie-card, .post, .item, .card, li, .entry, .movie');
    if (!$card.length) $card = $a.parent();
    const $heading = $card.find('h1, h2, h3, h4, .title, .movie-title, .entry-title').first();

    const title = pickBestTitle($card, $a, $heading, abs);
    const poster = pickBestPoster($, $card, $a, pageUrl, base);
    push(href, title, poster);
  });

  return items.slice(0, 60);
}

// ---------------------------------------------------------------------------
// FILE HOST RESOLVERS
// ---------------------------------------------------------------------------
function isGdriveUrl(url) { return /drive\.google\.com|drive\.usercontent\.google\.com|docs\.google\.com/i.test(url); }
function isGofileUrl(url) { return /gofile\.io/i.test(url); }
function isBrowserHostUrl(url) { return /dotflix\.|streamtape\.|doodstream\.|dood\.|filemoon\.|streamlare\.|mp4upload\./i.test(url); }
function isPixeldrainUrl(url) { return /pixeldrain\.(com|dev)/i.test(url); }
function isSocialUrl(url) {
  try { return SOCIAL_HOST_RE.test(new URL(url).hostname); }
  catch (_) { return SOCIAL_HOST_RE.test(url); }
}

function addDirect(found, url, extra) {
  if (!url || found.has(url)) return;
  found.set(url, Object.assign({
    url, quality: '', size: '', sizeBytes: 0, host: '', sourceSite: '', rawText: '', viaContentType: false,
  }, extra || {}));
}

async function resolveGdrive(url, found) {
  const m = url.match(/(?:\/file\/d\/|[?&]id=)([a-zA-Z0-9_-]{20,})/);
  if (!m) return;
  const fileId = m[1];
  const direct = 'https://drive.google.com/uc?export=download&id=' + fileId;
  addDirect(found, direct, { host: 'drive.google.com', viaContentType: true });
  addDirect(found, 'https://drive.usercontent.google.com/download?id=' + fileId + '&export=download', { host: 'drive.google.com', viaContentType: true });
}

async function resolveGofile(url, found, responseHosts) {
  const segs = url.split('?')[0].split('/').filter(Boolean);
  const contentId = segs[segs.length - 1] || null;
  if (!contentId) return;
  try {
    const api = await axios.get('https://api.gofile.io/contents/' + contentId, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      timeout: 10000,
      validateStatus: () => true,
    });
    const data = api.data && api.data.data;
    if (data) {
      let foundAny = false;
      const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.link && typeof node.link === 'string' && /^https?:\/\//.test(node.link)) {
          addDirect(found, node.link, { host: 'gofile.io', viaContentType: true });
          foundAny = true;
        }
        if (node.children) Object.values(node.children).forEach(walk);
      };
      walk(data);
      if (foundAny) return;
    }
  } catch (_) {}
  await resolveViaBrowserClicks(url, found, responseHosts);
}

function bytesToLabel(n) {
  n = Number(n) || 0;
  if (!n) return '';
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

async function resolvePixeldrain(url, found) {
  const m = url.match(/\/u\/([a-zA-Z0-9]+)/);
  if (!m) return;
  const id = m[1];
  let sizeLabel = '';
  let sizeBytes = 0;
  try {
    const info = await axios.get('https://pixeldrain.com/api/file/' + id + '/info', {
      headers: { 'User-Agent': UA },
      timeout: 8000,
      validateStatus: () => true,
    });
    if (info.status === 200 && info.data && info.data.size) {
      sizeBytes = Number(info.data.size) || 0;
      sizeLabel = bytesToLabel(sizeBytes);
    }
  } catch (_) {}
  addDirect(found, 'https://pixeldrain.com/api/file/' + id, {
    host: 'pixeldrain.com', viaContentType: true, size: sizeLabel, sizeBytes,
  });
}

function rot13(str) {
  return str.replace(/[a-zA-Z]/g, (c) => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
}
function b64decode(s) {
  try { return Buffer.from(s, 'base64').toString('utf8'); } catch { return ''; }
}

async function resolveHubCloud(url, found, responseHosts) {
  const headers = { 'User-Agent': UA, Referer: url };
  let hostname = 'unknown';
  try { hostname = new URL(url).hostname; responseHosts.add(hostname); } catch (_) {}
  if (hostTooManyFailures(hostname)) return;

  const hubGet = async (u, h, ms) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms || 10000);
    try {
      return await axios.get(u, { headers: h, timeout: ms || 10000, validateStatus: () => true, signal: controller.signal });
    } finally { clearTimeout(timer); }
  };

  const current = url.replace('hubcloud.ink', 'hubcloud.dad').replace('hubcloud.cx', 'hubcloud.dad');
  let html = '';
  try { html = String((await hubGet(current, headers, 10000)).data || ''); } catch (_) { return; }
  if (!html || html.length > 500000) return;

  let intermediate = html.match(/https?:\/\/gadgetsweb\.xyz\/\?id=[^"'\s<>]+/i)?.[0]
    || html.match(/https?:\/\/gamerxyt\.com\/hubcloud\.php\?[^"'\s<>]+/i)?.[0];
  if (!intermediate) {
    const dl = cheerio.load(html)('a[href*="/download"], a[href*="/drive/"]').first().attr('href');
    if (dl) intermediate = absoluteUrl(url, dl);
  }
  if (!intermediate) return;

  let interHtml = '';
  try { interHtml = String((await hubGet(intermediate, { ...headers, Referer: current }, 10000)).data || ''); } catch (_) { return; }

  for (const u of collectUrls(interHtml)) {
    if (!SOCIAL_HOST_RE.test(u)) addDirect(found, u, { host: parseHost(u), viaContentType: true });
  }

  const $i = cheerio.load(interHtml);
  const mirrors = [];
  $i('a[href]').each((_, el) => {
    const href = $i(el).attr('href') || '';
    if (/download|fsl|buzz|10gbps|server/i.test($i(el).text() || '') || /\.(mkv|mp4|m3u8)/i.test(href)) {
      const abs = absoluteUrl(intermediate, href);
      if (abs) mirrors.push(abs);
    }
  });
  for (const mirror of mirrors.slice(0, 5)) {
    try {
      const loc = (await hubGet(mirror, { ...headers, Referer: intermediate }, 8000)).headers['location'];
      if (loc && /^https?:\/\//.test(loc)) addDirect(found, loc, { host: parseHost(loc), viaContentType: true });
    } catch (_) {}
  }

  const tokenMatch = interHtml.match(/"(?:data|token|url)"\s*:\s*"([A-Za-z0-9+/=]{20,})"/);
  if (tokenMatch) {
    let token = tokenMatch[1];
    for (let i = 0; i < 3; i++) {
      const d = b64decode(token);
      if (!d) break;
      token = d;
      const cand = rot13(token).match(/https?:\/\/[^"'\s<>]+/)?.[0] || token.match(/https?:\/\/[^"'\s<>]+/)?.[0];
      if (cand) { addDirect(found, cand, { host: parseHost(cand), viaContentType: true }); break; }
    }
  }
}

async function resolveViaBrowserClicks(url, found, responseHosts) {
  const entrySize = found.size;
  let hostname = 'unknown';
  try { hostname = new URL(url).hostname; } catch (_) {}
  if (/dotflix\.website$/i.test(hostname) && process.env.BROWSERLESS_RESIDENTIAL !== '1') return;

  await withPage(async (page) => {
    page.on('response', async (resp) => {
      try {
        const u = resp.url();
        const ct = (resp.headers()['content-type'] || '').toLowerCase();
        if (u.startsWith('blob:') || u.startsWith('data:')) return;
        try { responseHosts.add(new URL(u).hostname); } catch (_) {}

        const isMedia = /\.m3u8|\.mpd/i.test(u) || ct.includes('mpegurl') || ct.includes('dash+xml')
          || ((ct.startsWith('video/') || ct.includes('octet-stream')) && !isStaticAsset(u));
        if (isMedia) { addDirect(found, u, { host: hostname, viaContentType: true }); return; }

        if (ct.includes('json') || ct.includes('html')) {
          const body = await resp.text().catch(() => '');
          if (body && body.length < 400000) {
            for (const vu of collectUrls(body)) {
              if (!SOCIAL_HOST_RE.test(vu)) addDirect(found, vu, { host: hostname, viaContentType: true });
            }
          }
        }
      } catch (_) {}
    });

    try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (_) { return; }
    await new Promise((r) => setTimeout(r, INITIAL_WAIT_MS));

    for (let round = 0; round < 2; round++) {
      const clicked = await page.evaluate(() => {
        let n = 0;
        for (const el of document.querySelectorAll('a, button, [role="button"]')) {
          const t = (el.textContent || '').toLowerCase().trim();
          const h = (el.getAttribute('href') || '').toLowerCase();
          if (t.includes('download') || t.includes('play') || t.includes('stream') ||
              t.includes('watch') || t.includes('click here') || t.includes('continue') ||
              h.includes('download') || h.includes('play')) {
            try { el.click(); n++; } catch (_) {}
          }
        }
        return n;
      }).catch(() => 0);
      if (found.size > entrySize) break;
      await new Promise((r) => setTimeout(r, clicked > 0 ? POST_CLICK_WAIT_MS : 2500));
    }

    const fullHtml = await page.content().catch(() => '');
    for (const u of collectUrls(fullHtml)) {
      if (!SOCIAL_HOST_RE.test(u)) addDirect(found, u, { host: hostname });
    }
  });
}

// ---------------------------------------------------------------------------
// DOWNLOAD LINKS
// ---------------------------------------------------------------------------
function collectDownloadLinks(html, pageUrl) {
  const $ = cheerio.load(html);
  const out = [];
  const seen = new Set();

  const add = (href, text) => {
    if (!href || href.startsWith('javascript:') || href.startsWith('#') || SOCIAL_HOST_RE.test(href)) return;
    const abs = absoluteUrl(pageUrl, href);
    if (!abs || seen.has(abs) || SOCIAL_HOST_RE.test(abs)) return;
    if (SOCIAL_PATH_RE.test(abs) && !FILE_HOSTS.test(abs)) return;
    seen.add(abs);
    out.push({ url: abs, text: stripTags(text) });
  };

  $('a[href]').each((_i, el) => {
    const $a = $(el);
    const href = $a.attr('href') || '';
    if (SOCIAL_HOST_RE.test(href)) return;

    let text = $a.text() || '';
    const $p = $a.parent();
    if ($p.length) {
      const pt = $p.text();
      if (pt.length > text.length && pt.length < text.length + 220 &&
          /(\d+(\.\d+)?\s*(GB|MB|TB)|(\d{3,4}[pi]|4K|2K))/i.test(pt)) {
        text = pt;
      }
    }
    if (SOCIAL_TEXT_RE.test(text) && !FILE_HOSTS.test(href)) return;
    if (SOCIAL_PATH_RE.test(href) && !FILE_HOSTS.test(href)) return;

    const combined = (href + ' ' + text).toLowerCase();
    if (FILE_HOSTS.test(href) || $a.attr('download') !== undefined ||
        /download|watch|play|stream|embed|video|gb|mb|tb|1080p|720p|480p|4k/i.test(combined)) {
      add(href, text);
    }
  });

  for (const u of collectUrls(html)) if (!SOCIAL_HOST_RE.test(u)) add(u, 'Direct');
  return out.slice(0, 30);
}

function extractIframes(html, baseUrl) {
  const $ = cheerio.load(html);
  const iframes = [];
  $('iframe[src]').each((_i, el) => {
    const s = $(el).attr('src') || $(el).attr('data-src');
    if (s) {
      const a = absoluteUrl(baseUrl, s);
      if (a && !SOCIAL_HOST_RE.test(a)) iframes.push(a);
    }
  });
  return iframes;
}

async function resolveDownload(url, found, responseHosts, depth = 0) {
  if (depth > 2 || isSocialUrl(url)) return;
  if (VIDEO_EXT_RE.test(url)) { addDirect(found, url, { host: parseHost(url) }); return; }
  try { responseHosts.add(new URL(url).hostname); } catch (_) {}

  if (isGdriveUrl(url)) { await resolveGdrive(url, found); return; }
  if (isGofileUrl(url)) { await resolveGofile(url, found, responseHosts); return; }
  if (isPixeldrainUrl(url)) { await resolvePixeldrain(url, found); return; }
  if (/hubcloud\./i.test(url)) { await resolveHubCloud(url, found, responseHosts); return; }
  if (isBrowserHostUrl(url)) { await resolveViaBrowserClicks(url, found, responseHosts); return; }

  const beforeSize = found.size;
  try {
    const res = await http.get(url);
    if (res.status < 400) {
      const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) || url;
      if (VIDEO_EXT_RE.test(finalUrl)) { addDirect(found, finalUrl, { host: parseHost(finalUrl) }); return; }
      if (/\/login|\/signin|\/sign-in|\/auth|\/account|\/premium|\/register/i.test(finalUrl)) return;

      const ct = (res.headers['content-type'] || '').toLowerCase();
      if ((ct.startsWith('video/') || ct.includes('octet-stream')) && !isStaticAsset(finalUrl)) {
        addDirect(found, finalUrl, { host: parseHost(finalUrl), viaContentType: true });
        return;
      }

      const html = String(res.data || '');
      if (html.length > 20) {
        for (const u of collectUrls(html)) if (!SOCIAL_HOST_RE.test(u)) addDirect(found, u, { host: parseHost(u) });
        for (const ifUrl of extractIframes(html, finalUrl).slice(0, 3)) {
          await resolveDownload(ifUrl, found, responseHosts, depth + 1);
          if (found.size > beforeSize) return;
        }
      }
    }
  } catch (_) {}

  if (found.size === beforeSize) {
    await resolveViaBrowserClicks(url, found, responseHosts);
  }
}

async function extractStreams(pageUrl, site, forceFresh) {
  const key = 'streams:' + pageUrl;
  const run = async () => {
    const found = new Map();
    const responseHosts = new Set();
    const externalLinks = [];
    const externalSeen = new Set();

    let movieHtml = '';
    try {
      const res = await http.get(pageUrl);
      if (res.status < 400) movieHtml = String(res.data || '');
    } catch (_) {}

    for (const u of collectUrls(movieHtml)) {
      if (!SOCIAL_HOST_RE.test(u)) addDirect(found, u, { sourceSite: site.name, host: parseHost(u), rawText: pageUrl });
    }

    let dls = collectDownloadLinks(movieHtml, pageUrl);
    const movieId = pageUrl.match(/\/(\d+)\//)?.[1];
    if (movieId && dls.length > 0) {
      const scoped = dls.filter((d) => d && d.url && (FILE_HOSTS.test(d.url) || d.url.includes('/' + movieId + '/')));
      if (scoped.length > 0) dls = scoped;
    }

    for (const dl of dls.slice(0, 20)) {
      const info = {
        quality: parseQuality(dl.text) || parseQuality(dl.url),
        size: parseSizeLabel(dl.text),
        sizeBytes: parseSizeBytes(dl.text),
        host: parseHost(dl.url),
        rawText: dl.text || dl.url,
      };

      const beforeKeys = new Set(found.keys());
      try { await resolveDownload(dl.url, found, responseHosts, 0); } catch (_) {}

      const newKeys = [...found.keys()].filter((k) => {
        if (beforeKeys.has(k)) return false;
        const entry = found.get(k);
        return VIDEO_EXT_RE.test(k) || (entry && entry.viaContentType);
      });

      if (newKeys.length === 0) {
        if (!externalSeen.has(dl.url)) {
          externalSeen.add(dl.url);
          externalLinks.push(Object.assign({ externalUrl: dl.url, sourceSite: site.name }, info));
        }
      } else {
        for (const k of newKeys) {
          const entry = found.get(k);
          if (!entry) continue;
          if (!entry.quality) entry.quality = info.quality;
          if (!entry.size) entry.size = info.size;
          if (!entry.sizeBytes) entry.sizeBytes = info.sizeBytes;
          if (!entry.host) entry.host = info.host;
          if (!entry.rawText) entry.rawText = info.rawText;
          if (!entry.sourceSite) entry.sourceSite = site.name;
        }
      }
    }

    const streams = [];
    const seenFinal = new Set();
    for (const [url, entry] of found.entries()) {
      const isVideo = VIDEO_EXT_RE.test(url) || (entry && entry.viaContentType);
      if (!isVideo || url.startsWith('blob:') || isStaticAsset(url) || seenFinal.has(url)) continue;
      seenFinal.add(url);
      streams.push(attachReleaseMeta({
        url,
        quality: entry.quality || '',
        size: entry.size || '',
        sizeBytes: entry.sizeBytes || 0,
        host: entry.host || '',
        sourceSite: entry.sourceSite || site.name,
        rawText: entry.rawText || '',
      }, `${entry.rawText || ''} ${site.name} ${url}`));
    }

    for (const ext of externalLinks) {
      if (seenFinal.has(ext.externalUrl)) continue;
      seenFinal.add(ext.externalUrl);
      streams.push(attachReleaseMeta({
        externalUrl: ext.externalUrl,
        quality: ext.quality || '',
        size: ext.size || '',
        sizeBytes: ext.sizeBytes || 0,
        host: ext.host || '',
        sourceSite: ext.sourceSite || site.name,
        rawText: ext.rawText || '',
      }, `${ext.rawText || ''} ${site.name} ${ext.externalUrl}`));
    }

    return { streams, responseHosts: [...responseHosts] };
  };
  if (forceFresh) return run();
  return cached(key, run);
}

module.exports = { searchSite, extractStreams, http, cached, getBrowser, closeBrowser, clearCache };
