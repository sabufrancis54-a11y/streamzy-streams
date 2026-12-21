'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const puppeteerCore = require('puppeteer');
const resolver = require('./resolver');
const path = require('path');
const fs = require('fs');

puppeteer.use(StealthPlugin());

// Change this ONE line if Chrome is under "Program Files (x86)" or you use Edge
const os = require('os');
const puppeteerExec = require('puppeteer'); // add at top if not already there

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

function collectUrls(html) {
  const out = new Set();
  for (const re of [HLS_RE, MP4_RE]) {
    let m;
    while ((m = re.exec(html)) !== null) out.add(m[0].replace(/&amp;/g, '&'));
  }
  const escRe = /"(file|src|url|source|stream|link|video_url|videoUrl|hls|hls_url|hlsUrl|playlist|manifest|contentUrl|download|videoLink)"\s*:\s*"(https?:\\?\/\\?\/[^"]+?)"/gi;
  let em;
  while ((em = escRe.exec(html)) !== null) {
    const key = em[1];
    const u = em[2].replace(/\\\//g, '/').replace(/&amp;/g, '&');
    if (VIDEO_EXT_RE.test(u) || /hls|manifest|playlist|video/i.test(key)) out.add(u);
  }
  return [...out];
}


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


// ── HubCloud failure circuit breaker ──
const _hostFailures = new Map();
function hostTooManyFailures(host) {
  return (_hostFailures.get(host) || 0) >= 3;
}
function recordHostFailure(host) {
  _hostFailures.set(host, (_hostFailures.get(host) || 0) + 1);
  setTimeout(() => {
    const cur = _hostFailures.get(host) || 0;
    if (cur <= 1) _hostFailures.delete(host);
    else _hostFailures.set(host, cur - 1);
  }, 5 * 60 * 1000);
}
// ---------------------------------------------------------------------------
// Browser pool
// ---------------------------------------------------------------------------
let _browser = null;
async function getBrowser() {
  if (_browser && _browser.isConnected()) return _browser;

  const token = process.env.BROWSERLESS_TOKEN;
  if (!token) throw new Error('BROWSERLESS_TOKEN env var is not set');

  // Use residential proxy only if you're being blocked; it costs extra units
const params = new URLSearchParams({
  token,
  solveCaptchas: 'true',
  timeout: '120000', // Free plan max session is 2 min; above that returns 400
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
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,/;q=0.8',
    });
    return await fn(page);
  } finally {
    try { await page.close(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// URL helpers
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

const FILE_HOSTS = /hubcloud|dotflix|gofile|drive\.google|drive\.usercontent|drive\.googleusercontent|pixeldrain|streamtape|dood|filemoon|mega\.nz|mediafire|1fichier|streamlare|mp4upload/i;

const STATIC_ASSET_RE = /\.(woff2?|ttf|otf|eot|css|js|png|jpe?g|gif|svg|webp|ico|html?|json|xml|txt|zip|rar|7z|tar|gz)(\?|$)/i;

function isStaticAsset(url) {
  if (!url) return false;
  if (STATIC_ASSET_RE.test(url)) return true;
  if (/font[-_]?awesome|fonts\/fa-/i.test(url)) return true;
  return false;
}

function collectUrls(html) {
  const out = new Set();
  for (const re of [HLS_RE, MP4_RE]) {
    let m;
    while ((m = re.exec(html)) !== null) out.add(m[0].replace(/&amp;/g, '&'));
  }
   const escRe = /"(file|src|url|source|stream|link|video_url|videoUrl|hls|hls_url|hlsUrl|playlist|manifest|contentUrl|download|videoLink)"\s*:\s*"(https?:\\?\/\\?\/[^"]+?)"/gi;
  let em;
  while ((em = escRe.exec(html)) !== null) {
    const u = em[1].replace(/\\\//g, '/');
     if (VIDEO_EXT_RE.test(u) || /hls|manifest|playlist|video/i.test(em[1])) out.add(u);
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Quality + size parsing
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

// ---------------------------------------------------------------------------
// SEARCH
// ---------------------------------------------------------------------------
async function searchSite(site, query) {
  const base = await resolver.resolve(site);
  const pathFn = site.searchPath || ((q) => '/?s=' + encodeURIComponent(q));
  const url = base + pathFn(query || '');
  const key = 'search:' + site.id + ':' + url;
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

    // Last resort: puppeteer (JS-rendered search)
    try {
      console.log('[search:' + site.id + '] axios empty, trying puppeteer');
      items = await searchViaPuppeteer(site, url);
      if (items.length >= 1) return items;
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
    } catch (err) {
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
    const clean = cleanTitleText(title);
    if (!clean || clean.length < 2) return;
    seen.add(abs);
    items.push({ pageUrl: abs, title: clean, poster: poster || null });
  };

  const containers = site.searchItem ? $(site.searchItem) : null;
  if (containers && containers.length) {
    containers.each((_i, el) => {
      const $el = $(el);
      const a = $el.find(site.searchLink || 'a[href]').first();
      const href = a.attr('href');
      const title = site.searchTitle ? $el.find(site.searchTitle).first().text() : a.text();
      const img = $el.find(site.searchPoster || 'img').first();
      const poster = img.attr('data-src') || img.attr('data-lazy-src') || img.attr('src');
      push(href, title, poster);
    });
    return items.slice(0, 40);
  }

  $('a[href]').each((_i, el) => {
    const $a = $(el);
    const href = $a.attr('href');
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;

    const abs = absoluteUrl(pageUrl || base, href);
    if (!abs || !sameHost(abs, base)) return;
    if (!movieUrlRe.test(abs)) return;
    if (seen.has(abs)) return;

    let $card = $a.closest('article, .movie-card, .post, .item, .card, li, .entry, .movie');
    if (!$card.length) {
      let $cur = $a;
      for (let i = 0; i < 4; i++) {
        $cur = $cur.parent();
        if (!$cur.length) break;
        if ($cur.find('img').length || $cur.find('h1, h2, h3, h4').length) {
          $card = $cur;
          break;
        }
      }
    }
    if (!$card.length) $card = $a.parent();
    if (!$card.length) $card = $a;

    const $heading = $card.find('h1, h2, h3, h4, .title, .movie-title, .entry-title').first();
    let $img = $card.find('img').first();
    if (!$img.length) $img = $a.find('img').first();

    if (!$heading.length && !$img.length && !$a.text().trim()) return;

    let title = '';
    if ($heading.length) title = $heading.text();
    if (!title) title = $a.text();
    if (!title && $img.length) title = $img.attr('alt') || '';

    let poster = null;
    if ($img.length) {
      poster = $img.attr('data-src')
            || $img.attr('data-lazy-src')
            || $img.attr('data-original')
            || $img.attr('data-url')
            || $img.attr('src');
      if (poster && !/^https?:\/\//.test(poster)) {
        if (/^\/\//.test(poster)) poster = 'https:' + poster;
        else poster = absoluteUrl(pageUrl || base, poster);
      }
    }

    push(href, title, poster);
  });

  return items.slice(0, 40);
}

// ---------------------------------------------------------------------------
// FILE HOST RESOLVERS
// ---------------------------------------------------------------------------
function isGdriveUrl(url) { return /drive\.google\.com|drive\.usercontent\.google\.com|docs\.google\.com/i.test(url); }
function isGofileUrl(url) { return /gofile\.io/i.test(url); }
function isBrowserHostUrl(url) { return /dotflix\.|streamtape\.|doodstream\.|dood\.|filemoon\.|streamlare\.|mp4upload\./i.test(url); }
function isSocialUrl(url) {
  try { return SOCIAL_HOST_RE.test(new URL(url).hostname); }
  catch (_) { return SOCIAL_HOST_RE.test(url); }
}

function addDirect(found, url, extra) {
  if (!url || found.has(url)) return;
  found.set(url, Object.assign({
    url: url, quality: '', size: '', sizeBytes: 0, host: '', sourceSite: '', viaContentType: false,
  }, extra || {}));
}

async function resolveGdrive(url, found) {
  const m = url.match(/(?:\/file\/d\/|[?&]id=)([a-zA-Z0-9_-]{20,})/);
  if (!m) return;
  const fileId = m[1];
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

  // 1. Try direct link with confirm=yes (works for some files)
  const direct = 'https://drive.google.com/uc?export=download&id=' + fileId;
  addDirect(found, direct, { host: 'drive.google.com', viaContentType: true });
  addDirect(found, 'https://drive.usercontent.google.com/download?id=' + fileId + '&export=download', { host: 'drive.google.com', viaContentType: true });

  // 2. Check if it's a large-file interstitial; parse confirm token
  try {
    const r = await axios.get(direct, {
      headers: { 'User-Agent': UA },
      timeout: 10000,
      validateStatus: () => true,
      maxRedirects: 5,
    });
    const ct = (r.headers['content-type'] || '').toLowerCase();
    if (ct.includes('html')) {
      const html = String(r.data || '');
      // token appears in: confirm=TOKEN&id=... or name="confirm" value="TOKEN"
      const tokenMatch = html.match(/confirm=([a-zA-Z0-9_-]+)&(?:amp;)?id=/)
        || html.match(/name="confirm"\s+value="([^"]+)"/)
        || html.match(/[?&]confirm=([a-zA-Z0-9_-]{20,})/);
      if (tokenMatch && tokenMatch[1]) {
        const token = tokenMatch[1];
        const confirmed = 'https://drive.google.com/uc?export=download&confirm=' + token + '&id=' + fileId;
        addDirect(found, confirmed, { host: 'drive.google.com', viaContentType: true });
        console.log('[gdrive] confirm token found:', token.slice(0, 12) + '...');
      }
    }
  } catch (e) {
    // ignore
  }

  console.log('[gdrive] resolved file id:', fileId);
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
    const data = api.data;
    if (data && data.data) {
      let foundAny = false;
      const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.link && typeof node.link === 'string' && /^https?:\/\//.test(node.link)) {
          addDirect(found, node.link, { host: 'gofile.io', viaContentType: true });
          foundAny = true;
        }
        if (node.children) Object.values(node.children).forEach(walk);
      };
      walk(data.data);
      if (foundAny) return;
    }
  } catch (err) {
    console.error('[gofile] api:', err.message);
  }

  await resolveViaBrowserClicks(url, found, responseHosts);
}

function isPixeldrainUrl(url) { return /pixeldrain\.(com|dev)/i.test(url); }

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
  const streamUrl = 'https://pixeldrain.com/api/file/' + id;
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
  addDirect(found, streamUrl, {
    host: 'pixeldrain.com',
    viaContentType: true,
    size: sizeLabel,
    sizeBytes: sizeBytes,
  });
  console.log('[pixeldrain] resolved:', id, 'size:', sizeLabel || 'unknown');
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
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  const headers = { 'User-Agent': UA, 'Referer': url };
  let hostname = 'unknown';
  try { hostname = new URL(url).hostname; responseHosts.add(hostname); } catch (_) {}
  console.log('[hubcloud] starting:', url.slice(0, 100));

  // Circuit breaker: if this host failed 3+ times recently, skip it
  if (hostTooManyFailures(hostname)) {
    console.log('[hubcloud] circuit OPEN — skipping ' + hostname);
    return;
  }

  // Hard timeout via AbortController — even DNS/TCP-connect hangs will be aborted
  const hubGet = async (u, h, ms) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms || 10000);
    try {
      return await axios.get(u, {
        headers: h,
        timeout: ms || 10000,
        validateStatus: () => true,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  // Step 1: HubCloud domain swap
  let current = url.replace('hubcloud.ink', 'hubcloud.dad').replace('hubcloud.cx', 'hubcloud.dad');
  let html = '';
  try {
    const r = await hubGet(current, headers, 10000);
    html = String(r.data || '');
  } catch (e) {
    console.log('[hubcloud] landing failed:', e.message);
    return;
  }

  // Sanity check: don't process giant responses
  if (html.length > 500000) {
    console.log('[hubcloud] response too large (' + html.length + ' chars), skipping');
    return;
  }
  if (!html) {
    console.log('[hubcloud] empty response from', current.slice(0, 100));
    return;
  }

  // Step 2: Extract gadgetsweb/gamerxyt intermediate link
  let intermediate = html.match(/https?:\/\/gadgetsweb\.xyz\/\?id=[^"'\s<>]+/i)?.[0]
    || html.match(/https?:\/\/gamerxyt\.com\/hubcloud\.php\?[^"'\s<>]+/i)?.[0];

  if (!intermediate) {
    const $ = cheerio.load(html);
    const dl = $('a[href*="/download"], a[href*="/drive/"]').first().attr('href');
    if (dl) intermediate = absoluteUrl(url, dl);
  }
  if (!intermediate) {
    console.log('[hubcloud] no intermediate link found in response');
    return;
  }

  // Step 3: Fetch intermediate
  let interHtml = '';
  try {
    const r = await hubGet(intermediate, { ...headers, Referer: current }, 10000);
    interHtml = String(r.data || '');
  } catch (e) {
    console.log('[hubcloud] intermediate failed:', e.message);
    return;
  }

  // Step 4: Token decode
  let decodedUrl = null;
  const tokenMatch = interHtml.match(/"(?:data|token|url)"\s*:\s*"([A-Za-z0-9+/=]{20,})"/);
  if (tokenMatch) {
    let token = tokenMatch[1];
    for (let i = 0; i < 3; i++) {
      const d = b64decode(token);
      if (!d) break;
      token = d;
      const r13 = rot13(token);
      if (/https?:\/\//.test(r13)) { decodedUrl = r13.match(/https?:\/\/[^"'\s<>]+/)?.[0]; break; }
      if (/https?:\/\//.test(token)) { decodedUrl = token.match(/https?:\/\/[^"'\s<>]+/)?.[0]; break; }
    }
  }

  // Step 5: Scan HTML directly
  for (const u of collectUrls(interHtml)) {
    if (!SOCIAL_HOST_RE.test(u) && !found.has(u)) {
      addDirect(found, u, { host: parseHost(u), viaContentType: true, sourceSite: 'HubCloud' });
      console.log('[hubcloud] captured html:', u.slice(0, 120));
    }
  }

  // Step 6: Follow mirror redirects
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
      const res = await hubGet(mirror, { ...headers, Referer: intermediate }, 8000);
      const loc = res.headers['location'];
      if (loc && /^https?:\/\//.test(loc) && !found.has(loc)) {
        addDirect(found, loc, { host: parseHost(loc), viaContentType: true, sourceSite: 'HubCloud' });
        console.log('[hubcloud] captured redirect:', loc.slice(0, 120));
      }
    } catch (_) {}
  }

  if (decodedUrl && !found.has(decodedUrl)) {
    addDirect(found, decodedUrl, { host: parseHost(decodedUrl), viaContentType: true, sourceSite: 'HubCloud' });
    console.log('[hubcloud] captured decoded token:', decodedUrl.slice(0, 120));
  }

  console.log('[hubcloud] done');
}

async function resolveViaBrowserClicks(url, found, responseHosts) {
  const entrySize = found.size;
  let hostname = 'unknown';
  try { hostname = new URL(url).hostname; } catch (_) {}
  console.log('[browser] opening', hostname);

  // Skip dotflix sessions when residential proxy is not enabled — Turnstile will never solve
  const useResidential = process.env.BROWSERLESS_RESIDENTIAL === '1';
  if (/dotflix\.website$/i.test(hostname) && !useResidential) {
    console.log('[browser] skipping dotflix (no residential proxy): ' + hostname);
    return;
  }

  await withPage(async (page) => {
      page.on('response', async (resp) => {
      try {
        const u = resp.url();
        const ct = (resp.headers()['content-type'] || '').toLowerCase();
        if (u.startsWith('blob:') || u.startsWith('data:')) {
          console.log('[NET] blob/data:', u.slice(0, 120));
          return;
        }
        try { responseHosts.add(new URL(u).hostname); } catch (_) {}
        console.log('[NET]', resp.status(), ct.split(';')[0], u.slice(0, 150));

        if (/challenges\.cloudflare\.com|turnstile|cf-chl/i.test(u)) {
          console.log('[browser] CLOUDFLARE CHALLENGE on ' + hostname);
        }

        const isHls = /\.m3u8/i.test(u) || ct.includes('mpegurl');
        const isDash = /\.mpd/i.test(u) || ct.includes('dash+xml');
        const isVideoCt = ct.startsWith('video/') || ct.includes('octet-stream');
        const isStatic = isStaticAsset(u);

        if (isHls || isDash) {
          addDirect(found, u, { host: hostname, viaContentType: true });
          console.log('[browser] captured HLS/DASH:', u.slice(0, 120));
          return;
        }
        if (isVideoCt && !isStatic) {
          addDirect(found, u, { host: hostname, viaContentType: true });
          console.log('[browser] captured video:', u.slice(0, 120));
          return;
        }

        if (ct.includes('json')) {
          const body = await resp.text().catch(() => '');
          if (body && body.length < 200000) {
            for (const vu of collectUrls(body)) {
              if (!SOCIAL_HOST_RE.test(vu)) {
                addDirect(found, vu, { host: hostname, viaContentType: true });
                console.log('[browser] captured from JSON:', vu.slice(0, 120));
              }
            }
          }
          return;
        }

        if (ct.includes('html')) {
          const body = await resp.text().catch(() => '');
          if (body && body.length < 500000) {
            for (const vu of collectUrls(body)) {
              if (!SOCIAL_HOST_RE.test(vu)) {
                addDirect(found, vu, { host: hostname, viaContentType: true });
                console.log('[browser] captured from HTML:', vu.slice(0, 120));
              }
            }
          }
        }
      } catch (_) {}
    });
     page.on('request', (req) => {
      const u = req.url();
      if (u.startsWith('blob:') || u.startsWith('data:')) return;
      if (isStaticAsset(u)) return;
      if (/(\.(m3u8|mpd|mp4|m4v|webm|mkv|mov)(\?|\/|&|$))/i.test(u) && !found.has(u)) {
        addDirect(found, u, { host: hostname });
        console.log('[browser] request video URL:', u.slice(0, 120));
      }
    });

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    } catch (err) {
      console.log('[browser] goto timeout/error on', hostname, '-', err.message);
      return;
    }

    if (IS_VISIBLE) console.log('[browser] WAITING ' + INITIAL_WAIT_MS + 'ms on ' + hostname + ' â€” solve Cloudflare NOW if shown');
    await new Promise((r) => setTimeout(r, INITIAL_WAIT_MS));

    if (IS_VISIBLE) {
      try {
        const cacheDir = path.join(__dirname, '.cache');
        fs.mkdirSync(cacheDir, { recursive: true });
        const shot = path.join(cacheDir, 'shot-' + hostname.replace(/[^a-z0-9]/gi, '_') + '-' + Date.now() + '.png');
        await page.screenshot({ path: shot });
        console.log('[browser] screenshot:', shot);
      } catch (e) {}
    }

for (let round = 0; round < 2; round++) {
  const clicked = await page.evaluate(() => {
    let n = 0;
    const els = document.querySelectorAll('a, button, [role="button"]');
    for (const el of els) {
      const t = (el.textContent || '').toLowerCase().trim();
      const h = (el.getAttribute('href') || '').toLowerCase();
      const c = (el.getAttribute('class') || '').toLowerCase();
      const id = (el.getAttribute('id') || '').toLowerCase();
      if (t.includes('download') || t.includes('play') || t.includes('stream') ||
          t.includes('watch') || t.includes('click here') || t.includes('continue') ||
          t.includes('get link') || t.includes('direct link') ||
          h.includes('download') || h.includes('play') ||
          c.includes('play-btn') || c.includes('download-btn') ||
          id.includes('play') || id.includes('download')) {
        try { el.click(); n++; } catch (_) {}
      }
    }
    return n;
  }).catch(() => 0);
  console.log('[browser] round ' + (round + 1) + ' clicked ' + clicked + ' buttons on ' + hostname);
  if (found.size > entrySize) {
    console.log('[browser] captured early, exiting click loop');
    break;
  }
  await new Promise((r) => setTimeout(r, clicked > 0 ? POST_CLICK_WAIT_MS : 2500));
}

     const pageInfo = await page.evaluate(() => {
      const out = { srcs: [], currentSrcs: [], scripts: [] };
      document.querySelectorAll('video').forEach((v) => {
        if (v.src) out.srcs.push(v.src);
        if (v.currentSrc) out.currentSrcs.push(v.currentSrc);
        v.querySelectorAll('source').forEach((s) => { if (s.src) out.srcs.push(s.src); });
      });
      document.querySelectorAll('script').forEach((sc) => {
        const t = sc.textContent || '';
        if (t.length > 30) out.scripts.push(t);
      });
      return out;
    }).catch(() => ({ srcs: [], currentSrcs: [], scripts: [] }));

    for (const s of pageInfo.currentSrcs) {
      console.log('[browser] video.currentSrc:', s.slice(0, 120));
    }
    for (const v of pageInfo.srcs) {
      if (v.startsWith('blob:') || v.startsWith('data:')) continue;
      const abs = absoluteUrl(url, v);
      if (abs && VIDEO_EXT_RE.test(abs) && !found.has(abs)) {
        addDirect(found, abs, { host: hostname });
        console.log('[browser] DOM video.src:', abs.slice(0, 120));
      }
    }
    for (const u2 of collectUrls(pageInfo.scripts.join('\n'))) {
      if (!SOCIAL_HOST_RE.test(u2) && !found.has(u2)) {
        addDirect(found, u2, { host: hostname });
        console.log('[browser] DOM script URL:', u2.slice(0, 120));
      }
    }
    const fullHtml = await page.content();
    for (const u3 of collectUrls(fullHtml)) {
      if (!SOCIAL_HOST_RE.test(u3) && !found.has(u3)) {
        addDirect(found, u3, { host: hostname });
        console.log('[browser] DOM full-html URL:', u3.slice(0, 120));
      }
    }
  });

  console.log('[browser] done', hostname, '- new streams:', found.size - entrySize);
}

// ---------------------------------------------------------------------------
// DOWNLOAD LINKS
// ---------------------------------------------------------------------------
function collectDownloadLinks(html, pageUrl) {
  const $ = cheerio.load(html);
  const out = [];
  const seen = new Set();

  const add = (href, text) => {
    if (!href) return;
    if (href.startsWith('javascript:') || href.startsWith('#')) return;
    if (SOCIAL_HOST_RE.test(href)) return;
    const abs = absoluteUrl(pageUrl, href);
    if (!abs || seen.has(abs)) return;
    if (SOCIAL_HOST_RE.test(abs)) return;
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
      if (pt.length > text.length && pt.length < text.length + 200 &&
          /(\d+(\.\d+)?\s*(GB|MB|TB)|(\d{3,4}[pi]|4K|2K))/i.test(pt)) {
        text = pt;
      }
    }

    if (SOCIAL_TEXT_RE.test(text) && !FILE_HOSTS.test(href)) return;
    if (SOCIAL_PATH_RE.test(href) && !FILE_HOSTS.test(href)) return;

    const hasDownloadAttr = $a.attr('download') !== undefined;
    const h = href.toLowerCase();
    const t = String(text).toLowerCase();
    const dataAttrs = ['data-url', 'data-href', 'data-download', 'data-link', 'data-src'];
    let extra = '';
    for (const da of dataAttrs) {
      const v = $a.attr(da);
      if (v && !SOCIAL_HOST_RE.test(v)) extra += ' ' + v;
    }
    const combined = (h + ' ' + t + ' ' + extra.toLowerCase());

    if (FILE_HOSTS.test(href) || FILE_HOSTS.test(extra)) {
      add(href, text);
      for (const da of dataAttrs) {
        const v = $a.attr(da);
        if (v && FILE_HOSTS.test(v)) add(v, text);
      }
      return;
    }

    if (hasDownloadAttr ||
        combined.includes('download') ||
        combined.includes('/watch') ||
        combined.includes('/play') ||
        combined.includes('/stream') ||
        combined.includes('/embed') ||
        combined.includes('/video/') ||
        /(GB|MB|TB)/i.test(text) ||
        /(\d{3,4}[pi]|4K|2K)/i.test(text)) {
      add(href, text);
      for (const da of dataAttrs) {
        const v = $a.attr(da);
        if (v) add(v, text);
      }
    }
  });

  for (const u of collectUrls(html)) if (!SOCIAL_HOST_RE.test(u)) add(u, 'Direct');

  return out.slice(0, 25);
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

async function resolveDownload(url, found, responseHosts, depth) {
  if (depth === undefined) depth = 0;
  if (depth > 2) return;
  if (isSocialUrl(url)) return;
  if (VIDEO_EXT_RE.test(url)) { addDirect(found, url, { host: parseHost(url) }); return; }

  try { responseHosts.add(new URL(url).hostname); } catch (_) {}
  console.log('[resolve] depth=' + depth, url.slice(0, 100));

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

if (/\/login|\/signin|\/sign-in|\/auth|\/account|\/premium|\/register/i.test(finalUrl)) {
  console.log('[resolve] skipping login-gated:', finalUrl.slice(0, 100));
  return;
}

const ct = (res.headers['content-type'] || '').toLowerCase();

      // octet-stream or video/* â€” add if not static, skip entirely if static (fonts etc.)
      if (ct.startsWith('video/') || ct.includes('octet-stream')) {
        if (!isStaticAsset(finalUrl)) {
          if (found.size === beforeSize) addDirect(found, finalUrl, { host: parseHost(finalUrl), viaContentType: true });
        }
        return;
      }

      const html = String(res.data || '');
      if (html && html.length > 20) {
        const $ = cheerio.load(html);
        $('video').each((_i, el) => {
          const src = $(el).attr('src');
          if (src) { const a = absoluteUrl(finalUrl, src); if (a) addDirect(found, a, { host: parseHost(a) }); }
        });
        $('source[src]').each((_i, el) => {
          const s = $(el).attr('src');
          if (s) { const a = absoluteUrl(finalUrl, s); if (a) addDirect(found, a, { host: parseHost(a) }); }
        });
        for (const u of collectUrls(html)) if (!SOCIAL_HOST_RE.test(u)) addDirect(found, u, { host: parseHost(u) });
        const iframes = extractIframes(html, finalUrl);
        for (const ifUrl of iframes.slice(0, 3)) {
          await resolveDownload(ifUrl, found, responseHosts, depth + 1);
          if (found.size > beforeSize) return;
        }
        if (found.size === beforeSize && depth < 2) {
          const dls = collectDownloadLinks(html, finalUrl);
          for (const dl of dls.slice(0, 4)) {
            await resolveDownload(dl.url, found, responseHosts, depth + 1);
            if (found.size > beforeSize) return;
          }
        }
      }
    }
  } catch (_) {}

  if (found.size === beforeSize) {
    await resolveViaBrowserClicks(url, found, responseHosts);
  }
}

// ---------------------------------------------------------------------------
// MAIN: extractStreams
// ---------------------------------------------------------------------------
async function collectDownloadLinksViaPuppeteer(pageUrl) {
  const out = [];
  const seen = new Set();
  await withPage(async (page) => {
    try {
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
    } catch (err) {
      console.log('[puppeteer-movie] goto timeout:', err.message);
      return;
    }
    if (IS_VISIBLE) console.log('[puppeteer-movie] WAITING ' + INITIAL_WAIT_MS + 'ms');
    await new Promise((r) => setTimeout(r, IS_VISIBLE ? INITIAL_WAIT_MS : 4000));

    const anchors = await page.evaluate(() => {
      const list = [];
      document.querySelectorAll('a[href]').forEach((a) => {
        const href = a.getAttribute('href') || '';
        const text = (a.textContent || '').trim();
        const parent = a.parentElement;
        const parentText = parent ? (parent.textContent || '').trim().slice(0, 200) : '';
        list.push({ href, text, parentText });
      });
      return list;
    }).catch(() => []);

    for (const a of anchors) {
      const href = a.href || '';
      if (!href || href.startsWith('javascript:') || href.startsWith('#')) continue;
      if (SOCIAL_HOST_RE.test(href)) continue;
      const abs = absoluteUrl(pageUrl, href);
      if (!abs || seen.has(abs)) continue;
      if (SOCIAL_HOST_RE.test(abs)) continue;
      if (SOCIAL_PATH_RE.test(abs) && !FILE_HOSTS.test(abs)) continue;

      const t = (a.text + ' ' + a.parentText).toLowerCase();
      const h = href.toLowerCase();
      let useIt = FILE_HOSTS.test(href);
      if (!useIt && (t.includes('download') || t.includes('watch') || t.includes('play') ||
          t.includes('1080p') || t.includes('720p') || t.includes('480p') || t.includes('4k') ||
          /\d+(\.\d+)?\s*(gb|mb)/i.test(t))) useIt = true;
      if (!useIt) continue;

      seen.add(abs);
      out.push({ url: abs, text: (a.text || a.parentText || '').trim() });
    }
  });
  console.log('[puppeteer-movie] found', out.length, 'download links after JS render');
  return out.slice(0, 20);
}

async function extractStreams(pageUrl, site, forceFresh) {
  const key = 'streams:' + pageUrl;
  const run = async () => {
    console.log('[extract] starting for', pageUrl.slice(0, 100));
    const found = new Map();
    const responseHosts = new Set();
    const externalLinks = [];
    const externalSeen = new Set();

    let movieHtml = '';
    try {
      const res = await http.get(pageUrl);
      if (res.status < 400) movieHtml = String(res.data || '');
    } catch (_) {}

    const $ = cheerio.load(movieHtml);

    $('video').each((_i, el) => {
      const src = $(el).attr('src');
      if (src) { const a = absoluteUrl(pageUrl, src); if (a) addDirect(found, a, { sourceSite: site.name, host: parseHost(a) }); }
    });
    $('source[src]').each((_i, el) => {
      const s = $(el).attr('src');
      if (s) { const a = absoluteUrl(pageUrl, s); if (a) addDirect(found, a, { sourceSite: site.name, host: parseHost(a) }); }
    });
    for (const u of collectUrls(movieHtml)) {
      if (!SOCIAL_HOST_RE.test(u)) addDirect(found, u, { sourceSite: site.name, host: parseHost(u) });
    }

     let dls = collectDownloadLinks(movieHtml, pageUrl);
if (dls.length === 0) {
  console.log('[extract] static HTML has 0 download links — loading movie page in puppeteer');
  dls = await collectDownloadLinksViaPuppeteer(pageUrl);
}

    // Filter to links belonging to THIS movie only (kills sidebar "related movies" links)
    const movieId = pageUrl.match(/\/(\d+)\//)?.[1];
    if (movieId) {
      const before = dls.length;
      dls = dls.filter((d) => d && d.url && d.url.includes('/' + movieId + '/'));
      console.log('[extract] movie filter: ' + before + ' -> ' + dls.length + ' (movieId ' + movieId + ')');
    }

    console.log('[extract] download links found:', dls.length);
    dls.forEach((d) => console.log('  DL:', d.text.slice(0, 80), '|', d.url.slice(0, 80)));

    for (const dl of dls.slice(0, 20)) {
      const info = {
        quality: parseQuality(dl.text) || parseQuality(dl.url),
        size: parseSizeLabel(dl.text),
        sizeBytes: parseSizeBytes(dl.text),
        host: parseHost(dl.url),
      };

      const beforeKeys = new Set(found.keys());
      try {
        await resolveDownload(dl.url, found, responseHosts, 0);
      } catch (err) {
        console.error('[extract] resolve failed:', err.message);
      }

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
          if (!entry.sourceSite) entry.sourceSite = site.name;
        }
      }
    }

    if (found.size < 8) {
      const iframes = extractIframes(movieHtml, pageUrl);
      for (const ifUrl of iframes.slice(0, 2)) {
        await resolveDownload(ifUrl, found, responseHosts, 0);
      }
    }

    const streams = [];
    const seenFinal = new Set();
    for (const [url, entry] of found.entries()) {
      const isVideo = VIDEO_EXT_RE.test(url) || (entry && entry.viaContentType);
      if (!isVideo || url.startsWith('blob:')) continue;
      if (isStaticAsset(url)) continue;
      if (seenFinal.has(url)) continue;
      seenFinal.add(url);
      streams.push({
        url: url,
        quality: entry.quality || '',
        size: entry.size || '',
        sizeBytes: entry.sizeBytes || 0,
        host: entry.host || '',
        sourceSite: entry.sourceSite || site.name,
      });
    }
    for (const ext of externalLinks) {
      if (seenFinal.has(ext.externalUrl)) continue;
      seenFinal.add(ext.externalUrl);
      streams.push({
        externalUrl: ext.externalUrl,
        quality: ext.quality || '',
        size: ext.size || '',
        sizeBytes: ext.sizeBytes || 0,
        host: ext.host || '',
        sourceSite: ext.sourceSite || site.name,
      });
    }

    const directCount = streams.filter((s) => s.url).length;
    const extCount = streams.filter((s) => s.externalUrl).length;
    console.log('[extract] done â€” direct:', directCount, 'external:', extCount);
     return { streams, responseHosts: [...responseHosts] };
  };
  if (forceFresh) return run();
  return cached(key, run);
}

module.exports = {
  searchSite, extractStreams, http, cached, getBrowser, closeBrowser,
  clearCache,
};